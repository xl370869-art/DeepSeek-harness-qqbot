import { describe, expect, it } from 'vitest'
import { SeenMessageIds, sessionIdFor, splitReply, withTimeout } from '../src/util.js'

describe('sessionIdFor', () => {
  it('is stable per account and private-chat peer without exposing the openid', () => {
    const message = { kind: 'c2c' as const, senderId: 'secret-openid' }
    const first = sessionIdFor('default', message)
    expect(sessionIdFor('default', message)).toBe(first)
    expect(first).toMatch(/^qqbot-v2-c2c-[0-9a-f]{32}$/)
    expect(first).not.toContain('secret-openid')
    expect(sessionIdFor('other', message)).not.toBe(first)
  })

  it('shares one group session across senders', () => {
    const first = sessionIdFor('default', { kind: 'group', senderId: 'u1', groupOpenid: 'g1' })
    const second = sessionIdFor('default', { kind: 'group', senderId: 'u2', groupOpenid: 'g1' })
    expect(second).toBe(first)
  })
})

describe('splitReply', () => {
  it('preserves Unicode code points and trims only the complete reply', () => {
    expect(splitReply(' 甲😀乙丙 ', 2)).toEqual(['甲😀', '乙丙'])
    expect(splitReply('   ', 3)).toEqual([])
  })
})

describe('SeenMessageIds', () => {
  it('detects duplicates and evicts the oldest id', () => {
    const seen = new SeenMessageIds(2)
    expect(seen.hasOrAdd('a')).toBe(false)
    expect(seen.hasOrAdd('a')).toBe(true)
    expect(seen.hasOrAdd('b')).toBe(false)
    expect(seen.hasOrAdd('c')).toBe(false)
    expect(seen.hasOrAdd('a')).toBe(false)
  })
})

describe('withTimeout', () => {
  it('preserves fulfillment and rejects a stalled task', async () => {
    await expect(withTimeout(Promise.resolve('ok'), 50, 'fast')).resolves.toBe('ok')
    await expect(withTimeout(new Promise(() => undefined), 5, 'slow')).rejects.toThrow('slow timed out')
  })
})
