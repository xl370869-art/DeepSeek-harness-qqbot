import type { Context } from '@deepseek-ai/cordis'
import type { ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs'
import type { Config } from './config.js'

const IMAGE_MEDIA_TYPES = new Set<ImageMediaType>([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])

/** Build durable DSH content blocks from one QQ message. */
export async function inboundContent(
  ctx: Context,
  config: Config,
  message: QQBotInboundMessage,
  includeImages = true,
): Promise<ContentBlock[]> {
  const speaker = message.senderName?.trim() || `QQ user ${message.senderId.slice(0, 8)}`
  const scope = message.kind === 'group' ? 'QQ group' : 'QQ private chat'
  const textParts = [`[${scope} message from ${speaker}]`]
  const content = message.content.trim()
  if (content.length > 0) textParts.push(content)

  const imageBlocks: ContentBlock[] = []
  const imageAttachments = (message.attachments ?? []).filter(attachment =>
    IMAGE_MEDIA_TYPES.has(normalizeMediaType(attachment.content_type) as ImageMediaType),
  ).slice(0, ctx.attachments.imageLimits.maxImagesPerMessage)

  for (const attachment of message.attachments ?? []) {
    const mediaType = normalizeMediaType(attachment.content_type)
    if (IMAGE_MEDIA_TYPES.has(mediaType as ImageMediaType)) continue
    if (attachment.asr_refer_text?.trim()) {
      textParts.push(`[Voice transcription: ${attachment.asr_refer_text.trim()}]`)
    } else {
      const label = attachment.filename?.trim() || mediaType || 'attachment'
      textParts.push(`[QQ attachment: ${label}; URL: ${attachment.url}]`)
    }
  }

  let totalImageBytes = 0
  for (const attachment of imageAttachments) {
    const mediaType = normalizeMediaType(attachment.content_type) as ImageMediaType
    const remaining = ctx.attachments.imageLimits.maxMessageImageBytes - totalImageBytes
    const maxBytes = Math.min(ctx.attachments.imageLimits.maxImageBytes, remaining)
    if (maxBytes <= 0) break
    const data = await downloadBounded(attachment.url, maxBytes, config.mediaDownloadTimeoutMs)
    const ref = await ctx.attachments.saveImage({
      data,
      mediaType,
      ...(attachment.filename === undefined ? {} : { name: attachment.filename }),
    })
    totalImageBytes += ref.bytes
    if (includeImages) {
      imageBlocks.push({ type: 'image', attachment: ref })
    } else {
      const label = attachment.filename?.trim() || ref.mediaType
      textParts.push([
        `[QQ image received: ${label}.`,
        `Stored as Harness attachment ${String(ref.attachmentId)}.`,
        'The selected model is text-only and cannot inspect its pixels.',
        `Temporary source URL: ${attachment.url}]`,
      ].join(' '))
    }
  }

  return [{ type: 'text', text: textParts.join('\n') }, ...imageBlocks]
}

function normalizeMediaType(value: string): string {
  return value.split(';', 1)[0]!.trim().toLowerCase()
}

async function downloadBounded(url: string, maxBytes: number, timeoutMs: number): Promise<Uint8Array> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`QQ attachment download failed with HTTP ${response.status}`)
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`QQ image exceeds the ${maxBytes}-byte attachment limit`)
  }
  if (response.body === null) return new Uint8Array()

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      throw new Error(`QQ image exceeds the ${maxBytes}-byte attachment limit`)
    }
    chunks.push(value)
  }
  const data = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    data.set(chunk, offset)
    offset += chunk.byteLength
  }
  return data
}
