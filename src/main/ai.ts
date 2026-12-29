import { generateText, streamText, type ModelMessage } from 'ai'
import { createOpenAI } from '@ai-sdk/openai'
import { createAnthropic } from '@ai-sdk/anthropic'
import appConfig from '../../app.config.json'
import { settings, AppSettings } from './settings'
import {
  DEEPSEEK_API_BASE_URL,
  DEEPSEEK_DEFAULT_MODEL,
  DEFAULT_CHAT_SYSTEM_PROMPT,
  getImageMediaType,
  normalizeThinkingLevelForModel,
  type ApiProtocol,
  type ThinkingLevel
} from '../preload/contracts'
import {
  buildKnowledgeQueryRewritePrompt,
  normalizeKnowledgeQueryExpansion
} from './knowledge/query'

const KNOWLEDGE_QUERY_REWRITE_SYSTEM_PROMPT = `你是本地知识库的检索查询规划器。
理解用户当前问题在最近对话中的真实意图，把口语、简称、代词和业务描述改写成知识库文档中可能出现的技术表达。
不要回答问题，不要判断资料是否存在，不要编造事实。只输出两部分：一行完整的独立问题，以及一行空格分隔的相关技术关键词、组件名、协议名或中英文同义表达。总长度控制在 500 个中文字符以内。`
const KNOWLEDGE_QUERY_REWRITE_TIMEOUT_MS = appConfig.performance.knowledgeRewriteTimeoutMs

// The system prompt is fully managed by the renderer (prompt scenes in the
// settings store) and synced here via updateAppSettings on app startup
function getSystemPrompt(extra?: string) {
  return [settings.customPrompt, extra].filter(Boolean).join('\n\n') || undefined
}

function getModel(_settings: AppSettings) {
  const fallbackModel = _settings.apiBaseURL.includes('siliconflow')
    ? 'Qwen/Qwen3-VL-32B-Instruct'
    : 'gpt-5.6-terra'
  return _settings.model || fallbackModel
}

export type ConnectionSettings = {
  apiProtocol: ApiProtocol
  apiBaseURL: string
  apiKey: string
  model: string
  thinkingLevel: ThinkingLevel
  enableThinkingSwitch?: boolean
}

type StreamKind = 'vision' | 'chat'

function selectRequestHistory(messages: ModelMessage[]): ModelMessage[] {
  const turns = settings.requestHistoryTurns
  if (turns === 0) return messages
  let remaining = turns
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].role === 'user' && --remaining === 0) return messages.slice(index)
  }
  return messages
}

function createStreamTimingLogger(connection: ConnectionSettings, kind: StreamKind) {
  const startedAt = performance.now()
  let firstChunkLogged = false
  let firstTextLogged = false

  return {
    markChunk(chunkType: string) {
      const elapsed = Math.round(performance.now() - startedAt)
      if (!firstChunkLogged) {
        firstChunkLogged = true
        console.info(
          `[AI timing] ${kind} firstChunk=${elapsed}ms chunkType=${chunkType} ` +
            `model=${connection.model} protocol=${connection.apiProtocol} ` +
            `thinking=${connection.thinkingLevel}`
        )
      }
      if (!firstTextLogged && chunkType === 'text-delta') {
        firstTextLogged = true
        console.info(`[AI timing] ${kind} firstText=${elapsed}ms model=${connection.model}`)
      }
    },
    finish(finishReason: unknown, totalUsage: unknown) {
      const elapsed = Math.round(performance.now() - startedAt)
      const usage =
        totalUsage && typeof totalUsage === 'object' ? JSON.stringify(totalUsage) : 'unavailable'
      console.info(
        `[AI timing] ${kind} complete=${elapsed}ms finishReason=${String(finishReason)} ` +
          `model=${connection.model} thinking=${connection.thinkingLevel} usage=${usage}`
      )
    }
  }
}

function getThinkingLevel(levels: Record<string, ThinkingLevel>, model: string): ThinkingLevel {
  return normalizeThinkingLevelForModel(model, levels[model.trim()] ?? 'auto')
}

export function supportsThinkingSwitch(apiBaseURL: string): boolean {
  return /(?:^|\/\/)(?:ark\.[^/]+\.volces\.com|api\.deepseek\.com)(?:\/|$)/i.test(apiBaseURL.trim())
}

function isDeepSeekApi(apiBaseURL: string): boolean {
  return /(?:^|\/\/)api\.deepseek\.com(?:\/|$)/i.test(apiBaseURL.trim())
}

function getDeepSeekReasoningEffort(level: ThinkingLevel): 'low' | 'high' | undefined {
  if (level === 'minimal' || level === 'low') return 'low'
  if (level === 'medium' || level === 'high') return 'high'
  return undefined
}

/**
 * Claude 4.7+ rejects thinking budgets and 4.5 and older reject adaptive thinking; 4.6 takes
 * both. Other models behind a Messages-compatible API keep the budget form.
 */
function usesAdaptiveThinking({ apiProtocol, model }: ConnectionSettings): boolean {
  if (apiProtocol !== 'messages') return false
  // The minor version has one or two digits; a longer number is a release date
  const version = /claude-(?:[a-z]+-)?(\d+)(?:[-.](\d{1,2})(?!\d))?/i.exec(model)
  if (!version) return false
  const major = Number(version[1])
  return major > 4 || (major === 4 && Number(version[2] ?? 0) >= 6)
}

function createProviderFetch(
  connection: ConnectionSettings,
  transport: typeof globalThis.fetch
): typeof globalThis.fetch {
  return async (input, init) => {
    let requestInit = init

    if (connection.thinkingLevel !== 'auto' && typeof init?.body === 'string') {
      try {
        const body = JSON.parse(init.body) as Record<string, unknown>
        if (usesAdaptiveThinking(connection) && connection.thinkingLevel !== 'none') {
          const level = connection.thinkingLevel
          body.thinking = { type: 'adaptive' }
          body.output_config = { effort: level === 'minimal' ? 'low' : level }
          // Thinking counts toward max_tokens; the SDK adds the budget itself for the budget form
          body.max_tokens = Number(body.max_tokens) + appConfig.messagesThinkingBudgets[level]
        }
        if (connection.enableThinkingSwitch && body.thinking == null) {
          body.thinking = { type: connection.thinkingLevel === 'none' ? 'disabled' : 'enabled' }
        }
        if (isDeepSeekApi(connection.apiBaseURL) && connection.apiProtocol === 'chat-completions') {
          if (connection.thinkingLevel !== 'none' && body.reasoning_effort == null) {
            const effort = getDeepSeekReasoningEffort(connection.thinkingLevel)
            if (effort) body.reasoning_effort = effort
          }
        } else if (connection.apiProtocol === 'responses' && body.reasoning == null) {
          body.reasoning = { effort: connection.thinkingLevel }
        } else if (connection.apiProtocol === 'chat-completions' && body.reasoning_effort == null) {
          body.reasoning_effort = connection.thinkingLevel
        }
        requestInit = { ...init, body: JSON.stringify(body) }
      } catch {
        // Keep the SDK payload unchanged if a provider uses a non-JSON request body.
      }
    }

    const startedAt = performance.now()
    try {
      const response = await transport(input, requestInit)
      console.info(
        `[AI timing] responseHeaders=${Math.round(performance.now() - startedAt)}ms ` +
          `status=${response.status} model=${connection.model} protocol=${connection.apiProtocol} ` +
          `thinking=${connection.thinkingLevel}`
      )
      return response
    } catch (error) {
      console.info(
        `[AI timing] responseHeaders=failed after=${Math.round(performance.now() - startedAt)}ms ` +
          `model=${connection.model} protocol=${connection.apiProtocol} ` +
          `thinking=${connection.thinkingLevel}`
      )
      throw error
    }
  }
}

export function createLanguageModel(
  connection: ConnectionSettings,
  transport: typeof globalThis.fetch = globalThis.fetch
) {
  if (connection.apiProtocol === 'messages') {
    return createAnthropic({
      baseURL: connection.apiBaseURL.trim().replace(/\/+$/, ''),
      apiKey: connection.apiKey.trim(),
      fetch: createProviderFetch(connection, transport)
    })(connection.model)
  }
  const openai = createOpenAI({
    baseURL: connection.apiBaseURL.trim() || undefined,
    apiKey: connection.apiKey.trim(),
    fetch: createProviderFetch(connection, transport)
  })
  return connection.apiProtocol === 'responses'
    ? openai.responses(connection.model)
    : openai.chat(connection.model)
}

export function getProviderOptions(
  connection: ConnectionSettings
): Parameters<typeof streamText>[0]['providerOptions'] {
  if (connection.apiProtocol === 'messages') {
    const level = connection.thinkingLevel
    if (level === 'auto') return undefined
    // The installed SDK has no adaptive option; createProviderFetch writes it to the payload
    if (level !== 'none' && usesAdaptiveThinking(connection)) return undefined
    return {
      anthropic: {
        thinking:
          level === 'none'
            ? { type: 'disabled' as const }
            : { type: 'enabled' as const, budgetTokens: appConfig.messagesThinkingBudgets[level] }
      }
    }
  }
  // OpenAI effort is applied to the wire payload in createProviderFetch so
  // current model levels are not restricted by the installed SDK's enum.
  return undefined
}

function getVisionConnection(): ConnectionSettings {
  const model = getModel(settings)
  return {
    apiProtocol: settings.apiProtocol,
    apiBaseURL: settings.apiBaseURL,
    apiKey: settings.apiKey,
    model,
    thinkingLevel: getThinkingLevel(settings.modelThinkingLevels, model),
    enableThinkingSwitch: supportsThinkingSwitch(settings.apiBaseURL)
  }
}

function getChatConnection(): ConnectionSettings {
  if (settings.chatProvider === 'deepseek') {
    return {
      apiProtocol: 'chat-completions',
      apiBaseURL: DEEPSEEK_API_BASE_URL,
      apiKey: settings.chatApiKey,
      model: settings.chatModel.trim() || DEEPSEEK_DEFAULT_MODEL,
      thinkingLevel: getThinkingLevel(
        settings.chatModelThinkingLevels,
        settings.chatModel.trim() || DEEPSEEK_DEFAULT_MODEL
      ),
      enableThinkingSwitch: true
    }
  }

  const model = settings.chatModel.trim()
  return {
    apiProtocol: settings.chatApiProtocol,
    apiBaseURL: settings.chatApiBaseURL,
    apiKey: settings.chatApiKey,
    model,
    thinkingLevel: getThinkingLevel(settings.chatModelThinkingLevels, model)
  }
}

export function isChatConfigured(): boolean {
  const connection = getChatConnection()
  return Boolean(connection.apiKey.trim() && connection.model)
}

export async function rewriteKnowledgeQuery(
  mode: StreamKind,
  question: string,
  recentConversation = '',
  abortSignal?: AbortSignal,
  /** Read the question from this image when there is no text to search with */
  screenshot?: string
): Promise<string> {
  if (!question.trim() && !screenshot) return ''
  const connection = mode === 'chat' ? getChatConnection() : getVisionConnection()
  if (!connection.apiKey.trim() || !connection.model.trim()) return ''
  const rewriteSignal = abortSignal
    ? AbortSignal.any([abortSignal, AbortSignal.timeout(KNOWLEDGE_QUERY_REWRITE_TIMEOUT_MS)])
    : AbortSignal.timeout(KNOWLEDGE_QUERY_REWRITE_TIMEOUT_MS)

  const result = await generateText({
    model: createLanguageModel(connection),
    system: KNOWLEDGE_QUERY_REWRITE_SYSTEM_PROMPT,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: buildKnowledgeQueryRewritePrompt(question, recentConversation) },
          ...(screenshot
            ? [
                {
                  type: 'image' as const,
                  image: screenshot,
                  mediaType: getImageMediaType(screenshot)
                }
              ]
            : [])
        ]
      }
    ],
    maxOutputTokens: appConfig.performance.knowledgeRewriteMaxTokens,
    maxRetries: 1,
    providerOptions: getProviderOptions(connection),
    abortSignal: rewriteSignal
  })

  return normalizeKnowledgeQueryExpansion(result.text)
}

export function getSolutionStream(
  messages: ModelMessage[],
  abortSignal?: AbortSignal,
  onFinish?: () => void,
  knowledgeContext?: string
) {
  const connection = getVisionConnection()
  const timing = createStreamTimingLogger(connection, 'vision')
  const { textStream } = streamText({
    model: createLanguageModel(connection),
    system: getSystemPrompt(knowledgeContext),
    maxOutputTokens:
      connection.apiProtocol === 'messages' ? appConfig.messagesMaxOutputTokens : undefined,
    messages: selectRequestHistory(messages),
    providerOptions: getProviderOptions(connection),
    abortSignal,
    onChunk: ({ chunk }) => timing.markChunk(chunk.type),
    onFinish: ({ finishReason, totalUsage }) => {
      timing.finish(finishReason, totalUsage)
      onFinish?.()
    },
    onError: (err) => {
      throw err.error ?? err
    }
  })
  return textStream
}

export function getFollowUpStream(
  messages: ModelMessage[],
  userQuestion: string,
  abortSignal?: AbortSignal,
  onFinish?: () => void,
  knowledgeContext?: string
) {
  // Add the user's follow-up question to the conversation
  const updatedMessages: ModelMessage[] = [
    ...messages,
    {
      role: 'user',
      content: [
        {
          type: 'text',
          text: userQuestion
        }
      ]
    }
  ]

  const connection = getVisionConnection()
  const timing = createStreamTimingLogger(connection, 'vision')
  const { textStream } = streamText({
    model: createLanguageModel(connection),
    system: getSystemPrompt(knowledgeContext),
    messages: selectRequestHistory(updatedMessages),
    maxOutputTokens:
      connection.apiProtocol === 'messages' ? appConfig.messagesMaxOutputTokens : undefined,
    providerOptions: getProviderOptions(connection),
    abortSignal,
    onChunk: ({ chunk }) => timing.markChunk(chunk.type),
    onFinish: ({ finishReason, totalUsage }) => {
      timing.finish(finishReason, totalUsage)
      onFinish?.()
    },
    onError: (err) => {
      throw err.error ?? err
    }
  })
  return textStream
}

export function getGeneralStream(
  messages: ModelMessage[],
  abortSignal?: AbortSignal,
  onFinish?: () => void,
  knowledgeContext?: string
) {
  const connection = getVisionConnection()
  const timing = createStreamTimingLogger(connection, 'vision')
  const { textStream } = streamText({
    model: createLanguageModel(connection),
    system: getSystemPrompt(
      ['注意：如果有多张截图，请结合所有截图内容进行完整分析，不要遗漏任何部分。', knowledgeContext]
        .filter(Boolean)
        .join('\n\n')
    ),
    messages: selectRequestHistory(messages),
    maxOutputTokens:
      connection.apiProtocol === 'messages' ? appConfig.messagesMaxOutputTokens : undefined,
    providerOptions: getProviderOptions(connection),
    abortSignal,
    onChunk: ({ chunk }) => timing.markChunk(chunk.type),
    onFinish: ({ finishReason, totalUsage }) => {
      timing.finish(finishReason, totalUsage)
      onFinish?.()
    },
    onError: (err) => {
      throw err.error ?? err
    }
  })
  return textStream
}

export function getChatStream(
  messages: ModelMessage[],
  abortSignal?: AbortSignal,
  knowledgeContext?: string,
  /** Replaces the user's chat system prompt (persona conversations) */
  systemPrompt?: string
) {
  const connection = getChatConnection()
  const timing = createStreamTimingLogger(connection, 'chat')
  const { textStream } = streamText({
    model: createLanguageModel(connection),
    system: [
      systemPrompt ?? (settings.chatSystemPrompt.trim() || DEFAULT_CHAT_SYSTEM_PROMPT),
      knowledgeContext
    ]
      .filter(Boolean)
      .join('\n\n'),
    messages: selectRequestHistory(messages),
    maxOutputTokens:
      connection.apiProtocol === 'messages' ? appConfig.messagesMaxOutputTokens : undefined,
    providerOptions: getProviderOptions(connection),
    abortSignal,
    onChunk: ({ chunk }) => timing.markChunk(chunk.type),
    onFinish: ({ finishReason, totalUsage }) => timing.finish(finishReason, totalUsage),
    onError: (err) => {
      throw err.error ?? err
    }
  })
  return textStream
}
