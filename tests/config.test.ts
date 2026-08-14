import { describe, expect, it } from 'vitest'
import { Config, QQ_FILE_MAX_BYTES, type Config as QQBotConfig } from '../src/config.js'

describe('Config', () => {
  it('enables QQ Markdown messages by default', () => {
    const config = Config({ appId: 'test-app', cwd: '/tmp/qqbot-test' } as QQBotConfig)

    expect(config.markdownSupport).toBe(true)
  })

  it('allows Markdown messages to be disabled for bots without permission', () => {
    const config = Config({
      appId: 'test-app',
      cwd: '/tmp/qqbot-test',
      markdownSupport: false,
    } as QQBotConfig)

    expect(config.markdownSupport).toBe(false)
  })

  it('defaults outbound files to the QQ protocol limit', () => {
    const config = Config({ appId: 'test-app', cwd: '/tmp/qqbot-test' } as QQBotConfig)

    expect(config.maxOutboundFileBytes).toBe(QQ_FILE_MAX_BYTES)
  })

  it('rejects an outbound file limit above the QQ protocol limit', () => {
    expect(() => Config({
      appId: 'test-app',
      cwd: '/tmp/qqbot-test',
      maxOutboundFileBytes: QQ_FILE_MAX_BYTES + 1,
    } as QQBotConfig)).toThrow()
  })
})
