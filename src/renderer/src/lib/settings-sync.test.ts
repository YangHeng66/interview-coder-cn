import { describe, expect, it } from 'vitest'
import { getBlankSettings } from './settings-sync'

describe('getBlankSettings', () => {
  it('fills fields the user left empty from the main process defaults', () => {
    expect(
      getBlankSettings({ apiKey: 'sk-env', model: 'env-model' }, { apiKey: '', model: 'mine' })
    ).toEqual({ apiKey: 'sk-env' })
  })

  it('keeps switches the user turned off and numbers set to 0', () => {
    expect(
      getBlankSettings(
        { contentProtectionEnabled: true, requestHistoryTurns: 5 },
        { contentProtectionEnabled: false, requestHistoryTurns: 0 }
      )
    ).toEqual({})
  })

  it('skips defaults that are empty themselves', () => {
    expect(getBlankSettings({ apiKey: '' }, { apiKey: '' })).toEqual({})
  })
})
