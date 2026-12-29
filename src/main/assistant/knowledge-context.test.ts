import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  settings: { knowledgeQueryRewrite: true },
  rewrite: vi.fn(),
  retrieve: vi.fn()
}))

vi.mock('../settings', () => ({ settings: mocks.settings }))
vi.mock('../ai', () => ({ rewriteKnowledgeQuery: mocks.rewrite }))
vi.mock('../conversations', () => ({ activeConversation: () => ({}), recordKnowledge: () => {} }))
vi.mock('../knowledge/service', () => ({
  knowledgeService: {
    getSnapshot: async () => ({ activeProfileId: 'job', builtinFrontendKnowledgeEnabled: false }),
    retrieve: mocks.retrieve
  }
}))

import { retrieveKnowledgeContext } from './knowledge-context'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.settings.knowledgeQueryRewrite = true
  mocks.rewrite.mockResolvedValue('防抖 debounce')
  mocks.retrieve.mockResolvedValue(null)
})

describe('retrieveKnowledgeContext', () => {
  it('searches with what the model read from a screenshot without speech', async () => {
    await retrieveKnowledgeContext('vision', '', undefined, '', undefined, 'image-data')

    expect(mocks.rewrite).toHaveBeenCalledWith('vision', '', '', undefined, 'image-data')
    expect(mocks.retrieve).toHaveBeenCalledWith('', '防抖 debounce')
  })

  it('does not send the screenshot along when there is speech to search with', async () => {
    await retrieveKnowledgeContext('vision', '什么是防抖', undefined, '', undefined, 'image-data')

    expect(mocks.rewrite).toHaveBeenCalledWith('vision', '什么是防抖', '', undefined, undefined)
  })

  it('makes no extra model call while the rewrite setting is off', async () => {
    mocks.settings.knowledgeQueryRewrite = false
    await retrieveKnowledgeContext('vision', '', undefined, '', undefined, 'image-data')

    expect(mocks.rewrite).not.toHaveBeenCalled()
  })
})
