import { app } from 'electron'
import { mkdir, readdir, readFile, writeFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ModelMessage } from 'ai'
import {
  getImageExtension,
  type AssistantMode,
  type ConversationPersona,
  type MockInterviewSetup,
  type ChatEvent,
  type ConversationSummary,
  type ConversationView,
  type KnowledgeContextUsed
} from '../preload/contracts'
import appConfig from '../../app.config.json'
import { planConversationDeletion } from './conversation-deletion'

export type Conversation = ConversationView & { modelMessages: ModelMessage[] }
type StoredConversation = Conversation & { schemaVersion: 2 }
type Manifest = {
  conversations: ConversationSummary[]
  active: Record<AssistantMode, string | null>
}

let manifest: Manifest = { conversations: [], active: { screenshot: null, chat: null } }
const loaded = new Map<string, Conversation>()
const dirty = new Set<string>()
let timer: ReturnType<typeof setTimeout> | null = null
let writes = Promise.resolve()
let storageError: string | null = null
const directory = () => join(app.getPath('userData'), appConfig.sessions.directory)
const assetDirectory = (conversationId: string) =>
  join(directory(), appConfig.sessions.assetDirectory, conversationId)
const imageFiles = new Map<string, Map<string, string>>()
const assetPrefix = 'conversation-asset:'

function mapImages(messages: ModelMessage[], transform: (image: string) => string): ModelMessage[] {
  return messages.map((message) => {
    if (message.role !== 'user' || typeof message.content === 'string') return message
    return {
      ...message,
      content: message.content.map((part) =>
        part.type === 'image' && typeof part.image === 'string'
          ? { ...part, image: transform(part.image) }
          : part
      )
    }
  })
}

async function serializeConversation(conversation: Conversation): Promise<string> {
  const files = imageFiles.get(conversation.id) ?? new Map<string, string>()
  imageFiles.set(conversation.id, files)
  const pending: { data: string; file: string }[] = []
  const imageFile = (data: string) => {
    const existing = files.get(data)
    if (existing) return existing
    const file = `${randomUUID()}${getImageExtension(data)}`
    files.set(data, file)
    pending.push({ data, file })
    return file
  }
  const stored: StoredConversation = {
    ...conversation,
    schemaVersion: 2,
    screenshots: conversation.screenshots.map(imageFile),
    modelMessages: mapImages(conversation.modelMessages, (image) => assetPrefix + imageFile(image))
  }
  if (pending.length) {
    await mkdir(assetDirectory(conversation.id), { recursive: true })
    try {
      await Promise.all(
        pending.map(({ data, file }) =>
          writeFile(join(assetDirectory(conversation.id), file), Buffer.from(data, 'base64'))
        )
      )
    } catch (error) {
      pending.forEach(({ data }) => files.delete(data))
      throw error
    }
  }
  return JSON.stringify(stored)
}

async function deserializeConversation(stored: StoredConversation): Promise<Conversation> {
  const files = new Set(stored.screenshots)
  mapImages(stored.modelMessages, (image) => {
    files.add(image.slice(assetPrefix.length))
    return image
  })
  const images = new Map(
    await Promise.all(
      [...files].map(
        async (file) =>
          [
            file,
            (await readFile(join(assetDirectory(stored.id), file))).toString('base64')
          ] as const
      )
    )
  )
  imageFiles.set(stored.id, new Map([...images].map(([file, data]) => [data, file])))
  const { schemaVersion: _version, ...conversation } = stored
  void _version
  return {
    ...conversation,
    screenshots: stored.screenshots.map((file) => images.get(file)!),
    modelMessages: mapImages(
      stored.modelMessages,
      (image) => images.get(image.slice(assetPrefix.length))!
    )
  }
}

function summarize(conversation: ConversationSummary): ConversationSummary {
  const { id, title, mode, createdAt, updatedAt } = conversation
  return { id, title, mode, createdAt, updatedAt }
}

/** The index only repeats what every conversation file says about itself */
async function rebuildManifest(): Promise<Manifest> {
  const files = (await readdir(directory())).filter(
    (name) => name.endsWith('.json') && !name.startsWith('index.')
  )
  const conversations: ConversationSummary[] = []
  for (const file of files) {
    try {
      const stored = JSON.parse(await readFile(join(directory(), file), 'utf8')) as Conversation
      conversations.push(summarize(stored))
    } catch (error) {
      console.error(`Skipped unreadable conversation file ${file}:`, error)
    }
  }
  return { conversations, active: { screenshot: null, chat: null } }
}

/** Runs before the window exists, so a damaged file must not reject: the app would stay invisible */
export async function initializeConversations() {
  await mkdir(directory(), { recursive: true })
  const indexPath = join(directory(), 'index.json')
  try {
    manifest = JSON.parse(await readFile(indexPath, 'utf8')) as Manifest
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error('Conversation index could not be read, rebuilding it:', error)
      await rename(indexPath, join(directory(), `index.corrupt-${Date.now()}.json`)).catch(
        () => undefined
      )
    }
    manifest = await rebuildManifest()
    if (manifest.conversations.length) queueSave()
  }
  for (const mode of ['screenshot', 'chat'] as const) {
    const id = manifest.active[mode]
    if (!id) continue
    try {
      await loadConversation(id)
    } catch (error) {
      console.error(`Open ${mode} conversation could not be read, starting a new one:`, error)
      manifest.active[mode] = null
    }
  }
}

function queueSave() {
  if (timer !== null) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = null
    void flushConversations().catch((error) => {
      storageError = String(error)
      global.mainWindow?.webContents.send('conversation-storage-error', storageError)
    })
  }, appConfig.sessions.saveDelayMs)
}

function touch(conversation: Conversation) {
  conversation.updatedAt = new Date().toISOString()
  const summary = summarize(conversation)
  const index = manifest.conversations.findIndex((item) => item.id === conversation.id)
  if (index === -1) manifest.conversations.push(summary)
  else manifest.conversations[index] = summary
  dirty.add(conversation.id)
  queueSave()
}

export function newConversation(
  mode: AssistantMode,
  options: {
    persona?: ConversationPersona
    title?: string
    mockInterview?: MockInterviewSetup
  } = {}
): Conversation {
  const timestamp = new Date().toISOString()
  const conversation: Conversation = {
    id: randomUUID(),
    title: options.title ?? (mode === 'chat' ? '新的文字对话' : '截图分析'),
    persona: options.persona,
    mockInterview: options.mockInterview,
    mode,
    createdAt: timestamp,
    updatedAt: timestamp,
    chatMessages: [],
    visionText: '',
    visionStatus: 'idle',
    visionError: null,
    screenshots: [],
    sources: [],
    modelMessages: [],
    profileId: null,
    builtinKnowledge: false
  }
  loaded.set(conversation.id, conversation)
  manifest.active[mode] = conversation.id
  queueSave()
  return conversation
}

export function activeConversation(mode: AssistantMode): Conversation {
  const id = manifest.active[mode]
  return id ? loaded.get(id)! : newConversation(mode)
}

export function getConversationView(mode: AssistantMode): ConversationView {
  const { modelMessages: _models, ...view } = activeConversation(mode)
  void _models
  return view
}

export function listConversations() {
  return {
    conversations: [...manifest.conversations].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt)
    ),
    active: manifest.active,
    error: storageError
  }
}

export function saveConversationModels(mode: AssistantMode, messages: ModelMessage[]) {
  const conversation = activeConversation(mode)
  conversation.modelMessages = messages
  if (messages.length || conversation.chatMessages.length || conversation.visionText)
    touch(conversation)
}

export function recordChatEvent(event: ChatEvent) {
  if (event.type === 'conversation-cleared') {
    newConversation('chat')
    return
  }
  if (event.type === 'auto-reply-queue' || event.type === 'request-error') return
  const conversation = activeConversation('chat')
  if (event.type === 'user-message') {
    if (event.replacesRequestId)
      conversation.chatMessages = conversation.chatMessages.filter(
        (message) => message.requestId !== event.replacesRequestId
      )
    // Persona conversations are titled when created
    if (!conversation.chatMessages.length && !conversation.persona)
      conversation.title = (event.text || event.documents?.[0]?.name || '文字对话').slice(
        0,
        appConfig.sessions.titleLength
      )
    conversation.chatMessages.push({
      id: event.messageId,
      requestId: event.requestId,
      role: 'user',
      content: event.text,
      source: event.source,
      documents: event.documents
    })
  } else if (event.type === 'assistant-start') {
    conversation.chatMessages.push({
      id: event.messageId,
      requestId: event.requestId,
      role: 'assistant',
      content: '',
      status: 'streaming'
    })
  } else {
    const message = conversation.chatMessages.find((item) => item.id === event.messageId)
    if (!message) return
    if (event.type === 'assistant-delta') {
      if (message.status === 'streaming') message.content += event.delta
    } else {
      message.status =
        event.type === 'assistant-complete'
          ? 'complete'
          : event.type === 'assistant-stopped'
            ? 'stopped'
            : 'error'
      if (event.type === 'assistant-error') message.error = event.error
    }
  }
  touch(conversation)
}

export function recordVisionEvent(channel: string, value?: string | string[]) {
  if (channel === 'solution-clear') {
    newConversation('screenshot')
    return
  }
  const conversation = activeConversation('screenshot')
  if (channel === 'solution-chunk') conversation.visionText += value as string
  if (channel === 'screenshots-updated') conversation.screenshots = value as string[]
  if (channel === 'ai-loading-start') {
    conversation.visionStatus = 'streaming'
    conversation.visionError = null
  }
  if (channel === 'solution-complete') conversation.visionStatus = 'complete'
  if (channel === 'solution-stopped') conversation.visionStatus = 'stopped'
  if (channel === 'solution-error') {
    conversation.visionStatus = 'error'
    conversation.visionError = value as string
  }
  if (conversation.screenshots.length || conversation.visionText) touch(conversation)
}

export function recordKnowledge(context: KnowledgeContextUsed) {
  const conversation = activeConversation(context.mode === 'chat' ? 'chat' : 'screenshot')
  conversation.sources.push(context)
  touch(conversation)
}

export async function loadConversation(id: string): Promise<Conversation> {
  let conversation = loaded.get(id)
  if (!conversation) {
    const entry = manifest.conversations.find((item) => item.id === id)!
    const stored = JSON.parse(await readFile(join(directory(), `${entry.id}.json`), 'utf8')) as
      | Conversation
      | StoredConversation
    if ('schemaVersion' in stored) {
      if (stored.schemaVersion !== 2) throw new Error('不支持的会话存储版本')
      conversation = await deserializeConversation(stored)
    } else {
      conversation = stored
      dirty.add(id)
      queueSave()
    }
    conversation.chatMessages.forEach((message) => {
      if (message.status === 'streaming') message.status = 'stopped'
    })
    if (conversation.visionStatus === 'streaming') conversation.visionStatus = 'stopped'
    loaded.set(id, conversation)
  }
  return conversation
}

export function activateConversation(conversation: Conversation) {
  loaded.set(conversation.id, conversation)
  manifest.active[conversation.mode] = conversation.id
  queueSave()
}

export async function renameConversation(id: string, title: string) {
  const conversation = await loadConversation(id)
  conversation.title = title.trim()
  loaded.set(id, conversation)
  touch(conversation)
  await flushConversations()
}

export async function deleteConversations(ids: string[]) {
  const { deleted, kept, replacedModes } = planConversationDeletion(manifest, ids)
  if (!deleted.length) return
  // Drop unsaved changes too, otherwise a later flush would write the file back
  for (const { id } of deleted) {
    loaded.delete(id)
    dirty.delete(id)
    imageFiles.delete(id)
  }
  manifest.conversations = kept
  replacedModes.forEach((mode) => newConversation(mode))
  // Index first: it must never list a conversation whose file is already gone
  await flushConversations()
  await Promise.all(
    deleted.flatMap(({ id }) => [
      rm(join(directory(), `${id}.json`), { force: true }),
      rm(assetDirectory(id), { recursive: true, force: true })
    ])
  )
}

export async function exportConversation(id: string): Promise<string> {
  const conversation = await loadConversation(id)
  const content =
    conversation.mode === 'chat'
      ? conversation.chatMessages
          .map((message) => `## ${message.role === 'user' ? '问题' : '回答'}\n\n${message.content}`)
          .join('\n\n')
      : conversation.visionText
  const sources = conversation.sources.flatMap((context) =>
    context.sources.map((source) => `- ${source.name}\n\n${source.excerpts.join('\n\n')}`)
  )
  const exportDir = join(directory(), appConfig.sessions.exportDirectory)
  await mkdir(exportDir, { recursive: true })
  const path = join(exportDir, `${conversation.id}.md`)
  await writeFile(
    path,
    `# ${conversation.title}\n\n${content}${sources.length ? '\n\n## 引用资料\n\n' + sources.join('\n\n') : ''}\n`,
    'utf8'
  )
  return path
}

export function flushConversations(): Promise<void> {
  if (timer !== null) clearTimeout(timer)
  timer = null
  const snapshots = [...dirty].map((id) => structuredClone(loaded.get(id)!))
  dirty.clear()
  const index = JSON.stringify({
    ...manifest,
    active: Object.fromEntries(
      Object.entries(manifest.active).map(([mode, id]) => [
        mode,
        manifest.conversations.some((item) => item.id === id) ? id : null
      ])
    )
  })
  // Serialize disk updates so switching sessions cannot overwrite a newer snapshot.
  const operation = writes.then(async () => {
    for (const snapshot of snapshots) {
      const path = join(directory(), `${snapshot.id}.json`)
      await writeFile(`${path}.tmp`, await serializeConversation(snapshot), 'utf8')
      await rename(`${path}.tmp`, path)
    }
    const path = join(directory(), 'index.json')
    await writeFile(`${path}.tmp`, index, 'utf8')
    await rename(`${path}.tmp`, path)
    storageError = null
    for (const id of loaded.keys()) {
      if (!Object.values(manifest.active).includes(id) && !dirty.has(id)) {
        loaded.delete(id)
        imageFiles.delete(id)
      }
    }
  })
  writes = operation.catch((error) => {
    storageError = String(error)
    snapshots.forEach(({ id }) => dirty.add(id))
  })
  return operation
}
