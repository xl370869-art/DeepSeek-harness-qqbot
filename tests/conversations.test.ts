import { describe, expect, it, vi } from 'vitest'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { ConversationManager } from '../src/conversations.js'
import type { Config } from '../src/config.js'
import { sessionIdFor } from '../src/util.js'

const config = {
  accountId: 'default',
  cwd: '/tmp/qqbot-test',
  responseTimeoutMs: 1_000,
  approvalTimeoutMs: 1_000,
  mediaDownloadTimeoutMs: 1_000,
  imageInputMode: 'auto',
  systemPrompt: 'QQ test instructions',
} as Config

describe('ConversationManager', () => {
  it('creates a persistent Harness agent and returns its assistant text', async () => {
    const events: unknown[] = []
    let promptText: (() => string) | undefined
    let promptDuringTurn = ''
    const section = vi.fn((value: { text: string | (() => string) }) => {
      if (typeof value.text === 'function') promptText = value.text
      return vi.fn()
    })
    const agent = {
      status: 'idle',
      options: { provider: 'deepseek', model: 'deepseek-chat' },
      session: { events, get seq() { return events.length }, id: 'session-test' },
      inject: vi.fn(),
      followup: vi.fn(() => {
        promptDuringTurn = promptText?.() ?? ''
        events.push({
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: 'Harness reply' }] } },
        })
        events.push({ type: 'turn/end', data: { reason: { kind: 'stop' } } })
      }),
      whenIdle: vi.fn(async () => undefined),
    }
    const dispose = vi.fn(async () => undefined)
    const mount = vi.fn(async () => ({ id: 'standard' }))
    const create = vi.fn(async (options: { setup?: (ctx: never) => Promise<void> }) => {
      await options.setup?.({
        systemPrompt: { section },
        tools: { register: vi.fn(() => vi.fn()) },
        on: vi.fn(() => vi.fn()),
      } as never)
      return { agent, dispose }
    })
    const ctx = {
      sessionQuery: { observeSession: vi.fn(async () => ({
        header: {}, events: [...events], [Symbol.dispose]: vi.fn(),
      })) },
      sessionPersistence: { list: vi.fn(async () => []) },
      agentDefaultModel: { currentSelection: vi.fn(() => ({ provider: 'deepseek', model: 'deepseek-chat' })) },
      agentPresets: { defaultId: 'standard', mount },
      llm: { resolveModelInfo: vi.fn(async () => ({ inputModalities: ['text'] })) },
      agents: { create, get: vi.fn() },
      attachments: {
        imageLimits: { maxImagesPerMessage: 4, maxMessageImageBytes: 10_000, maxImageBytes: 10_000 },
      },
    } as never
    const manager = new ConversationManager(ctx, config, vi.fn(async () => undefined), async () => undefined)
    await manager.initialize()

    const reply = await manager.process({
      messageId: 'm1',
      kind: 'c2c',
      senderId: 'u1',
      senderName: 'Alice',
      content: 'hello',
      attachments: [],
      replyTarget: { scope: 'c2c', openid: 'u1', msgId: 'm1' },
    } as never)

    expect(create).toHaveBeenCalledOnce()
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      meta: { cwd: '/tmp/qqbot-test', agentPreset: 'standard' },
      setup: expect.any(Function),
    }))
    expect(mount).toHaveBeenCalledWith(expect.anything(), 'standard')
    expect(section).toHaveBeenCalledWith(expect.objectContaining({ name: 'channel:qq', order: 190 }))
    expect(promptDuringTurn).toBe(config.systemPrompt)
    expect(promptText?.()).toBe('')
    expect(agent.inject).not.toHaveBeenCalled()
    expect(agent.followup).toHaveBeenCalledOnce()
    expect(reply).toEqual({ text: 'Harness reply', images: [] })
    await manager.dispose()
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('restores the recorded agent preset before resuming a conversation', async () => {
    const message = {
      messageId: 'm2',
      kind: 'c2c',
      senderId: 'u2',
      senderName: 'Bob',
      content: 'hello again',
      attachments: [],
      replyTarget: { scope: 'c2c', openid: 'u2', msgId: 'm2' },
    } as const
    const id = sessionIdFor(config.accountId, message as never)
    const events: unknown[] = []
    const agent = {
      status: 'idle',
      options: { provider: 'deepseek', model: 'deepseek-chat' },
      session: { events, get seq() { return events.length }, id: 'session-test' },
      followup: vi.fn(() => {
        events.push({
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: 'Resumed reply' }] } },
        })
        events.push({ type: 'turn/end', data: { reason: { kind: 'stop' } } })
      }),
      whenIdle: vi.fn(async () => undefined),
    }
    const dispose = vi.fn(async () => undefined)
    const mount = vi.fn(async () => ({ id: 'minimal' }))
    const section = vi.fn(() => vi.fn())
    const resume = vi.fn(async (options: { setup?: (ctx: never) => Promise<void> }) => {
      await options.setup?.({
        systemPrompt: { section },
        tools: { register: vi.fn(() => vi.fn()) },
        on: vi.fn(() => vi.fn()),
      } as never)
      return { agent, dispose }
    })
    const inspect = vi.fn(async () => ({
      header: { version: 0, id, createdAt: 1, cwd: config.cwd, agentPreset: 'minimal' },
      events: [...events], [Symbol.dispose]: vi.fn(),
    }))
    const ctx = {
      sessionQuery: { observeSession: inspect },
      sessionPersistence: {
        list: vi.fn(async () => [{ header: { id } }]),
        inspect,
      },
      agentDefaultModel: { currentSelection: vi.fn(() => ({ provider: 'deepseek', model: 'deepseek-chat' })) },
      agentPresets: { defaultId: 'standard', mount },
      llm: { resolveModelInfo: vi.fn(async () => ({ inputModalities: ['text'] })) },
      agents: { resume, get: vi.fn() },
      attachments: {
        imageLimits: { maxImagesPerMessage: 4, maxMessageImageBytes: 10_000, maxImageBytes: 10_000 },
      },
    } as never
    const manager = new ConversationManager(ctx, config, vi.fn(async () => undefined), async () => undefined)
    await manager.initialize()

    const reply = await manager.process(message as never)

    expect(inspect).toHaveBeenCalledWith(id, { projectionMode: 'none' })
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ setup: expect.any(Function) }))
    expect(mount).toHaveBeenCalledWith(expect.anything(), 'minimal')
    expect(section).toHaveBeenCalledWith(expect.objectContaining({ name: 'channel:qq', order: 190 }))
    expect(reply).toEqual({ text: 'Resumed reply', images: [] })
    await manager.dispose()
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('borrows a live Web agent and excludes its earlier output from the QQ reply', async () => {
    const message = {
      messageId: 'm-live',
      kind: 'c2c',
      senderId: 'u-live',
      senderName: 'Dana',
      content: 'QQ follow-up',
      attachments: [],
      replyTarget: { scope: 'c2c', openid: 'u-live', msgId: 'm-live' },
    } as const
    const id = sessionIdFor(config.accountId, message as never)
    const events: unknown[] = []
    const disposeTool = vi.fn()
    const disposeApproval = vi.fn()
    const disposeInstructions = vi.fn()
    const register = vi.fn(() => disposeTool)
    const on = vi.fn(() => disposeApproval)
    const section = vi.fn(() => disposeInstructions)
    let idleCalls = 0
    const agent = {
      id,
      status: 'idle',
      options: { provider: 'deepseek', model: 'deepseek-chat' },
      session: { events, get seq() { return events.length }, id: 'session-test' },
      ctx: {
        systemPrompt: { section },
        tools: { register },
        on,
      },
      followup: vi.fn(() => {
        events.push({
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: 'QQ reply' }] } },
        })
        events.push({ type: 'turn/end', data: { reason: { kind: 'stop' } } })
      }),
      whenIdle: vi.fn(async () => {
        idleCalls += 1
        if (idleCalls === 1) {
          events.push({
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: 'Earlier Web reply' }] } },
          })
          events.push({ type: 'turn/end', data: { reason: { kind: 'stop' } } })
        }
      }),
    }
    const inspect = vi.fn()
    const resume = vi.fn()
    const create = vi.fn()
    const ctx = {
      sessionQuery: { observeSession: vi.fn(async () => ({
        header: {}, events: [...events], [Symbol.dispose]: vi.fn(),
      })) },
      sessionPersistence: { list: vi.fn(async () => [{ header: { id } }]), inspect },
      agentDefaultModel: { currentSelection: vi.fn() },
      agentPresets: { defaultId: 'standard', mount: vi.fn() },
      llm: { resolveModelInfo: vi.fn(async () => ({ inputModalities: ['text'] })) },
      agents: { get: vi.fn(() => agent), resume, create },
      attachments: {
        imageLimits: { maxImagesPerMessage: 4, maxMessageImageBytes: 10_000, maxImageBytes: 10_000 },
      },
    } as never
    const manager = new ConversationManager(ctx, config, vi.fn(async () => undefined), async () => undefined)
    await manager.initialize()

    await expect(manager.process(message as never)).resolves.toEqual({ text: 'QQ reply', images: [] })

    expect(register).toHaveBeenCalledWith(expect.objectContaining({ name: 'qq_send_file' }))
    expect(section).toHaveBeenCalledWith(expect.objectContaining({ name: 'channel:qq', order: 190 }))
    expect(on).toHaveBeenCalledWith('approval/request', expect.any(Function), { prepend: true })
    expect(inspect).not.toHaveBeenCalled()
    expect(resume).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
    expect(agent.whenIdle).toHaveBeenCalledTimes(2)
    await manager.dispose()
    expect(disposeTool).toHaveBeenCalledOnce()
    expect(disposeApproval).toHaveBeenCalledOnce()
    expect(disposeInstructions).toHaveBeenCalledOnce()
  })

  it('registers qq_send_file and uploads only during the active QQ turn', async () => {
    let fileTool: ToolDefinition | undefined
    let runningUpload: Promise<unknown> | undefined
    const events: unknown[] = []
    const replyTarget = { scope: 'c2c', openid: 'u3', msgId: 'm3' } as const
    const sendFile = vi.fn(async () => undefined)
    const agent = {
      status: 'idle',
      options: { provider: 'deepseek', model: 'deepseek-chat' },
      session: { events, get seq() { return events.length }, id: 'session-test' },
      inject: vi.fn(),
      followup: vi.fn(() => {
        if (fileTool === undefined) throw new Error('qq_send_file was not registered')
        runningUpload = fileTool.execute(
          { path: 'README.md' },
          { signal: new AbortController().signal } as never,
        )
        events.push({
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: '文件已发送。' }] } },
        })
        events.push({ type: 'turn/end', data: { reason: { kind: 'stop' } } })
      }),
      whenIdle: vi.fn(async () => runningUpload),
    }
    const register = vi.fn((definition: ToolDefinition) => {
      fileTool = definition
      return vi.fn()
    })
    const ctx = {
      sessionQuery: { observeSession: vi.fn(async () => ({
        header: {}, events: [...events], [Symbol.dispose]: vi.fn(),
      })) },
      sessionPersistence: { list: vi.fn(async () => []) },
      agentDefaultModel: { currentSelection: vi.fn(() => ({ provider: 'deepseek', model: 'deepseek-chat' })) },
      agentPresets: { defaultId: 'standard', mount: vi.fn(async () => ({ id: 'standard' })) },
      llm: { resolveModelInfo: vi.fn(async () => ({ inputModalities: ['text'] })) },
      agents: {
        create: vi.fn(async (options: { setup?: (ctx: never) => Promise<void> }) => {
          await options.setup?.({
            systemPrompt: { section: vi.fn(() => vi.fn()) },
            tools: { register },
            on: vi.fn(() => vi.fn()),
          } as never)
          return { agent, dispose: vi.fn(async () => undefined) }
        }),
        get: vi.fn(),
      },
      attachments: {
        imageLimits: { maxImagesPerMessage: 4, maxMessageImageBytes: 10_000, maxImageBytes: 10_000 },
      },
    } as never
    const localConfig = { ...config, cwd: process.cwd(), maxOutboundFileBytes: 100 * 1024 * 1024 }
    const manager = new ConversationManager(ctx, localConfig, sendFile, async () => undefined)
    await manager.initialize()

    await expect(manager.process({
      messageId: 'm3',
      kind: 'c2c',
      senderId: 'u3',
      senderName: 'Carol',
      content: '把 README.md 发给我',
      attachments: [],
      replyTarget,
    } as never)).resolves.toEqual({ text: '文件已发送。', images: [] })

    expect(register).toHaveBeenCalledWith(expect.objectContaining({ name: 'qq_send_file' }))
    expect(sendFile).toHaveBeenCalledWith(replyTarget, expect.objectContaining({
      name: 'README.md',
      bytes: expect.any(Number),
    }))
    if (fileTool === undefined) throw new Error('qq_send_file was not registered')
    await expect(fileTool.execute(
      { path: 'README.md' },
      { signal: new AbortController().signal } as never,
    )).rejects.toThrow('no active QQ turn')
    await manager.dispose()
  })

  it('answers approvals only while the matching Agent is driven by QQ', async () => {
    type ApprovalListener = (
      request: never,
      next: () => Promise<'unavailable'>,
    ) => Promise<'allowed-once' | 'unavailable'>
    let approvalListener: ApprovalListener | undefined
    let runningApproval: Promise<unknown> | undefined
    const events: unknown[] = []
    const replyTarget = { scope: 'c2c', targetId: 'approval-user', msgId: 'approval-message' } as const
    const answerApproval = vi.fn(async () => 'allowed-once' as const)
    const next = vi.fn(async () => 'unavailable' as const)
    const agent: Record<string, unknown> = {
      status: 'idle',
      options: { provider: 'deepseek', model: 'deepseek-chat' },
      session: { events, get seq() { return events.length }, id: 'session-test' },
      inject: vi.fn(),
      followup: vi.fn(() => {
        if (approvalListener === undefined) throw new Error('approval listener was not registered')
        runningApproval = approvalListener({
          agent,
          toolName: 'bash',
          callId: 'call-approval',
          reason: 'needs wider sandbox access',
        } as never, next).then((outcome) => {
          events.push({
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: `approval: ${outcome}` }] } },
          })
          events.push({ type: 'turn/end', data: { reason: { kind: 'stop' } } })
        })
      }),
      whenIdle: vi.fn(async () => runningApproval),
    }
    const on = vi.fn((name: string, listener: ApprovalListener, options: { prepend: boolean }) => {
      expect(name).toBe('approval/request')
      expect(options).toEqual({ prepend: true })
      approvalListener = listener
      return vi.fn()
    })
    const ctx = {
      sessionQuery: { observeSession: vi.fn(async () => ({
        header: {}, events: [...events], [Symbol.dispose]: vi.fn(),
      })) },
      sessionPersistence: { list: vi.fn(async () => []) },
      agentDefaultModel: { currentSelection: vi.fn(() => ({ provider: 'deepseek', model: 'deepseek-chat' })) },
      agentPresets: { defaultId: 'standard', mount: vi.fn(async () => ({ id: 'standard' })) },
      llm: { resolveModelInfo: vi.fn(async () => ({ inputModalities: ['text'] })) },
      agents: {
        create: vi.fn(async (options: { setup?: (ctx: never) => Promise<void> }) => {
          await options.setup?.({
            systemPrompt: { section: vi.fn(() => vi.fn()) },
            tools: { register: vi.fn(() => vi.fn()) },
            on,
          } as never)
          return { agent, dispose: vi.fn(async () => undefined) }
        }),
        get: vi.fn(),
      },
      attachments: {
        imageLimits: { maxImagesPerMessage: 4, maxMessageImageBytes: 10_000, maxImageBytes: 10_000 },
      },
    } as never
    const manager = new ConversationManager(ctx, config, vi.fn(async () => undefined), answerApproval)
    await manager.initialize()

    await expect(manager.process({
      messageId: 'approval-message',
      kind: 'c2c',
      senderId: 'approval-user',
      content: 'download the file',
      attachments: [],
      replyTarget,
    } as never)).resolves.toEqual({ text: 'approval: allowed-once', images: [] })

    expect(answerApproval).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'bash' }), {
      target: replyTarget,
      senderId: 'approval-user',
    })
    expect(next).not.toHaveBeenCalled()
    if (approvalListener === undefined) throw new Error('approval listener was not registered')
    await expect(approvalListener({ agent, toolName: 'bash' } as never, next)).resolves.toBe('unavailable')
    expect(answerApproval).toHaveBeenCalledOnce()
    expect(next).toHaveBeenCalledOnce()
    await manager.dispose()
  })
})
