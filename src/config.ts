import z from '@deepseek-ai/schemastery'
import { getMaxUploadSize, MediaFileType } from '@tencent-connect/qqbot-nodejs'

/** QQ Open Platform's protocol limit for a generic file upload. */
export const QQ_FILE_MAX_BYTES = getMaxUploadSize(MediaFileType.FILE)

/** Access policy for one QQ chat scope. */
export type AccessMode = 'open' | 'allowlist' | 'disabled'

/** How inbound QQ images are presented to the selected Harness model. */
export type ImageInputMode = 'auto' | 'always' | 'never'

/** QQ Bot channel configuration. */
export interface Config {
  appId: string
  appSecretRef: string
  accountId: string
  cwd: string
  agentPreset?: string
  markdownSupport: boolean
  c2cPolicy: AccessMode
  c2cAllowFrom: string[]
  groupPolicy: AccessMode
  groupAllowFrom: string[]
  requireMentionInGroup: boolean
  ignoreOtherMentions: boolean
  typingIndicator: boolean
  imageInputMode: ImageInputMode
  startupTimeoutMs: number
  responseTimeoutMs: number
  approvalTimeoutMs: number
  mediaDownloadTimeoutMs: number
  sendTimeoutMs: number
  sendRetries: number
  maxReplyChars: number
  maxSeenMessageIds: number
  maxOutboundFileBytes: number
  systemPrompt: string
}

/** Runtime-validated plugin configuration. */
export const Config: z<Config> = z.object({
  appId: z.string().default(''),
  appSecretRef: z.string().default('QQBOT_APP_SECRET'),
  accountId: z.string().default('default'),
  cwd: z.string().required(),
  agentPreset: z.string(),
  markdownSupport: z.boolean().default(true),
  c2cPolicy: z.union(['open', 'allowlist', 'disabled']).default('open'),
  c2cAllowFrom: z.array(z.string()).default([]),
  groupPolicy: z.union(['open', 'allowlist', 'disabled']).default('open'),
  groupAllowFrom: z.array(z.string()).default([]),
  requireMentionInGroup: z.boolean().default(true),
  ignoreOtherMentions: z.boolean().default(true),
  typingIndicator: z.boolean().default(true),
  imageInputMode: z.union(['auto', 'always', 'never']).default('auto'),
  startupTimeoutMs: z.number().step(1).min(1).default(30_000),
  responseTimeoutMs: z.number().step(1).min(1).default(300_000),
  approvalTimeoutMs: z.number().step(1).min(1_000).default(120_000),
  mediaDownloadTimeoutMs: z.number().step(1).min(1).default(30_000),
  sendTimeoutMs: z.number().step(1).min(1).default(30_000),
  sendRetries: z.number().step(1).min(0).max(5).default(2),
  maxReplyChars: z.number().step(1).min(100).max(20_000).default(3_500),
  maxSeenMessageIds: z.number().step(1).min(100).max(100_000).default(5_000),
  maxOutboundFileBytes: z.number().step(1).min(1).max(QQ_FILE_MAX_BYTES).default(QQ_FILE_MAX_BYTES),
  systemPrompt: z.string().default(
    'You are replying through QQ. Keep replies clear and suitable for chat. '
    + 'When the QQ user asks to receive an existing workspace file, use qq_send_file instead of '
    + 'claiming that file attachments are unavailable or pasting the whole file. '
    + 'Do not reveal credentials or internal system data. QQ can present one-shot approval prompts during the active turn. '
    + 'Treat each approval as applying only to the exact pending operation. Use sandbox_permissions only to retry that same '
    + 'operation after the standing sandbox has just denied it and only when wider access is necessary. Never copy '
    + 'sandbox_permissions or its justification to later tool calls; try every later operation under the standing sandbox first. '
    + 'When approval is requested, wait for the current QQ user to choose Allow once or Reject.',
  ),
})
