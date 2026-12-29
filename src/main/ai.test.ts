import { generateText } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import type { ThinkingLevel } from '../preload/contracts'

const settings = vi.hoisted(() => ({
  apiProtocol: 'messages',
  apiBaseURL: 'https://example.test/v1',
  apiKey: 'test-key',
  model: 'claude-opus-4-7',
  modelThinkingLevels: {}
}))
vi.mock('./settings', () => ({ settings }))

import { createLanguageModel, getProviderOptions, rewriteKnowledgeQuery } from './ai'

const reply = (text: string) =>
  Response.json({
    type: 'message',
    id: 'msg',
    model: 'test',
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 }
  })

/** The JSON body that reaches the Messages endpoint */
async function sentBody(model: string, thinkingLevel: ThinkingLevel) {
  const connection = {
    apiProtocol: 'messages' as const,
    apiBaseURL: 'https://example.test/v1',
    apiKey: 'test-key',
    model,
    thinkingLevel
  }
  let body: Record<string, unknown> = {}
  await generateText({
    model: createLanguageModel(connection, async (_input, init) => {
      body = JSON.parse(String(init?.body))
      return reply('ok')
    }),
    providerOptions: getProviderOptions(connection),
    maxOutputTokens: 1000,
    prompt: 'hi'
  })
  return body
}

describe('Claude thinking parameters', () => {
  it.each(['claude-opus-4-6', 'claude-opus-4-7', 'claude-opus-5', 'anthropic/claude-opus-4.8'])(
    'uses adaptive thinking with an effort for %s',
    async (model) => {
      expect(await sentBody(model, 'high')).toMatchObject({
        thinking: { type: 'adaptive' },
        output_config: { effort: 'high' },
        // Thinking counts toward max_tokens, so the answer keeps its own budget
        max_tokens: 1000 + 8192
      })
    }
  )

  it('maps the minimal level to the lowest supported effort', async () => {
    expect(await sentBody('claude-sonnet-4-6', 'minimal')).toMatchObject({
      output_config: { effort: 'low' }
    })
  })

  it.each([
    'claude-haiku-4-5-20251001',
    'claude-opus-4-20250514',
    'claude-3-7-sonnet-20250219',
    'glm-4.7'
  ])('keeps the token budget for %s', async (model) => {
    const body = await sentBody(model, 'high')
    expect(body).toMatchObject({ thinking: { type: 'enabled', budget_tokens: 8192 } })
    expect(body).not.toHaveProperty('output_config')
  })

  it('sends no thinking parameters on auto', async () => {
    const body = await sentBody('claude-opus-4-7', 'auto')
    expect(body).not.toHaveProperty('thinking')
    expect(body).not.toHaveProperty('output_config')
  })
})

describe('rewriteKnowledgeQuery', () => {
  it('reads the question from the screenshot when there is no text', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => reply('防抖和节流的区别\ndebounce throttle'))
    vi.stubGlobal('fetch', fetchMock)
    try {
      await expect(rewriteKnowledgeQuery('vision', '', '', undefined, '/9j/AAAA')).resolves.toBe(
        '防抖和节流的区别\ndebounce throttle'
      )
      const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
      expect(body.messages[0].content).toEqual([
        { type: 'text', text: expect.stringContaining('截图') },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/AAAA' } }
      ])
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
