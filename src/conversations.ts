import { inspectSession, readSessionEvents } from './session-read.js'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { resolveSessionPreset } from './session-preset.js'
import type { CommandExecution } from '@deepseek-ai/dsh-commands'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ApprovalOutcome, ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import type { QQBotInboundMessage, ReplyTarget } from '@tencent-connect/qqbot-nodejs'
import type { QQApprovalTurn } from './approval.js'
import type { Config } from './config.js'
import { inboundContent } from './inbound.js'
import { resolveOutboundFile, type OutboundFile } from './outbound-file.js'
import { sessionIdFor, withTimeout } from './util.js'

/** Completed response from one QQ-triggered Harness turn. */
export interface ConversationReply {
  text: string
  images: Array<{ data: Uint8Array; mediaType: string; name?: string }>
}

/** Upload one validated local file to the active QQ reply target. */
export type ConversationFileSender = (target: ReplyTarget, file: OutboundFile) => Promise<void>

/** Answer one approval for the active QQ turn, or delegate by returning `undefined`. */
export type ConversationApprovalAnswerer = (
  request: ApprovalRequest,
  turn: QQApprovalTurn,
) => Promise<ApprovalOutcome | undefined>

/** One live agent plus only the lifecycle capability this manager owns. */
interface ConversationAgentBinding {
  agent: Agent
  release(): Promise<void>
}

interface CommandRuntimePort {
  list(agent: Agent): ReadonlyArray<{ name: string }>
  execute(agent: Agent, line: string, attachments: readonly never[], signal: AbortSignal): Promise<CommandExecution | undefined>
}

/** Owns deterministic QQ conversation agents and their persisted resume lifecycle. */
export class ConversationManager {
  private readonly bindings = new Map<string, ConversationAgentBinding>()
  private readonly creations = new Map<string, Promise<ConversationAgentBinding>>()
  private readonly queues = new Map<string, Promise<unknown>>()
  private readonly rotations = new Map<string, Promise<void>>()
  private readonly activeIds = new Map<string, string>()
  private readonly activeTurns = new Map<string, QQApprovalTurn>()
  private persistedIds = new Set<string>()

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
    private readonly sendFile: ConversationFileSender,
    private readonly answerApproval: ConversationApprovalAnswerer,
  ) {}

  /** Snapshot persisted identities once before accepting traffic. */
  async initialize(): Promise<void> {
    const headers = await this.ctx.sessionPersistence.list()
    this.persistedIds = new Set(headers.map(header => String(header.header.id)))
    this.activeIds.clear()
  }

  /** Process one inbound message after all earlier messages in the same QQ conversation. */
  process(message: QQBotInboundMessage): Promise<ConversationReply> {
    const baseId = sessionIdFor(this.config.accountId, message)
    const rotation = this.rotations.get(baseId) ?? Promise.resolve()
    return rotation.catch(() => undefined).then(() => {
      const id = this.activeIdFor(baseId)
      return this.enqueue(id, () => this.processNow(id, message))
    })
  }

  /** Execute one registered Harness slash command without sending it to the model. */
  executeCommand(message: QQBotInboundMessage, line: string): Promise<ConversationReply> {
    const baseId = sessionIdFor(this.config.accountId, message)
    const rotation = this.rotations.get(baseId) ?? Promise.resolve()
    return rotation.catch(() => undefined).then(() => {
      const id = this.activeIdFor(baseId)
      return this.enqueue(id, () => this.executeCommandNow(id, message, line))
    })
  }

  /** Rotate one QQ conversation to a fresh persistent Agent session. */
  startNew(message: QQBotInboundMessage): Promise<ConversationReply> {
    const baseId = sessionIdFor(this.config.accountId, message)
    const previous = this.rotations.get(baseId) ?? Promise.resolve()
    const current = previous.catch(() => undefined).then(() => this.rotateConversation(baseId))
    const tracked = current.then(() => undefined, () => undefined).finally(() => {
      if (this.rotations.get(baseId) === tracked) this.rotations.delete(baseId)
    })
    this.rotations.set(baseId, tracked)
    return current.then(() => ({
      text: '已新建会话。接下来的消息将从空白上下文开始，原会话记录仍然保留。',
      images: [],
    }))
  }

  /** Cancel active work for one QQ conversation. */
  cancel(message: QQBotInboundMessage): boolean {
    const id = this.activeIdFor(sessionIdFor(this.config.accountId, message))
    const agent = this.bindings.get(id)?.agent ?? this.ctx.agents.get(SessionId(id))
    if (agent === undefined || agent.status === 'idle') return false
    agent.cancel({ kind: 'user' })
    return true
  }

  /** Dispose every bridge-owned Agent after queued message work settles. */
  async dispose(): Promise<void> {
    await Promise.allSettled(this.rotations.values())
    await Promise.allSettled(this.queues.values())
    await Promise.allSettled([...this.bindings.values()].map(binding => binding.release()))
    this.bindings.clear()
    this.activeTurns.clear()
  }

  private async processNow(id: string, message: QQBotInboundMessage): Promise<ConversationReply> {
    const binding = await this.getOrCreate(id)
    const agent = binding.agent
    const content = await inboundContent(this.ctx, this.config, message, await this.includeImages(agent))
    await withTimeout(agent.whenIdle(), this.config.responseTimeoutMs, 'DeepSeek Harness conversation availability')
    const start = agent.session.seq
    this.activeTurns.set(id, { target: message.replyTarget, senderId: message.senderId })
    try {
      agent.followup(createUserMessage({ content, source: { kind: 'user' } }))
      await withTimeout(agent.whenIdle(), this.config.responseTimeoutMs, 'DeepSeek Harness response')
      return await this.collectReply(agent, (await readSessionEvents(this.ctx, agent.session.id)).slice(start))
    } finally {
      this.activeTurns.delete(id)
    }
  }

  private async executeCommandNow(
    id: string,
    message: QQBotInboundMessage,
    line: string,
  ): Promise<ConversationReply> {
    const binding = await this.getOrCreate(id)
    const agent = binding.agent
    await withTimeout(agent.whenIdle(), this.config.responseTimeoutMs, 'DeepSeek Harness command availability')
    const start = agent.session.seq
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(new Error(`DeepSeek Harness command timed out after ${this.config.responseTimeoutMs}ms`))
    }, this.config.responseTimeoutMs)
    this.activeTurns.set(id, { target: message.replyTarget, senderId: message.senderId })
    try {
      const execution = await this.commands().execute(agent, line, [], controller.signal)
      if (execution === undefined) {
        const available = new Set([
          '/new',
          '/reset',
          ...this.commands().list(agent).map(command => `/${command.name}`),
        ])
        return {
          text: `未知斜杠命令：${line.split(/\s+/u, 1)[0] ?? line}\n可用命令：${[...available].join('、')}。发送 /bot-help 查看机器人命令。`,
          images: [],
        }
      }
      clearTimeout(timer)
      try {
        await withTimeout(agent.whenIdle(), this.config.responseTimeoutMs, 'DeepSeek Harness command response')
      } catch (error) {
        agent.cancel({ kind: 'user' })
        throw error
      }
      const generated = await this.collectGeneratedReply(agent, (await readSessionEvents(this.ctx, agent.session.id)).slice(start))
      const resultText = execution.result.kind === 'error'
        ? `命令执行失败：${execution.result.text}`
        : execution.result.text?.trim() || `命令 ${line.split(/\s+/u, 1)[0] ?? line} 已执行。`
      return generated === undefined
        ? { text: resultText, images: [] }
        : {
            text: [resultText, generated.text].filter(Boolean).join('\n\n'),
            images: generated.images,
          }
    } finally {
      clearTimeout(timer)
      this.activeTurns.delete(id)
    }
  }

  private async rotateConversation(baseId: string): Promise<void> {
    const currentId = this.activeIdFor(baseId)
    const agent = this.bindings.get(currentId)?.agent ?? this.ctx.agents.get(SessionId(currentId))
    if (agent !== undefined && agent.status !== 'idle') agent.cancel({ kind: 'user' })
    const queued = this.queues.get(currentId)
    if (queued !== undefined) await queued
    if (agent !== undefined) {
      await withTimeout(agent.whenIdle(), this.config.responseTimeoutMs, 'DeepSeek Harness session reset')
    }

    const binding = this.bindings.get(currentId)
    if (binding !== undefined) {
      this.bindings.delete(currentId)
      await binding.release()
    }

    const nextId = this.nextSessionId(baseId)
    this.activeIds.set(baseId, nextId)
    try {
      await this.getOrCreate(nextId)
    } catch (error) {
      this.activeIds.set(baseId, currentId)
      throw error
    }
  }

  private activeIdFor(baseId: string): string {
    const cached = this.activeIds.get(baseId)
    if (cached !== undefined) return cached
    let active = baseId
    let generation = 0
    for (const id of this.persistedIds) {
      const candidate = this.sessionGeneration(baseId, id)
      if (candidate === undefined || candidate <= generation) continue
      generation = candidate
      active = id
    }
    this.activeIds.set(baseId, active)
    return active
  }

  private nextSessionId(baseId: string): string {
    let generation = this.sessionGeneration(baseId, this.activeIdFor(baseId)) ?? 0
    for (const id of this.persistedIds) {
      generation = Math.max(generation, this.sessionGeneration(baseId, id) ?? 0)
    }
    return `${baseId}-new-${generation + 1}`
  }

  private sessionGeneration(baseId: string, id: string): number | undefined {
    if (id === baseId) return 0
    const prefix = `${baseId}-new-`
    if (!id.startsWith(prefix)) return undefined
    const generation = Number(id.slice(prefix.length))
    return Number.isSafeInteger(generation) && generation > 0 ? generation : undefined
  }

  private enqueue<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(id) ?? Promise.resolve()
    const current = previous.catch(() => undefined).then(operation)
    const tracked = current.then(() => undefined, () => undefined).finally(() => {
      if (this.queues.get(id) === tracked) this.queues.delete(id)
    })
    this.queues.set(id, tracked)
    return current
  }

  private commands(): CommandRuntimePort {
    return (this.ctx as Context & { commands: CommandRuntimePort }).commands
  }

  private async includeImages(agent: Agent): Promise<boolean> {
    if (this.config.imageInputMode === 'always') return true
    if (this.config.imageInputMode === 'never') return false
    const { provider, model } = agent.options
    if (provider === undefined || model === undefined) return false
    const info = await this.ctx.llm.resolveModelInfo(provider, model)
    return info.inputModalities?.includes('image') ?? false
  }

  private async getOrCreate(id: string): Promise<ConversationAgentBinding> {
    const sessionId = SessionId(id)
    const existing = this.bindings.get(id)
    if (existing !== undefined && this.ctx.agents.get(sessionId) === existing.agent) return existing
    if (existing !== undefined) {
      this.bindings.delete(id)
      await existing.release()
    }
    const pending = this.creations.get(id)
    if (pending !== undefined) return pending

    const creation = this.createOrResume(id).finally(() => this.creations.delete(id))
    this.creations.set(id, creation)
    const binding = await creation
    this.bindings.set(id, binding)
    return binding
  }

  private async createOrResume(id: string): Promise<ConversationAgentBinding> {
    const sessionId = SessionId(id)
    const live = this.ctx.agents.get(sessionId)
    if (live !== undefined) return this.borrowAgent(live, id)

    const current = this.ctx.agentDefaultModel.currentSelection()
    const agentOptions = { provider: current.provider, model: current.model }
    if (this.persistedIds.has(id)) {
      const inspected = await inspectSession(this.ctx, sessionId)
      const agentPreset = resolveSessionPreset({
        header: inspected.meta,
        events: inspected.events,
      }) ?? this.resolveAgentPreset()
      try {
        return this.ownAgent(await this.ctx.agents.resume({
          resumeSessionId: sessionId,
          agentOptions,
          setup: agentCtx => this.setupAgent(agentCtx, agentPreset, id),
        }))
      } catch (error) {
        const raced = this.ctx.agents.get(sessionId)
        if (raced !== undefined) return this.borrowAgent(raced, id)
        throw error
      }
    }

    const agentPreset = this.resolveAgentPreset()
    const meta = {
      cwd: this.config.cwd,
      ...(agentPreset === undefined ? {} : { agentPreset }),
    }
    let handle: AgentHandle
    try {
      handle = await this.ctx.agents.create({
        sessionId,
        meta,
        agentOptions,
        setup: agentCtx => this.setupAgent(agentCtx, agentPreset, id),
      })
    } catch (error) {
      const raced = this.ctx.agents.get(sessionId)
      if (raced !== undefined) return this.borrowAgent(raced, id)
      throw error
    }
    this.persistedIds.add(id)
    return this.ownAgent(handle)
  }

  private ownAgent(handle: AgentHandle): ConversationAgentBinding {
    return { agent: handle.agent, release: () => handle.dispose() }
  }

  private borrowAgent(agent: Agent, id: string): ConversationAgentBinding {
    const disposeInstructions = this.registerQQInstructions(agent.ctx, id)
    const disposeTool = this.registerFileTool(agent.ctx, id)
    const disposeApproval = this.registerApprovalAnswerer(agent.ctx, id)
    let released = false
    return {
      agent,
      release: async () => {
        if (released) return
        released = true
        disposeApproval()
        disposeTool()
        disposeInstructions()
      },
    }
  }

  private resolveAgentPreset(): string | undefined {
    return this.config.agentPreset ?? this.ctx.agentPresets.defaultId
  }

  private async setupAgent(agentCtx: Context, agentPreset: string | undefined, id: string): Promise<void> {
    await this.ctx.agentPresets.mount(agentCtx, agentPreset)
    this.registerQQInstructions(agentCtx, id)
    this.registerFileTool(agentCtx, id)
    this.registerApprovalAnswerer(agentCtx, id)
  }

  private registerQQInstructions(agentCtx: Context, id: string): () => void {
    return agentCtx.systemPrompt.section({
      name: 'channel:qq',
      order: 190,
      text: () => this.activeTurns.has(id) ? this.config.systemPrompt : '',
    })
  }

  private registerApprovalAnswerer(agentCtx: Context, id: string): () => boolean {
    return agentCtx.on('approval/request', async (request, next) => {
      const turn = this.activeTurns.get(id)
      if (turn === undefined) return await next()
      const outcome = await this.answerApproval(request, turn)
      return outcome ?? await next()
    }, { prepend: true })
  }

  private registerFileTool(agentCtx: Context, id: string): () => void {
    return agentCtx.tools.register(defineTool({
      name: 'qq_send_file',
      description: 'Send one existing regular file from the configured workspace to the user who initiated the current QQ turn. '
        + 'Use this when the QQ user asks to receive or download a local file. The path may be absolute or relative to the workspace; '
        + 'paths outside the workspace and files over the configured size limit are rejected. Never use it for credentials or secrets.',
      parameters: {
        path: {
          type: 'string',
          required: true,
          description: 'Absolute path within the configured workspace, or a path relative to that workspace.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', required: true },
            bytes: { type: 'number', required: true },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: `Sent ${JSON.stringify(value.name)} (${value.bytes} bytes) to the current QQ conversation.`,
        }],
      },
      execute: async (args, exec) => {
        const turn = this.activeTurns.get(id)
        if (turn === undefined) {
          throw new Error('qq_send_file: no active QQ turn; this tool cannot send files from another channel')
        }
        exec.signal.throwIfAborted()
        const file = await resolveOutboundFile(this.config.cwd, args.path, this.config.maxOutboundFileBytes)
        exec.signal.throwIfAborted()
        await this.sendFile(turn.target, file)
        return { name: file.name, bytes: file.bytes }
      },
      presentCall: args => ({
        card: 'generic',
        title: `Send file ${args.path}`,
        kind: 'execute',
        rawInput: args.path,
        locations: [{ path: args.path }],
      }),
    }))
  }

  private async collectGeneratedReply(
    agent: Agent,
    events: readonly SessionEvent[],
  ): Promise<ConversationReply | undefined> {
    const texts: string[] = []
    const images: ConversationReply['images'] = []
    for (const event of events) {
      if (event.type !== 'assistant/message') continue
      for (const block of event.data.message.content) {
        if (block.type === 'text' && block.text.trim()) texts.push(block.text.trim())
        if (block.type === 'image') {
          const stored = await this.ctx.attachments.readImage(block.attachment)
          images.push({
            data: stored.data,
            mediaType: stored.ref.mediaType,
            ...(stored.ref.name === undefined ? {} : { name: stored.ref.name }),
          })
        }
      }
    }
    if (texts.length === 0 && images.length === 0) return undefined
    return { text: texts.join('\n\n'), images }
  }

  private async collectReply(agent: Agent, events: readonly SessionEvent[]): Promise<ConversationReply> {
    const texts: string[] = []
    const images: ConversationReply['images'] = []
    for (const event of events) {
      if (event.type !== 'assistant/message') continue
      for (const block of event.data.message.content) {
        if (block.type === 'text' && block.text.trim()) texts.push(block.text.trim())
        if (block.type === 'image') {
          const stored = await this.ctx.attachments.readImage(block.attachment)
          images.push({
            data: stored.data,
            mediaType: stored.ref.mediaType,
            ...(stored.ref.name === undefined ? {} : { name: stored.ref.name }),
          })
        }
      }
    }

    const finalTurn = [...events].reverse().find(event => event.type === 'turn/end')
    if (texts.length === 0 && finalTurn?.type === 'turn/end' && finalTurn.data.reason.kind === 'error') {
      const code = finalTurn.data.reason.error.code
      return { text: `处理失败（${code}），请稍后重试。`, images }
    }
    if (texts.length === 0 && images.length === 0) {
      return { text: '处理完成，但没有生成可发送的内容。', images }
    }
    return { text: texts.join('\n\n'), images }
  }
}
