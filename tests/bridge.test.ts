import { describe, expect, it, vi } from 'vitest'
import type { InlineKeyboard, InteractionEvent, ReplyTarget } from '@tencent-connect/qqbot-nodejs'
import { QQHarnessBridge } from '../src/bridge.js'
import type { Config } from '../src/config.js'

const config: Config = {
  appId: 'test-app',
  appSecretRef: 'QQBOT_APP_SECRET',
  accountId: 'default',
  cwd: '/tmp/qqbot-test',
  markdownSupport: true,
  c2cPolicy: 'open',
  c2cAllowFrom: [],
  groupPolicy: 'open',
  groupAllowFrom: [],
  requireMentionInGroup: true,
  ignoreOtherMentions: true,
  typingIndicator: false,
  imageInputMode: 'auto',
  startupTimeoutMs: 1_000,
  responseTimeoutMs: 1_000,
  approvalTimeoutMs: 1_000,
  mediaDownloadTimeoutMs: 1_000,
  sendTimeoutMs: 1_000,
  sendRetries: 0,
  maxReplyChars: 3_500,
  maxSeenMessageIds: 100,
  maxOutboundFileBytes: 100 * 1024 * 1024,
  systemPrompt: 'QQ test instructions',
}

class FakeBot {
  readonly appId = 'test-app'
  readonly sent: string[] = []
  readonly sentImages: Buffer[] = []
  readonly sentFiles: Array<{ source: { buffer?: Buffer; localPath?: string }; fileName?: string }> = []
  readonly sentApprovals: Array<{ target: ReplyTarget; content: string; keyboard: InlineKeyboard }> = []
  readonly interactionAcks: Array<{ id: string; code: number | undefined }> = []
  private readonly handlers = new Map<string, Array<(...args: never[]) => unknown>>()
  private finish: (() => void) | undefined

  on(event: string, handler: (...args: never[]) => unknown): this {
    const entries = this.handlers.get(event) ?? []
    entries.push(handler)
    this.handlers.set(event, entries)
    return this
  }

  use(): this { return this }

  start(signal?: AbortSignal): Promise<void> {
    queueMicrotask(() => this.emit('ready', {}))
    return new Promise(resolve => {
      this.finish = resolve
      signal?.addEventListener('abort', () => resolve(), { once: true })
    })
  }

  stop(): void { this.finish?.() }
  sendTyping(): Promise<void> { return Promise.resolve() }
  async sendImage(_target: unknown, source: { buffer: Buffer }): Promise<void> {
    this.sentImages.push(source.buffer)
  }

  async sendFile(
    _target: unknown,
    source: { buffer?: Buffer; localPath?: string },
    options?: { fileName?: string },
  ): Promise<void> {
    this.sentFiles.push({ source, ...options?.fileName === undefined ? {} : { fileName: options.fileName } })
  }

  async sendText(_target: unknown, text: string): Promise<void> {
    this.sent.push(text)
  }

  async sendTextWithKeyboard(target: ReplyTarget, content: string, keyboard: InlineKeyboard): Promise<void> {
    this.sentApprovals.push({ target, content, keyboard })
  }

  async acknowledgeInteraction(id: string, code?: number): Promise<void> {
    this.interactionAcks.push({ id, code })
  }

  async message(message: unknown): Promise<void> {
    await this.emit('message', {}, message)
  }

  async interaction(event: InteractionEvent): Promise<void> {
    await this.emit('interaction', {}, event)
  }

  private async emit(event: string, ...args: unknown[]): Promise<void> {
    for (const handler of this.handlers.get(event) ?? []) await handler(...args as never[])
  }
}

function context(secret: string | undefined): never {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  return {
    logger: vi.fn(() => logger),
    credentials: { resolve: vi.fn(async () => secret === undefined ? undefined : { value: secret, source: 'test' }) },
    sessionPersistence: { list: vi.fn(async () => []) },
  } as never
}

function contextWithAgentReply(commands = {
  execute: vi.fn(async () => ({ commandId: 'cmd-default', result: { kind: 'success' as const, text: 'command reply' } })),
  list: vi.fn(() => []),
}): never {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  const events: unknown[] = []
  const sessionQuery = { observeSession: vi.fn(async () => ({
    header: {}, events: [...events], [Symbol.dispose]: vi.fn(),
  })) }
  const ref = { attachmentId: 'sha256:reply', mediaType: 'image/png', bytes: 3, width: 1, height: 1 }
  const agent = {
    status: 'idle',
    options: { provider: 'deepseek', model: 'deepseek-chat' },
    session: { events, id: 'bridge-session', get seq() { return events.length } },
    ctx: { sessionQuery },
    inject: vi.fn(),
    followup: vi.fn(() => {
      events.push({
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: 'model reply' }, { type: 'image', attachment: ref }] } },
      })
      events.push({ type: 'turn/end', data: { reason: { kind: 'stop' } } })
    }),
    whenIdle: vi.fn(async () => undefined),
  }
  const mount = vi.fn(async () => ({ id: 'standard' }))
  return {
    logger: vi.fn(() => logger),
    credentials: { resolve: vi.fn(async () => ({ value: 'resolved-secret', source: 'test' })) },
    sessionQuery,
    sessionPersistence: { list: vi.fn(async () => []) },
    agentDefaultModel: { currentSelection: vi.fn(() => ({ provider: 'deepseek', model: 'deepseek-chat' })) },
    agentPresets: { defaultId: 'standard', mount },
    llm: { resolveModelInfo: vi.fn(async () => ({ inputModalities: ['text'] })) },
    agents: {
      create: vi.fn(async (options: { setup?: (ctx: never) => Promise<void> }) => {
        await options.setup?.({
          systemPrompt: { section: vi.fn(() => vi.fn()) },
          tools: { register: vi.fn(() => vi.fn()) },
          on: vi.fn(() => vi.fn()),
        } as never)
        return { agent, dispose: vi.fn(async () => undefined) }
      }),
      get: vi.fn(),
    },
    commands,
    attachments: {
      imageLimits: { maxImagesPerMessage: 4, maxMessageImageBytes: 10_000, maxImageBytes: 10_000 },
      readImage: vi.fn(async () => ({ ref, data: new Uint8Array([1, 2, 3]) })),
    },
  } as never
}

function contextWithApproval(): never {
  type ApprovalListener = (request: never, next: () => Promise<'unavailable'>) => Promise<string>
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  const events: unknown[] = []
  const sessionQuery = { observeSession: vi.fn(async () => ({
    header: {}, events: [...events], [Symbol.dispose]: vi.fn(),
  })) }
  let approvalListener: ApprovalListener | undefined
  let running: Promise<unknown> | undefined
  const agent: Record<string, unknown> = {
    status: 'idle',
    options: { provider: 'deepseek', model: 'deepseek-chat' },
    session: { events, id: 'bridge-session', get seq() { return events.length } },
    ctx: { sessionQuery },
    inject: vi.fn(),
    followup: vi.fn(() => {
      if (approvalListener === undefined) throw new Error('approval listener was not registered')
      events.push({
        type: 'tool/call',
        data: {
          callId: 'approval-call',
          name: 'bash',
          arguments: JSON.stringify({ command: 'curl https://example.test/file -o /tmp/file' }),
        },
      })
      running = approvalListener({
        agent,
        toolName: 'bash',
        callId: 'approval-call',
        reason: 'escalate sandbox to danger-full-access: download the QQ attachment',
      } as never, async () => 'unavailable').then((outcome) => {
        events.push({
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: `approval result: ${outcome}` }] } },
        })
        events.push({ type: 'turn/end', data: { reason: { kind: 'stop' } } })
      })
    }),
    whenIdle: vi.fn(async () => running),
  }
  return {
    logger: vi.fn(() => logger),
    credentials: { resolve: vi.fn(async () => ({ value: 'resolved-secret', source: 'test' })) },
    sessionQuery,
    sessionPersistence: { list: vi.fn(async () => []) },
    agentDefaultModel: { currentSelection: vi.fn(() => ({ provider: 'deepseek', model: 'deepseek-chat' })) },
    agentPresets: { defaultId: 'standard', mount: vi.fn(async () => ({ id: 'standard' })) },
    llm: { resolveModelInfo: vi.fn(async () => ({ inputModalities: ['text'] })) },
    agents: {
      create: vi.fn(async (options: { setup?: (ctx: never) => Promise<void> }) => {
        await options.setup?.({
          systemPrompt: { section: vi.fn(() => vi.fn()) },
          tools: { register: vi.fn(() => vi.fn()) },
          on: vi.fn((_name: string, listener: ApprovalListener) => {
            approvalListener = listener
            return vi.fn()
          }),
        } as never)
        return { agent, dispose: vi.fn(async () => undefined) }
      }),
      get: vi.fn(),
    },
    attachments: {
      imageLimits: { maxImagesPerMessage: 4, maxMessageImageBytes: 10_000, maxImageBytes: 10_000 },
    },
  } as never
}

describe('QQHarnessBridge', () => {
  it('resolves the secret, reaches Gateway readiness, and replies to a live command', async () => {
    const bot = new FakeBot()
    const factory = vi.fn((options: { appSecret: string, markdownSupport: boolean }) => {
      expect(options.appSecret).toBe('resolved-secret')
      expect(options.markdownSupport).toBe(true)
      return bot as never
    })
    const bridge = new QQHarnessBridge(context('resolved-secret'), config, factory as never)

    await bridge.start()
    await bot.message({
      messageId: 'm1',
      kind: 'c2c',
      senderId: 'u1',
      content: '/bot-ping',
      replyTarget: { scope: 'c2c', openid: 'u1', msgId: 'm1' },
    })

    expect(factory).toHaveBeenCalledOnce()
    expect(bot.sent).toEqual(['pong — DeepSeek Harness QQBot 已连接。'])
    await bridge.stop()
  })

  it('stays inactive before constructing the SDK client when the credential is absent', async () => {
    const factory = vi.fn()
    const bridge = new QQHarnessBridge(context(undefined), config, factory as never)
    await expect(bridge.start()).resolves.toBeUndefined()
    expect(factory).not.toHaveBeenCalled()
    await bridge.stop()
  })

  it('stays inactive without constructing the SDK client when the AppID is absent', async () => {
    const factory = vi.fn()
    const bridge = new QQHarnessBridge(context('resolved-secret'), { ...config, appId: '' }, factory as never)
    await expect(bridge.start()).resolves.toBeUndefined()
    expect(factory).not.toHaveBeenCalled()
    await bridge.stop()
  })

  it('runs an ordinary message through a Harness agent and sends text plus image output', async () => {
    const bot = new FakeBot()
    const bridge = new QQHarnessBridge(contextWithAgentReply(), config, () => bot as never)
    await bridge.start()

    await bot.message({
      messageId: 'm2',
      kind: 'c2c',
      senderId: 'u1',
      senderName: 'Alice',
      content: 'hello model',
      attachments: [],
      replyTarget: { scope: 'c2c', openid: 'u1', msgId: 'm2' },
    })

    expect(bot.sent).toEqual(['model reply'])
    expect(bot.sentImages).toEqual([Buffer.from([1, 2, 3])])
    await bridge.stop()
  })

  it('routes Harness slash commands directly without sending them to the model', async () => {
    const bot = new FakeBot()
    const commands = {
      execute: vi.fn(async () => ({
        commandId: 'cmd-goal',
        result: { kind: 'success' as const, text: 'Goal status: active' },
      })),
      list: vi.fn(() => [{ name: 'goal' }]),
    }
    const bridge = new QQHarnessBridge(contextWithAgentReply(commands), config, () => bot as never)
    await bridge.start()

    await bot.message({
      messageId: 'command-message',
      kind: 'c2c',
      senderId: 'u1',
      content: '/goal status',
      attachments: [],
      replyTarget: { scope: 'c2c', openid: 'u1', msgId: 'command-message' },
    })

    expect(commands.execute).toHaveBeenCalledWith(expect.anything(), '/goal status', [], expect.any(AbortSignal))
    expect(bot.sent).toEqual(['Goal status: active'])
    expect(bot.sentImages).toEqual([])
    await bridge.stop()
  })

  it('handles /new as a local session rotation instead of model input', async () => {
    const bot = new FakeBot()
    const commands = {
      execute: vi.fn(),
      list: vi.fn(() => []),
    }
    const ctx = contextWithAgentReply(commands) as unknown as {
      agents: { create: ReturnType<typeof vi.fn> }
    }
    const bridge = new QQHarnessBridge(ctx as never, config, () => bot as never)
    await bridge.start()

    await bot.message({
      messageId: 'before-new',
      kind: 'c2c',
      senderId: 'u1',
      content: 'remember this',
      attachments: [],
      replyTarget: { scope: 'c2c', openid: 'u1', msgId: 'before-new' },
    })
    await bot.message({
      messageId: 'new-command',
      kind: 'c2c',
      senderId: 'u1',
      content: '/new',
      attachments: [],
      replyTarget: { scope: 'c2c', openid: 'u1', msgId: 'new-command' },
    })

    expect(ctx.agents.create).toHaveBeenCalledTimes(2)
    expect(commands.execute).not.toHaveBeenCalled()
    expect(bot.sent.at(-1)).toBe('已新建会话。接下来的消息将从空白上下文开始，原会话记录仍然保留。')
    await bridge.stop()
  })

  it('sends a real PNG payload through the image self-test command', async () => {
    const bot = new FakeBot()
    const bridge = new QQHarnessBridge(context('resolved-secret'), config, () => bot as never)
    await bridge.start()

    await bot.message({
      messageId: 'm3',
      kind: 'c2c',
      senderId: 'u1',
      content: '/bot-image-test',
      replyTarget: { scope: 'c2c', openid: 'u1', msgId: 'm3' },
    })

    expect(bot.sentImages).toHaveLength(1)
    expect(bot.sentImages[0]?.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    expect(bot.sent).toEqual(['蓝色测试图片发送成功。'])
    await bridge.stop()
  })

  it('sends a real text attachment through the file self-test command', async () => {
    const bot = new FakeBot()
    const bridge = new QQHarnessBridge(context('resolved-secret'), config, () => bot as never)
    await bridge.start()

    await bot.message({
      messageId: 'm4',
      kind: 'c2c',
      senderId: 'u1',
      content: '/bot-file-test',
      replyTarget: { scope: 'c2c', openid: 'u1', msgId: 'm4' },
    })

    expect(bot.sentFiles).toEqual([{
      source: { buffer: Buffer.from('DeepSeek Harness QQBot file upload test\n', 'utf8') },
      fileName: 'qqbot-file-test.txt',
    }])
    expect(bot.sent).toEqual(['文本测试附件发送成功。'])
    await bridge.stop()
  })

  it('pushes and resolves a Harness approval through a QQ button interaction', async () => {
    const bot = new FakeBot()
    const bridge = new QQHarnessBridge(contextWithApproval(), config, () => bot as never)
    await bridge.start()

    const turn = bot.message({
      messageId: 'approval-message',
      kind: 'c2c',
      senderId: 'approval-user',
      content: 'download the file',
      attachments: [],
      replyTarget: { scope: 'c2c', targetId: 'approval-user', msgId: 'approval-message' },
    })
    await vi.waitFor(() => expect(bot.sentApprovals).toHaveLength(1))
    const approval = bot.sentApprovals[0]
    const allowData = approval?.keyboard.content.rows[0]?.buttons[0]?.action.data
    if (approval === undefined || allowData === undefined) throw new Error('allow button was not sent')

    expect(approval.target).toEqual({ scope: 'c2c', targetId: 'approval-user' })
    expect(approval.content).toContain('curl https://example.test/file -o /tmp/file')
    await bot.interaction({
      id: 'approval-interaction',
      type: 11,
      version: 1,
      user_openid: 'approval-user',
      data: { type: 1, resolved: { button_data: allowData } },
    })
    await turn

    expect(bot.interactionAcks).toEqual([{ id: 'approval-interaction', code: 0 }])
    expect(bot.sent).toContain('approval result: allowed-once')
    await bridge.stop()
  })
})
