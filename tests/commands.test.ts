import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandExecution } from '@deepseek-ai/dsh-commands'
import { ConversationManager } from '../src/conversations.js'
import type { Config } from '../src/config.js'
import { sessionIdFor } from '../src/util.js'

const config = {
  accountId: 'default',
  cwd: '/tmp/qqbot-command-test',
  responseTimeoutMs: 1_000,
  approvalTimeoutMs: 1_000,
  mediaDownloadTimeoutMs: 1_000,
  imageInputMode: 'never',
  systemPrompt: 'QQ test instructions',
} as Config

function message(content: string, messageId = content): never {
  return {
    messageId,
    kind: 'c2c',
    senderId: 'command-user',
    senderName: 'Command User',
    content,
    attachments: [],
    replyTarget: { scope: 'c2c', openid: 'command-user', msgId: messageId },
  } as never
}

function commandExecution(text: string): CommandExecution {
  return { commandId: 'cmd-test' as never, result: { kind: 'success', text } }
}

function harness(options: {
  persistedIds?: string[]
  execute?: (agent: Agent, line: string, attachments: readonly never[], signal: AbortSignal) => Promise<CommandExecution | undefined>
} = {}) {
  const live = new Map<string, Agent>()
  const agents = new Map<string, ReturnType<typeof fakeAgent>>()
  const disposed: string[] = []
  const created: string[] = []
  const resumed: string[] = []

  const setupContext = {
    systemPrompt: { section: vi.fn(() => vi.fn()) },
    tools: { register: vi.fn(() => vi.fn()) },
    on: vi.fn(() => vi.fn()),
  }
  const createBinding = async (
    id: string,
    setup: ((ctx: never) => Promise<void>) | undefined,
    collection: string[],
  ) => {
    const agent = fakeAgent(id)
    agents.set(id, agent)
    live.set(id, agent as never)
    collection.push(id)
    await setup?.(setupContext as never)
    return {
      agent: agent as never,
      dispose: vi.fn(async () => {
        disposed.push(id)
        live.delete(id)
      }),
    }
  }
  const ctx = {
    sessionQuery: { observeSession: vi.fn(async (id: string) => ({
      header: { id, agentPreset: 'standard' },
      events: [...(agents.get(id)?.session.events ?? [])],
      [Symbol.dispose]: vi.fn(),
    })) },
    sessionPersistence: {
      list: vi.fn(async () => (options.persistedIds ?? []).map((id, index) => ({ header: { id, createdAt: index + 1 } }))),
      inspect: vi.fn(async (id: string) => ({
        meta: { version: 0, id: String(id), createdAt: 1, cwd: config.cwd, agentPreset: 'standard' },
        events: [],
      })),
    },
    agentDefaultModel: { currentSelection: vi.fn(() => ({ provider: 'deepseek', model: 'deepseek-chat' })) },
    agentPresets: { defaultId: 'standard', mount: vi.fn(async () => ({ id: 'standard' })) },
    llm: { resolveModelInfo: vi.fn(async () => ({ inputModalities: ['text'] })) },
    agents: {
      get: vi.fn((id: string) => live.get(String(id))),
      create: vi.fn(async (request: { sessionId: string; setup?: (ctx: never) => Promise<void> }) =>
        createBinding(String(request.sessionId), request.setup, created)),
      resume: vi.fn(async (request: { resumeSessionId: string; setup?: (ctx: never) => Promise<void> }) =>
        createBinding(String(request.resumeSessionId), request.setup, resumed)),
    },
    commands: {
      list: vi.fn(() => [{ name: 'compact' }, { name: 'goal' }, { name: 'plan' }]),
      execute: vi.fn(options.execute ?? (async () => commandExecution('command result'))),
    },
    attachments: {
      imageLimits: { maxImagesPerMessage: 4, maxMessageImageBytes: 10_000, maxImageBytes: 10_000 },
      readImage: vi.fn(),
    },
  }
  const manager = new ConversationManager(ctx as never, config, vi.fn(async () => undefined), async () => undefined)
  return { agents, created, ctx, disposed, manager, resumed }
}

function fakeAgent(id: string) {
  const events: unknown[] = []
  const agent = {
    status: 'idle' as const,
    options: { provider: 'deepseek', model: 'deepseek-chat' },
    session: { events, id, get seq() { return events.length } },
    cancel: vi.fn(),
    followup: vi.fn(() => {
      events.push({
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: `model reply from ${id}` }] } },
      })
      events.push({ type: 'turn/end', data: { reason: { kind: 'stop' } } })
    }),
    whenIdle: vi.fn(async () => undefined),
  }
  return agent
}

describe('QQ Harness slash commands', () => {
  it('executes registered commands with their exact input and never prompts the model', async () => {
    const execute = vi.fn(async (_agent: Agent, line: string, attachments: readonly never[], signal: AbortSignal) => {
      expect(signal.aborted).toBe(false)
      return commandExecution(`handled ${line}`)
    })
    const { agents, ctx, manager } = harness({ execute })
    await manager.initialize()

    await expect(manager.executeCommand(message('/goal status'), '/goal status')).resolves.toEqual({
      text: 'handled /goal status',
      images: [],
    })

    expect(execute).toHaveBeenCalledWith(expect.anything(), '/goal status', [], expect.any(AbortSignal))
    expect([...agents.values()][0]?.followup).not.toHaveBeenCalled()
    expect(ctx.commands.list).not.toHaveBeenCalled()
    await manager.dispose()
  })

  it('keeps unknown slash commands out of model history and lists effective commands', async () => {
    const { agents, ctx, manager } = harness({ execute: async () => undefined })
    await manager.initialize()

    const reply = await manager.executeCommand(message('/missing value'), '/missing value')

    expect(reply.text).toContain('未知斜杠命令：/missing')
    expect(reply.text).toContain('/new、/reset、/compact、/goal、/plan')
    expect([...agents.values()][0]?.followup).not.toHaveBeenCalled()
    expect(ctx.commands.list).toHaveBeenCalledOnce()
    await manager.dispose()
  })

  it('rotates /new to a durable blank session and resumes the latest generation after restart', async () => {
    const first = harness()
    await first.manager.initialize()
    const inbound = message('remember this', 'before-new')
    const baseId = sessionIdFor(config.accountId, inbound)
    await first.manager.process(inbound)

    await expect(first.manager.startNew(message('/new', 'new-command'))).resolves.toEqual({
      text: '已新建会话。接下来的消息将从空白上下文开始，原会话记录仍然保留。',
      images: [],
    })
    await first.manager.process(message('fresh context', 'after-new'))

    expect(first.created).toEqual([baseId, `${baseId}-new-1`])
    expect(first.disposed).toContain(baseId)
    expect(first.agents.get(baseId)?.followup).toHaveBeenCalledOnce()
    expect(first.agents.get(`${baseId}-new-1`)?.followup).toHaveBeenCalledOnce()
    await first.manager.dispose()

    const restarted = harness({ persistedIds: [baseId, `${baseId}-new-1`, `${baseId}-new-2`] })
    await restarted.manager.initialize()
    await restarted.manager.process(message('after restart', 'restart-message'))

    expect(restarted.resumed).toEqual([`${baseId}-new-2`])
    expect(restarted.created).toEqual([])
    await restarted.manager.dispose()
  })
})
