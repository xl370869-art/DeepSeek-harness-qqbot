import { describe, expect, it, vi } from 'vitest'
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

  async message(message: unknown): Promise<void> {
    await this.emit('message', {}, message)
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

function contextWithAgentReply(): never {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  const events: unknown[] = []
  const ref = { attachmentId: 'sha256:reply', mediaType: 'image/png', bytes: 3, width: 1, height: 1 }
  const agent = {
    status: 'idle',
    options: { provider: 'deepseek', model: 'deepseek-chat' },
    session: { events },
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
    sessionPersistence: { list: vi.fn(async () => []) },
    agentDefaultModel: { currentSelection: vi.fn(() => ({ provider: 'deepseek', model: 'deepseek-chat' })) },
    agentPresets: { defaultId: 'standard', mount },
    llm: { resolveModelInfo: vi.fn(async () => ({ inputModalities: ['text'] })) },
    agents: {
      create: vi.fn(async (options: { setup?: (ctx: never) => Promise<void> }) => {
        await options.setup?.({ tools: { register: vi.fn(() => vi.fn()) } } as never)
        return { agent, dispose: vi.fn(async () => undefined) }
      }),
      get: vi.fn(),
    },
    attachments: {
      imageLimits: { maxImagesPerMessage: 4, maxMessageImageBytes: 10_000, maxImageBytes: 10_000 },
      readImage: vi.fn(async () => ({ ref, data: new Uint8Array([1, 2, 3]) })),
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

  it('fails before constructing the SDK client when the credential is absent', async () => {
    const factory = vi.fn()
    const bridge = new QQHarnessBridge(context(undefined), config, factory as never)
    await expect(bridge.start()).rejects.toThrow('QQBOT_APP_SECRET')
    expect(factory).not.toHaveBeenCalled()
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
})
