import { createHash } from 'node:crypto'
import type { QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs'

/** Deterministic, non-identifying DSH session id for one QQ conversation. */
export function sessionIdFor(accountId: string, message: Pick<QQBotInboundMessage, 'kind' | 'senderId' | 'groupOpenid'>): string {
  const scope = message.kind === 'group' ? 'group' : 'c2c'
  const peer = scope === 'group' ? message.groupOpenid : message.senderId
  if (peer === undefined || peer.length === 0) throw new Error(`QQ ${scope} message has no peer identifier`)
  const digest = createHash('sha256').update(`${accountId}\0${scope}\0${peer}`).digest('hex').slice(0, 32)
  return `qqbot-v1-${scope}-${digest}`
}

/** Split a reply without breaking Unicode code points. */
export function splitReply(text: string, maxChars: number): string[] {
  const chars = Array.from(text.trim())
  if (chars.length === 0) return []
  const chunks: string[] = []
  for (let offset = 0; offset < chars.length; offset += maxChars) {
    chunks.push(chars.slice(offset, offset + maxChars).join(''))
  }
  return chunks
}

/** Promise timeout with a stable, caller-facing label. */
export async function withTimeout<T>(task: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      task,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Bounded insertion-ordered duplicate detector. */
export class SeenMessageIds {
  private readonly ids = new Set<string>()

  constructor(private readonly limit: number) {}

  /** Return true for a duplicate; record a new id otherwise. */
  hasOrAdd(id: string): boolean {
    if (this.ids.has(id)) return true
    this.ids.add(id)
    while (this.ids.size > this.limit) {
      const oldest = this.ids.values().next().value as string | undefined
      if (oldest === undefined) break
      this.ids.delete(oldest)
    }
    return false
  }
}
