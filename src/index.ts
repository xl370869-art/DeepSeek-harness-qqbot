/** QQ Bot channel bundle for DeepSeek Harness. */

import type { Context } from '@deepseek-ai/cordis'
import { QQHarnessBridge } from './bridge.js'
import { Config, type Config as QQBotConfig } from './config.js'

export const name = 'deepseek-harness-qqbot'
export const inject = [
  'agentDefaultModel',
  'agentPresets',
  'agents',
  'approval',
  'attachments',
  'credentials',
  'llm',
  'sessionPersistence',
  'systemPrompt',
]
export { Config }
export type { QQBotConfig as ConfigType }
export { QQHarnessBridge }
export { sessionIdFor, splitReply, SeenMessageIds } from './util.js'

/** Mount the QQ Gateway and tie its teardown to the Cordis plugin lifecycle. */
export async function apply(ctx: Context, config: QQBotConfig): Promise<void> {
  const bridge = new QQHarnessBridge(ctx, config)
  await ctx.effect(async function* () {
    yield async () => bridge.stop()
    await bridge.start()
  }, 'deepseek-harness-qqbot.gateway')
}

export default { name, inject, Config, apply }
