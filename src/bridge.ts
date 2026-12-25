import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { ApprovalOutcome, ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import {
  accessPolicy,
  mentionGate,
  QQBot,
  type InlineKeyboard,
  type InteractionEvent,
  type Logger,
  type QQBotInboundMessage,
  type ReplyTarget,
} from '@tencent-connect/qqbot-nodejs'
import { QQApprovalManager, type QQApprovalTurn } from './approval.js'
import type { Config } from './config.js'
import { ConversationManager } from './conversations.js'
import type { OutboundFile } from './outbound-file.js'
import { SeenMessageIds, splitReply, withTimeout } from './util.js'

const OUTBOUND_TEST_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAMgAAABkCAYAAADDhn8LAAAACXBIWXMAAAPoAAAD6AG1e1JrAAACn0lEQVR4nO3XsZFCQRDEUDIhxA28g1gS4JwrCmQ8QwmoR/vh8Ty74MAN7K2DBzHicAP704FABCKQIxBH4CG4/3HgC+JwPB5HII7AQ3B9QRyBh+B81oGfWKIS1RGII/AQXF8QR+AhOH5iOQIPwf2WA/9BHJsH5wjEEXgIri+II/AQHD+xHIGH4PoP4gg8BOf3DvxJD4yAZR0IJDAClnUgkMAIWNaBQAIjYFkHAgmMgGUdCCQwApZ1IJDACFjWgUACI2BZBwIJjIBlHQgkMAKWdSCQwAhY1oFAAiNgWQcCCYyAZR0IJDAClnUgkMAIWNaBQAIjYFkHAgmMgGUdCCQwApZ1IJDACFjWgUACI2BZBwIJjIBlHQgkMAKWdSCQwAhY1oFAAiNgWQcCCYyAZR0IJDAClnUgkMAIWNaBQAIjYFkHAgmMgGUdCCQwApZ1IJDACFjWgUACI2BZBwIJjIBlHQgkMAKWdSCQwAhY1oFAAiNgWQcCCYyAZR0IJDAClnUgkMAIWNaBQAIjYFkHAgmMgGUdCCQwApZ1IJDACFjWgUACI2BZBwIJjIBlHQgkMAKWdSCQwAhY1oFAAiNgWQcCCYyAZR0IJDAClnUgkMAIWNaBQAIjYFkHAgmMgGUdCCQwApZ1IJDACFjWgUACI2BZBwIJjIBlHQgkMAKWdSCQwAhY1oFAAiNgWQcCCYyAZR0IJDAClnUgkMAIWNaBQAIjYFkHAgmMgGUdCCQwAroOBBIYAcs6EEhgBCzrQCCBEbCsA4EERsCyDgQSGAHLOhBIYAQs60AggRGwrAOBBEbAsg4EEhgByzoQSGAELOtAIIERsKwDgQRGwLIOBBIYAcs6EEhgBCzrQCCBEbCsA4EERsCyDgQSGAHLOhBIYAQs6+AFcF3qQZOWm4IAAAAASUVORK5CYII=',
  'base64',
)

const OUTBOUND_TEST_FILE = Buffer.from('DeepSeek Harness QQBot file upload test\n', 'utf8')
const INTERACTION_SUCCESS = 0
const INTERACTION_DUPLICATE = 3
const INTERACTION_NO_PERMISSION = 4

interface QQBotPort {
  readonly appId: string
  on(event: 'ready' | 'resumed', handler: (data: unknown) => void): this
  on(event: 'error', handler: (error: Error) => void): this
  on(event: 'message', handler: (ctx: unknown, message: QQBotInboundMessage) => void | Promise<void>): this
  on(event: 'interaction', handler: (ctx: unknown, event: InteractionEvent) => void | Promise<void>): this
  use(...middleware: Parameters<QQBot['use']>): this
  start(signal?: AbortSignal): Promise<void>
  stop(): void
  sendText(target: ReplyTarget, content: string): Promise<unknown>
  sendTextWithKeyboard(target: ReplyTarget, content: string, keyboard: InlineKeyboard): Promise<unknown>
  sendTyping(target: ReplyTarget, durationSec?: number): Promise<unknown>
  sendImage(target: ReplyTarget, source: { buffer: Buffer }, options?: { content?: string }): Promise<unknown>
  sendFile(
    target: ReplyTarget,
    source: { buffer?: Buffer; localPath?: string },
    options?: { content?: string; fileName?: string },
  ): Promise<unknown>
  acknowledgeInteraction(interactionId: string, code?: number, data?: Record<string, unknown>): Promise<void>
}

export type QQBotFactory = (options: ConstructorParameters<typeof QQBot>[0]) => QQBotPort

/** Live QQ Gateway ↔ DeepSeek Harness bridge. */
export class QQHarnessBridge {
  private readonly log
  private bot: QQBotPort | undefined
  private readonly approvals: QQApprovalManager
  private readonly conversations: ConversationManager
  private readonly seen: SeenMessageIds
  private readonly abort = new AbortController()
  private runTask: Promise<void> | undefined
  private stopping = false

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
    private readonly botFactory: QQBotFactory = options => new QQBot(options),
  ) {
    if (!isAbsolute(config.cwd)) throw new Error(`qqbot-channel: cwd must be absolute, got ${JSON.stringify(config.cwd)}`)
    this.log = ctx.logger('deepseek-harness-qqbot')
    this.approvals = new QQApprovalManager(
      config.approvalTimeoutMs,
      (target, content, keyboard) => this.sendApproval(target, content, keyboard),
      ctx,
    )
    this.conversations = new ConversationManager(
      ctx,
      config,
      (target, file) => this.sendLocalFile(target, file),
      (request, turn) => this.answerApproval(request, turn),
    )
    this.seen = new SeenMessageIds(config.maxSeenMessageIds)
  }

  private createBot(appSecret: string): QQBotPort {
    const sdkLogger: Logger = {
      info: (message, meta) => this.log.info(message, meta),
      warn: (message, meta) => this.log.warn(message, meta),
      error: (message, meta) => this.log.error(message, meta),
      debug: (message, meta) => this.log.debug(message, meta),
    }
    const bot = this.botFactory({
      appId: this.config.appId,
      appSecret,
      accountId: this.config.accountId,
      markdownSupport: this.config.markdownSupport,
      tokenPrefetch: 'sync',
      logger: sdkLogger,
      userAgent: 'DeepSeek-Harness-QQBot/0.1.5',
    })
    bot.use(
      accessPolicy({
        c2c: { mode: this.config.c2cPolicy, allow: this.config.c2cAllowFrom },
        group: { mode: this.config.groupPolicy, allow: this.config.groupAllowFrom },
      }),
      mentionGate({
        requireMentionInGroup: this.config.requireMentionInGroup,
        alwaysAnswerC2C: true,
        ignoreOtherMentions: this.config.ignoreOtherMentions,
      }),
    )
    bot.on('message', async (_middlewareContext, message) => {
      try {
        await this.handleMessage(message)
      } catch (error) {
        if (!this.stopping) this.log.error('Unhandled QQ message %s failure: %s', message.messageId, String(error))
      }
    })
    bot.on('interaction', async (_interactionContext, event) => {
      try {
        await this.handleInteraction(event)
      } catch (error) {
        if (!this.stopping) this.log.error('Unhandled QQ interaction %s failure: %s', event.id, String(error))
      }
    })
    return bot
  }

  /** Stay dormant without credentials, or authenticate and wait for QQ Gateway readiness. */
  async start(): Promise<void> {
    if (!this.config.appId.trim()) {
      this.log.info('QQ channel is inactive: configure appId or QQBOT_APP_ID to enable it')
      return
    }
    if (!this.config.appSecretRef.trim()) {
      this.log.warn('QQ channel is inactive: appSecretRef is empty')
      return
    }
    const resolved = await this.ctx.credentials.resolve(credentialRef(this.config.appSecretRef))
    const secret = resolved?.value.trim()
    if (!secret) {
      this.log.warn(
        'QQ channel is inactive: credential %s is not configured',
        JSON.stringify(this.config.appSecretRef),
      )
      return
    }
    await this.conversations.initialize()
    const bot = this.createBot(secret)
    this.bot = bot
    const ready = Promise.withResolvers<void>()
    let readySettled = false
    const resolveReady = (): void => {
      if (readySettled) return
      readySettled = true
      ready.resolve()
    }
    bot.on('ready', resolveReady)
    bot.on('resumed', resolveReady)
    bot.on('error', (error) => {
      if (!readySettled) {
        readySettled = true
        ready.reject(error)
      } else if (!this.stopping) {
        this.log.error('QQ Gateway error: %s', error.message)
      }
    })

    this.runTask = bot.start(this.abort.signal).catch((error: unknown) => {
      if (!readySettled) {
        readySettled = true
        ready.reject(error)
      } else if (!this.stopping) {
        this.log.error('QQ Gateway stopped unexpectedly: %s', String(error))
      }
    })
    try {
      await withTimeout(ready.promise, this.config.startupTimeoutMs, 'QQ Gateway startup')
      this.log.info('QQ Gateway connected for AppID %s', bot.appId)
    } catch (error) {
      await this.stop()
      throw error
    }
  }

  /** Stop ingress and drain owned conversations. */
  async stop(): Promise<void> {
    if (this.stopping) return
    this.stopping = true
    this.approvals.dispose()
    this.abort.abort()
    this.bot?.stop()
    await Promise.allSettled([
      this.runTask ?? Promise.resolve(),
      this.conversations.dispose(),
    ])
  }

  private async handleMessage(message: QQBotInboundMessage): Promise<void> {
    if (this.seen.hasOrAdd(message.messageId)) return
    const command = message.content.trim().toLowerCase()
    if (command === '/bot-ping') {
      await this.sendText(message.replyTarget, 'pong — DeepSeek Harness QQBot 已连接。')
      return
    }
    if (command === '/bot-help') {
      await this.sendText(message.replyTarget, [
        'DeepSeek Harness QQBot',
        '/bot-ping — 检查连通性',
        '/bot-image-test — 发送一张蓝色图片，检查图片出站链路',
        '/bot-file-test — 发送一个文本附件，检查文件出站链路',
        '/bot-status — 查看当前会话状态',
        '/bot-cancel — 取消当前生成',
        '/new 或 /reset — 保留旧记录并开始空白会话',
        '其他 Harness 斜杠命令会直接执行，不会发送给模型。',
        '普通消息会交给当前 Harness 默认模型处理。',
      ].join('\n'))
      return
    }
    if (command === '/bot-image-test') {
      try {
        await this.sendImage(message.replyTarget, OUTBOUND_TEST_PNG)
        await this.sendText(message.replyTarget, '蓝色测试图片发送成功。')
      } catch (error) {
        this.log.error('QQ outbound image self-test failed: %s', String(error))
        await this.sendText(message.replyTarget, '图片发送测试失败，请查看 Harness 日志。')
      }
      return
    }
    if (command === '/bot-file-test') {
      try {
        await this.requireBot().sendFile(
          message.replyTarget,
          { buffer: OUTBOUND_TEST_FILE },
          { fileName: 'qqbot-file-test.txt' },
        )
        await this.sendText(message.replyTarget, '文本测试附件发送成功。')
      } catch (error) {
        this.log.error('QQ outbound file self-test failed: %s', String(error))
        await this.sendText(message.replyTarget, '文件发送测试失败，请查看 Harness 日志。')
      }
      return
    }
    if (command === '/bot-cancel') {
      const cancelled = this.conversations.cancel(message)
      await this.sendText(message.replyTarget, cancelled ? '已请求取消当前生成。' : '当前没有正在生成的回复。')
      return
    }
    if (command === '/bot-status') {
      await this.sendText(message.replyTarget, 'QQ Gateway 正常，DeepSeek Harness 会话按私聊/群聊独立持久化。')
      return
    }

    if (this.config.typingIndicator && message.replyTarget.scope === 'c2c') {
      void this.requireBot().sendTyping(message.replyTarget, 60).catch(() => undefined)
    }
    try {
      const line = message.content.trim()
      const name = line.split(/\s+/u, 1)[0]?.toLowerCase()
      const reply = name === '/new' || name === '/reset'
        ? await this.conversations.startNew(message)
        : line.startsWith('/')
          ? await this.conversations.executeCommand(message, line)
          : await this.conversations.process(message)
      for (const chunk of splitReply(reply.text, this.config.maxReplyChars)) {
        await this.sendText(message.replyTarget, chunk)
      }
      for (const image of reply.images) {
        await this.sendImage(message.replyTarget, Buffer.from(image.data))
      }
    } catch (error) {
      this.log.error('QQ message %s failed: %s', message.messageId, String(error))
      await this.sendText(message.replyTarget, '处理消息时发生错误，请稍后重试。')
    }
  }

  private async sendText(target: ReplyTarget, text: string): Promise<void> {
    let lastError: unknown
    for (let attempt = 0; attempt <= this.config.sendRetries; attempt += 1) {
      try {
        await withTimeout(this.requireBot().sendText(target, text), this.config.sendTimeoutMs, 'QQ text send')
        return
      } catch (error) {
        lastError = error
        if (attempt < this.config.sendRetries) await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)))
      }
    }
    throw lastError
  }

  private async sendApproval(target: ReplyTarget, text: string, keyboard: InlineKeyboard): Promise<void> {
    let lastError: unknown
    for (let attempt = 0; attempt <= this.config.sendRetries; attempt += 1) {
      try {
        await withTimeout(
          this.requireBot().sendTextWithKeyboard(target, text, keyboard),
          this.config.sendTimeoutMs,
          'QQ approval send',
        )
        return
      } catch (error) {
        lastError = error
        if (attempt < this.config.sendRetries) await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)))
      }
    }
    throw lastError
  }

  private async answerApproval(
    request: ApprovalRequest,
    turn: QQApprovalTurn,
  ): Promise<ApprovalOutcome | undefined> {
    try {
      return await this.approvals.request(request, turn)
    } catch (error) {
      this.log.warn('QQ approval prompt failed; delegating to another approval channel: %s', String(error))
      return undefined
    }
  }

  private async handleInteraction(event: InteractionEvent): Promise<void> {
    const result = this.approvals.handleInteraction(event)
    if (result === 'ignored') return
    const code = result === 'unauthorized'
      ? INTERACTION_NO_PERMISSION
      : result === 'expired'
        ? INTERACTION_DUPLICATE
        : INTERACTION_SUCCESS
    if (result === 'unauthorized') this.log.warn('Rejected unauthorized QQ approval interaction %s', event.id)
    await this.requireBot().acknowledgeInteraction(event.id, code)
  }

  private async sendImage(target: ReplyTarget, data: Buffer): Promise<void> {
    let lastError: unknown
    for (let attempt = 0; attempt <= this.config.sendRetries; attempt += 1) {
      try {
        await withTimeout(
          this.requireBot().sendImage(target, { buffer: data }),
          this.config.sendTimeoutMs,
          'QQ image send',
        )
        return
      } catch (error) {
        lastError = error
        if (attempt < this.config.sendRetries) await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)))
      }
    }
    throw lastError
  }

  private async sendLocalFile(target: ReplyTarget, file: OutboundFile): Promise<void> {
    await this.requireBot().sendFile(target, { localPath: file.path }, { fileName: file.name })
  }

  private requireBot(): QQBotPort {
    if (this.bot === undefined) throw new Error('qqbot-channel: bot has not started')
    return this.bot
  }
}
