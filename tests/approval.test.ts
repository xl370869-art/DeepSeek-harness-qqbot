import { afterEach, describe, expect, it, vi } from 'vitest'
import type { InlineKeyboard, InteractionEvent, ReplyTarget } from '@tencent-connect/qqbot-nodejs'
import { QQApprovalManager } from '../src/approval.js'

interface SentApproval {
  target: ReplyTarget
  content: string
  keyboard: InlineKeyboard
}

function requestOf(signal?: AbortSignal): never {
  return {
    agent: {
      session: { id: 'approval-session' },
      ctx: { sessionQuery: { observeSession: vi.fn(async () => ({
        header: {}, [Symbol.dispose]: vi.fn(),
        events: [{
          type: 'tool/call',
          data: {
            callId: 'call-1',
            name: 'bash',
            arguments: JSON.stringify({
              command: 'curl -sL https://example.test/file -o /tmp/file',
              description: 'Download the QQ attachment',
            }),
          },
        }],
      })) } },
    },
    toolName: 'bash',
    callId: 'call-1',
    reason: 'escalate sandbox to danger-full-access: download the QQ attachment',
    ...(signal === undefined ? {} : { signal }),
  } as never
}

function interaction(buttonData: string, fields: Partial<InteractionEvent> = {}): InteractionEvent {
  return {
    id: 'interaction-1',
    type: 11,
    version: 1,
    user_openid: 'user-1',
    data: { type: 1, resolved: { button_data: buttonData } },
    ...fields,
  }
}

function buttonData(sent: SentApproval, index: number): string {
  const data = sent.keyboard.content.rows[0]?.buttons[index]?.action.data
  if (data === undefined) throw new Error('approval button missing')
  return data
}

afterEach(() => {
  vi.useRealTimers()
})

describe('QQApprovalManager', () => {
  it('pushes a two-button prompt and allows the exact C2C requester once', async () => {
    const sent: SentApproval[] = []
    const manager = new QQApprovalManager(120_000, async (target, content, keyboard) => {
      sent.push({ target, content, keyboard })
    })

    const decision = manager.request(requestOf(), {
      target: { scope: 'c2c', targetId: 'user-1', msgId: 'message-1' },
      senderId: 'user-1',
    })

    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]?.target).toEqual({ scope: 'c2c', targetId: 'user-1' })
    expect(sent[0]?.content).toContain('工具：bash')
    expect(sent[0]?.content).toContain('命令：\ncurl -sL https://example.test/file -o /tmp/file')
    expect(sent[0]?.keyboard.content.rows[0]?.buttons.map(button => button.render_data.label)).toEqual([
      '✅ 允许一次',
      '❌ 拒绝',
    ])

    await vi.waitFor(() => expect(sent).toHaveLength(1))
    const allow = buttonData(sent[0]!, 0)
    expect(manager.handleInteraction(interaction(allow))).toBe('allowed')
    await expect(decision).resolves.toBe('allowed-once')
    expect(manager.handleInteraction(interaction(allow))).toBe('expired')
    manager.dispose()
  })

  it('rejects unauthorized group clicks and accepts the initiating member', async () => {
    const sent: SentApproval[] = []
    const manager = new QQApprovalManager(120_000, async (target, content, keyboard) => {
      sent.push({ target, content, keyboard })
    })
    const decision = manager.request(requestOf(), {
      target: { scope: 'group', targetId: 'group-1', msgId: 'message-2' },
      senderId: 'member-1',
    })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    const reject = buttonData(sent[0]!, 1)

    expect(manager.handleInteraction(interaction(reject, {
      group_openid: 'group-1',
      group_member_openid: 'member-2',
    }))).toBe('unauthorized')
    expect(manager.handleInteraction(interaction(reject, {
      group_openid: 'other-group',
      group_member_openid: 'member-1',
    }))).toBe('unauthorized')
    expect(manager.handleInteraction(interaction(reject, {
      group_openid: 'group-1',
      group_member_openid: 'member-1',
    }))).toBe('rejected')
    await expect(decision).resolves.toBe('rejected')
    manager.dispose()
  })

  it('cancels an approval with its tool call signal', async () => {
    const controller = new AbortController()
    const manager = new QQApprovalManager(120_000, async () => undefined)
    const decision = manager.request(requestOf(controller.signal), {
      target: { scope: 'c2c', targetId: 'user-1' },
      senderId: 'user-1',
    })

    controller.abort()

    await expect(decision).resolves.toBe('cancelled')
    manager.dispose()
  })

  it('fails closed when the QQ user does not answer before the configured timeout', async () => {
    vi.useFakeTimers()
    const manager = new QQApprovalManager(1_000, async () => undefined)
    const decision = manager.request(requestOf(), {
      target: { scope: 'c2c', targetId: 'user-1' },
      senderId: 'user-1',
    })

    await vi.advanceTimersByTimeAsync(1_000)

    await expect(decision).resolves.toBe('rejected')
    manager.dispose()
  })

  it('surfaces proactive-send failures so the Web answerer can take over', async () => {
    const manager = new QQApprovalManager(120_000, async () => {
      throw new Error('QQ active-message quota exceeded')
    })

    await expect(manager.request(requestOf(), {
      target: { scope: 'c2c', targetId: 'user-1' },
      senderId: 'user-1',
    })).rejects.toThrow('active-message quota')
    manager.dispose()
  })
})


describe('approval preview cancellation', () => {
  it('returns cancellation without waiting for a slow query and never sends stale buttons', async () => {
    const controller = new AbortController()
    const query = Promise.withResolvers<unknown>()
    const release = vi.fn()
    const send = vi.fn(async () => undefined)
    const manager = new QQApprovalManager(120_000, send)
    const request = {
      agent: {
        session: { id: 'slow-query' },
        ctx: { sessionQuery: { observeSession: () => query.promise } },
      },
      toolName: 'bash', callId: 'slow-call', signal: controller.signal,
    }
    const pending = manager.request(request as never, {
      target: { scope: 'c2c', targetId: 'user-1' }, senderId: 'user-1',
    })
    controller.abort()
    await expect(pending).resolves.toBe('cancelled')
    query.resolve({ header: {}, events: [], [Symbol.dispose]: release })
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce())
    expect(send).not.toHaveBeenCalled()
    manager.dispose()
  })
})
