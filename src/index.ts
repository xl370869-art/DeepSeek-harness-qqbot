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
  'commands',
  'credentials',
  'llm',
  'sessionPersistence',
  'sessionQuery',
  'systemPrompt',
]
export { Config }
export type { QQBotConfig as ConfigType }
export { QQHarnessBridge }
export { sessionIdFor, splitReply, SeenMessageIds } from './util.js'

interface QQBridgeLifecycle {
  start(): Promise<void>
  stop(): Promise<void>
}

/** Mount the QQ Gateway in the background and tie its teardown to the Cordis plugin lifecycle. */
export function mountBridge(ctx: Context, bridge: QQBridgeLifecycle): void {
  const log = ctx.logger('deepseek-harness-qqbot')
  ctx.effect(() => {
    const startup = Promise.resolve().then(() => bridge.start()).catch(async (error: unknown) => {
      await Promise.allSettled([bridge.stop()])
      log.warn('QQ channel remains offline: %s. Harness startup is unaffected.', String(error))
    })
    return async () => {
      await startup
      await bridge.stop()
    }
  }, 'deepseek-harness-qqbot.gateway')
}

/** Create and mount the QQ Gateway without awaiting external authentication. */
export function apply(ctx: Context, config: QQBotConfig): void {
  const bridge = new QQHarnessBridge(ctx, config)
  mountBridge(ctx, bridge)
}

export default { name, inject, Config, apply }
