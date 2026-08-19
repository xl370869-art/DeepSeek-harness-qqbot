import * as z from '@deepseek-ai/schemastery';
import z__default from '@deepseek-ai/schemastery';
import { Context } from '@deepseek-ai/cordis';
import { QQBot, QQBotInboundMessage, InteractionEvent, ReplyTarget, InlineKeyboard } from '@tencent-connect/qqbot-nodejs';

/** Access policy for one QQ chat scope. */
type AccessMode = 'open' | 'allowlist' | 'disabled';
/** How inbound QQ images are presented to the selected Harness model. */
type ImageInputMode = 'auto' | 'always' | 'never';
/** QQ Bot channel configuration. */
interface Config {
    appId: string;
    appSecretRef: string;
    accountId: string;
    cwd: string;
    agentPreset?: string;
    markdownSupport: boolean;
    c2cPolicy: AccessMode;
    c2cAllowFrom: string[];
    groupPolicy: AccessMode;
    groupAllowFrom: string[];
    requireMentionInGroup: boolean;
    ignoreOtherMentions: boolean;
    typingIndicator: boolean;
    imageInputMode: ImageInputMode;
    startupTimeoutMs: number;
    responseTimeoutMs: number;
    approvalTimeoutMs: number;
    mediaDownloadTimeoutMs: number;
    sendTimeoutMs: number;
    sendRetries: number;
    maxReplyChars: number;
    maxSeenMessageIds: number;
    maxOutboundFileBytes: number;
    systemPrompt: string;
}
/** Runtime-validated plugin configuration. */
declare const Config: z__default<Config>;

interface QQBotPort {
    readonly appId: string;
    on(event: 'ready' | 'resumed', handler: (data: unknown) => void): this;
    on(event: 'error', handler: (error: Error) => void): this;
    on(event: 'message', handler: (ctx: unknown, message: QQBotInboundMessage) => void | Promise<void>): this;
    on(event: 'interaction', handler: (ctx: unknown, event: InteractionEvent) => void | Promise<void>): this;
    use(...middleware: Parameters<QQBot['use']>): this;
    start(signal?: AbortSignal): Promise<void>;
    stop(): void;
    sendText(target: ReplyTarget, content: string): Promise<unknown>;
    sendTextWithKeyboard(target: ReplyTarget, content: string, keyboard: InlineKeyboard): Promise<unknown>;
    sendTyping(target: ReplyTarget, durationSec?: number): Promise<unknown>;
    sendImage(target: ReplyTarget, source: {
        buffer: Buffer;
    }, options?: {
        content?: string;
    }): Promise<unknown>;
    sendFile(target: ReplyTarget, source: {
        buffer?: Buffer;
        localPath?: string;
    }, options?: {
        content?: string;
        fileName?: string;
    }): Promise<unknown>;
    acknowledgeInteraction(interactionId: string, code?: number, data?: Record<string, unknown>): Promise<void>;
}
type QQBotFactory = (options: ConstructorParameters<typeof QQBot>[0]) => QQBotPort;
/** Live QQ Gateway ↔ DeepSeek Harness bridge. */
declare class QQHarnessBridge {
    private readonly ctx;
    private readonly config;
    private readonly botFactory;
    private readonly log;
    private bot;
    private readonly approvals;
    private readonly conversations;
    private readonly seen;
    private readonly abort;
    private runTask;
    private stopping;
    constructor(ctx: Context, config: Config, botFactory?: QQBotFactory);
    private createBot;
    /** Stay dormant without credentials, or authenticate and wait for QQ Gateway readiness. */
    start(): Promise<void>;
    /** Stop ingress and drain owned conversations. */
    stop(): Promise<void>;
    private handleMessage;
    private sendText;
    private sendApproval;
    private answerApproval;
    private handleInteraction;
    private sendImage;
    private sendLocalFile;
    private requireBot;
}

/** Deterministic, non-identifying DSH session id for one QQ conversation. */
declare function sessionIdFor(accountId: string, message: Pick<QQBotInboundMessage, 'kind' | 'senderId' | 'groupOpenid'>): string;
/** Split a reply without breaking Unicode code points. */
declare function splitReply(text: string, maxChars: number): string[];
/** Bounded insertion-ordered duplicate detector. */
declare class SeenMessageIds {
    private readonly limit;
    private readonly ids;
    constructor(limit: number);
    /** Return true for a duplicate; record a new id otherwise. */
    hasOrAdd(id: string): boolean;
}

declare const name = "deepseek-harness-qqbot";
declare const inject: string[];

interface QQBridgeLifecycle {
    start(): Promise<void>;
    stop(): Promise<void>;
}
/** Mount the QQ Gateway in the background and tie its teardown to the Cordis plugin lifecycle. */
declare function mountBridge(ctx: Context, bridge: QQBridgeLifecycle): void;
/** Create and mount the QQ Gateway without awaiting external authentication. */
declare function apply(ctx: Context, config: Config): void;
declare const _default: {
    name: string;
    inject: string[];
    Config: z.default<Config>;
    apply: typeof apply;
};

export { Config, Config as ConfigType, QQHarnessBridge, SeenMessageIds, apply, _default as default, inject, mountBridge, name, sessionIdFor, splitReply };
