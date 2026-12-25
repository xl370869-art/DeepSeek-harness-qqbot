import type { Context } from '@deepseek-ai/cordis'
import { readSessionEvents } from './session-read.js'
import { randomBytes } from 'node:crypto'
import type { ApprovalOutcome, ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import type { InlineKeyboard, InteractionEvent, ReplyTarget } from '@tencent-connect/qqbot-nodejs'

const BUTTON_PREFIX = 'dsh-approval'
const MAX_REASON_CHARS = 600
const MAX_PREVIEW_CHARS = 1_000

type ApprovalAction = 'allow' | 'reject'

/** QQ conversation and actor that own one active Harness turn. */
export interface QQApprovalTurn {
  readonly target: ReplyTarget
  readonly senderId: string
}

/** Send one approval prompt to QQ without tying it to an inbound message id. */
export type QQApprovalSender = (
  target: ReplyTarget,
  content: string,
  keyboard: InlineKeyboard,
) => Promise<void>

/** Result of consuming an interaction callback addressed to this plugin. */
export type ApprovalInteractionResult =
  | 'ignored'
  | 'allowed'
  | 'rejected'
  | 'unauthorized'
  | 'expired'

interface PendingApproval {
  readonly token: string
  readonly turn: QQApprovalTurn
  readonly signal: AbortSignal | undefined
  readonly resolve: (outcome: ApprovalOutcome) => void
  readonly timeout: ReturnType<typeof setTimeout>
  readonly onAbort: () => void
}

/** Routes active QQ turns through one-shot Harness approval decisions. */
export class QQApprovalManager {
  private readonly pending = new Map<string, PendingApproval>()
  private disposed = false

  constructor(
    private readonly timeoutMs: number,
    private readonly send: QQApprovalSender,
    private readonly context?: Context,
  ) {}

  /**
   * Push one approval prompt and wait for its matching QQ interaction.
   * @param request - Harness approval request for the current tool call.
   * @param turn - QQ conversation and actor that initiated the active turn.
   * @returns The one-shot QQ decision, rejection on timeout, or cancellation when withdrawn.
   * @throws When the proactive QQ message cannot be sent so another answerer may take over.
   */
  async request(request: ApprovalRequest, turn: QQApprovalTurn): Promise<ApprovalOutcome> {
    if (this.disposed) throw new Error('QQ approval manager is stopped')
    if (request.signal?.aborted === true) return 'cancelled'

    const token = this.nextToken()
    const decision = Promise.withResolvers<ApprovalOutcome>()
    const onAbort = (): void => { this.settle(token, 'cancelled') }
    const timeout = setTimeout(() => { this.settle(token, 'rejected') }, this.timeoutMs)
    const pending: PendingApproval = {
      token,
      turn,
      signal: request.signal,
      resolve: decision.resolve,
      timeout,
      onAbort,
    }
    this.pending.set(token, pending)
    request.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      const rendered = await Promise.race([
        approvalText(request, this.timeoutMs, this.context).then(text => ({ text })),
        decision.promise.then(outcome => ({ outcome })),
      ])
      if ('outcome' in rendered) return rendered.outcome
      if (this.pending.get(token) !== pending) return await decision.promise
      const { text } = rendered
      await this.send(
        proactiveTarget(turn.target),
        text,
        approvalKeyboard(token),
      )
    } catch (error) {
      if (this.pending.get(token) !== pending) return await decision.promise
      this.withdraw(pending)
      throw error
    }
    return await decision.promise
  }

  /**
   * Validate and consume one QQ button callback.
   * @param event - QQ interaction event received from the Gateway.
   * @returns Whether this manager ignored, accepted, rejected, or refused the interaction.
   */
  handleInteraction(event: InteractionEvent): ApprovalInteractionResult {
    const parsed = parseButtonData(event.data.resolved.button_data)
    if (parsed === undefined) return 'ignored'
    const pending = this.pending.get(parsed.token)
    if (pending === undefined) return 'expired'
    if (!isAuthorizedInteraction(event, pending.turn)) return 'unauthorized'

    const outcome: ApprovalOutcome = parsed.action === 'allow' ? 'allowed-once' : 'rejected'
    this.settle(parsed.token, outcome)
    return parsed.action === 'allow' ? 'allowed' : 'rejected'
  }

  /** Cancel every unresolved approval before bridge teardown waits for active turns. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const token of [...this.pending.keys()]) this.settle(token, 'cancelled')
  }

  private nextToken(): string {
    for (;;) {
      const token = randomBytes(12).toString('base64url')
      if (!this.pending.has(token)) return token
    }
  }

  private settle(token: string, outcome: ApprovalOutcome): boolean {
    const pending = this.pending.get(token)
    if (pending === undefined) return false
    this.withdraw(pending)
    pending.resolve(outcome)
    return true
  }

  private withdraw(pending: PendingApproval): void {
    if (!this.pending.delete(pending.token)) return
    clearTimeout(pending.timeout)
    pending.signal?.removeEventListener('abort', pending.onAbort)
  }
}

function proactiveTarget(target: ReplyTarget): ReplyTarget {
  return { scope: target.scope, targetId: target.targetId }
}

function approvalKeyboard(token: string): InlineKeyboard {
  return {
    content: {
      rows: [{
        buttons: [
          approvalButton('allow', '✅ 允许一次', '已允许', token, 1),
          approvalButton('reject', '❌ 拒绝', '已拒绝', token, 0),
        ],
      }],
    },
  }
}

function approvalButton(
  action: ApprovalAction,
  label: string,
  visitedLabel: string,
  token: string,
  style: number,
): InlineKeyboard['content']['rows'][number]['buttons'][number] {
  return {
    id: action,
    render_data: { label, visited_label: visitedLabel, style },
    action: {
      type: 1,
      permission: { type: 2 },
      data: `${BUTTON_PREFIX}:${token}:${action}`,
      click_limit: 1,
    },
    group_id: 'approval',
  }
}

async function approvalText(request: ApprovalRequest, timeoutMs: number, context?: Context): Promise<string> {
  const lines = [
    '🔐 操作需要批准',
    '',
    `工具：${request.toolName}`,
  ]
  if (request.reason?.trim()) lines.push(`原因：${truncate(request.reason.trim(), MAX_REASON_CHARS)}`)
  const preview = await callPreview(request, context)
  if (preview !== undefined) lines.push(`${preview.label}：`, preview.value)
  lines.push('', `请在 ${Math.ceil(timeoutMs / 1_000)} 秒内选择。允许仅对本次操作有效。`)
  return lines.join('\n')
}

async function callPreview(request: ApprovalRequest, context?: Context): Promise<{ label: string; value: string } | undefined> {
  if (request.callId === undefined) return undefined
  const event = [...await readSessionEvents(context ?? request.agent.ctx, request.agent.session.id)].reverse().find(candidate =>
    candidate.type === 'tool/call' && candidate.data.callId === request.callId,
  )
  if (event?.type !== 'tool/call') return undefined

  let args: unknown
  try {
    args = JSON.parse(event.data.arguments)
  } catch {
    return undefined
  }
  if (!isRecord(args)) return undefined
  const candidates: Array<{ key: string; label: string }> = [
    { key: 'command', label: '命令' },
    { key: 'path', label: '路径' },
    { key: 'url', label: 'URL' },
    { key: 'query', label: '查询' },
  ]
  for (const candidate of candidates) {
    const value = args[candidate.key]
    if (typeof value === 'string' && value.trim()) {
      return { label: candidate.label, value: truncate(value.trim(), MAX_PREVIEW_CHARS) }
    }
  }
  return undefined
}

function parseButtonData(data: string | undefined): { token: string; action: ApprovalAction } | undefined {
  if (data === undefined) return undefined
  const [prefix, token, action, extra] = data.split(':')
  if (prefix !== BUTTON_PREFIX || token === undefined || token.length === 0 || extra !== undefined) return undefined
  if (action !== 'allow' && action !== 'reject') return undefined
  return { token, action }
}

function isAuthorizedInteraction(event: InteractionEvent, turn: QQApprovalTurn): boolean {
  const actor = event.group_member_openid ?? event.user_openid ?? event.data.resolved.user_id
  if (actor !== turn.senderId) return false
  if (turn.target.scope === 'group') return event.group_openid === turn.target.targetId
  return event.group_openid === undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  return `${value.slice(0, maxChars - 1)}…`
}
