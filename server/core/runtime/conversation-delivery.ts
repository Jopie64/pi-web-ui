/**
 * 通用对话投递编排层（ConversationDeliveryRouter）
 *
 * 单一事实源：把引擎运行态（pi / universal 的 PluginRunEvent 流）统一编排成
 * 标准投递信封（progress / interaction / result），按会话身份（sessionFile / conversationId /
 * runId）锚定到插件在 `chat({ delivery })` 时声明的渠道目标，再下接插件自己的 DeliveryQueue
 * （退避 / 幂等 / 死信）。插件只负责平台侧发送，不再各自维护 pendingRuns / sessionRoutes /
 * earlyRunEvents 状态机。
 */
import type {
	ConversationDeliveryPayload,
	ConversationDeliveryProgressPolicy,
	ConversationDeliverySpec,
	PluginRunEvent,
} from "./contracts/plugin.js";

export interface ConversationDeliveryBindingInput {
	pluginId: string;
	conversationId: string;
	sessionFile?: string;
	clientId?: string;
	runId: string;
	spec: ConversationDeliverySpec;
}

export interface ConversationDeliveryRequest {
	channel: string;
	target: unknown;
	payload: ConversationDeliveryPayload;
	/** 幂等键：同一 key 重复 send 只会真正发一次。 */
	key: string;
}

export interface ConversationDeliveryPort {
	bindRun(input: ConversationDeliveryBindingInput): void;
}

export interface ConversationDeliverySink {
	send(pluginId: string, req: ConversationDeliveryRequest): Promise<unknown> | unknown;
	hasChannel?(pluginId: string, channel: string): boolean;
}

export interface ConversationDeliveryRouterOptions {
	sink: ConversationDeliverySink;
	now?: () => number;
	log?: (message: string, err?: unknown) => void;
	/** 未激活的 pending 绑定保留时长（默认 10 分钟）。 */
	pendingTtlMs?: number;
	maxSessionBindings?: number;
}

type DeliverySource = "plugin" | "external";

interface RunBinding {
	id: string;
	pluginId: string;
	channel: string;
	target: unknown;
	spec: ConversationDeliverySpec;
	source: DeliverySource;
	conversationId: string;
	sessionFile?: string;
	clientId?: string;
	hostRunId: string;
	engineRunId?: string;
	state: "pending" | "active" | "done";
	keys: Set<string>;
	accumulatedText: string;
	streamText: string;
	lastProgressAt: number;
	lastStreamingAt: number;
	lastStreamingText: string;
	pendingTools: string[];
	toolTimer?: ReturnType<typeof setTimeout>;
	heartbeatTimer?: ReturnType<typeof setTimeout>;
	deltaTimer?: ReturnType<typeof setTimeout>;
	heartbeatSent: boolean;
	resultSent: boolean;
	interactionKeys: Set<string>;
	progressSeq: number;
	createdAt: number;
	startedAt?: number;
}

interface SessionBinding {
	key: string;
	pluginId: string;
	channel: string;
	target: unknown;
	spec: ConversationDeliverySpec;
	keys: Set<string>;
	createdAt: number;
}

const MODES = new Set(["silent", "milestones", "streaming"]);
const DEFAULT_HEARTBEAT_MS = 90_000;
const DEFAULT_MIN_INTERVAL_MS = 5_000;
const DEFAULT_STREAM_INTERVAL_MS = 1_000;
const MAX_TIMER_MS = 24 * 60 * 60 * 1000;
let bindingSeq = 0;

function cloneValue<T>(value: T): T | undefined {
	try {
		return structuredClone(value);
	} catch {
		try {
			const json = JSON.stringify(value);
			return json === undefined ? undefined : (JSON.parse(json) as T);
		} catch {
			return undefined;
		}
	}
}

function finiteMs(value: unknown, max: number): number | undefined {
	const n = Number(value);
	if (!Number.isFinite(n) || n < 0) return undefined;
	return Math.min(Math.floor(n), max);
}

/** 校验并收窄插件传入的投递配置；渠道 / 目标缺失时返回 undefined（不启用通用投递）。 */
export function normalizeConversationDeliverySpec(input: unknown): ConversationDeliverySpec | undefined {
	if (!input || typeof input !== "object") return undefined;
	const raw = input as Record<string, unknown>;
	const channel = typeof raw.channel === "string" ? raw.channel.trim().slice(0, 64) : "";
	if (!channel) return undefined;
	if (!("target" in raw) || raw.target === undefined) return undefined;
	const target = cloneValue(raw.target);
	if (target === undefined) return undefined;
	let progress: ConversationDeliveryProgressPolicy | undefined;
	if (raw.progress && typeof raw.progress === "object") {
		const p = raw.progress as Record<string, unknown>;
		const mode = typeof p.mode === "string" && MODES.has(p.mode) ? p.mode : undefined;
		if (mode) {
			progress = { mode: mode as ConversationDeliveryProgressPolicy["mode"] };
			const heartbeatMs = finiteMs(p.heartbeatMs, MAX_TIMER_MS);
			if (heartbeatMs !== undefined) progress.heartbeatMs = heartbeatMs;
			const minIntervalMs = finiteMs(p.minIntervalMs, MAX_TIMER_MS);
			if (minIntervalMs !== undefined) progress.minIntervalMs = minIntervalMs;
		}
	}
	return {
		channel,
		target,
		...(typeof raw.followSession === "boolean" ? { followSession: raw.followSession } : {}),
		...(progress ? { progress } : {}),
	};
}

export function stripInternalMarkers(text: unknown): string {
	return String(text ?? "")
		.replace(/\[\[[A-Za-z][A-Za-z0-9_-]*:[^\]]*\]\]/g, "")
		.replace(/\r\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			if (typeof block === "string") return block;
			if (!block || typeof block !== "object") return "";
			const b = block as { type?: unknown; text?: unknown };
			return b.type === "text" ? String(b.text ?? "") : "";
		})
		.filter(Boolean)
		.join("\n")
		.trim();
}

function messageText(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const m = message as { role?: unknown; author?: unknown; content?: unknown; stopReason?: unknown };
	if (m.role !== "assistant" && m.author !== "assistant") return "";
	if (m.stopReason === "toolUse") return "";
	if (Array.isArray(m.content)) {
		const hasToolCall = m.content.some((block) => {
			if (!block || typeof block !== "object") return false;
			const t = (block as { type?: unknown }).type;
			return t === "toolCall" || t === "tool_use" || t === "function_call";
		});
		if (hasToolCall) return "";
	}
	return contentText(m.content);
}

export function formatQuestionText(argsText: unknown, conversationId?: string): string {
	let parsed: unknown = argsText;
	if (typeof argsText === "string") {
		try {
			parsed = JSON.parse(argsText);
		} catch {
			parsed = undefined;
		}
	}
	const lines: string[] = [];
	const questions = parsed && typeof parsed === "object" ? (parsed as { questions?: unknown }).questions : undefined;
	if (Array.isArray(questions)) {
		for (let i = 0; i < questions.length; i++) {
			const q = questions[i] as { header?: unknown; question?: unknown; options?: unknown } | undefined;
			if (!q || typeof q !== "object") continue;
			const prefix = questions.length > 1 ? `${i + 1}. ` : "";
			const header = typeof q.header === "string" && q.header.trim() ? `【${q.header.trim()}】` : "";
			lines.push(`${prefix}${header}${String(q.question ?? "")}`);
			if (Array.isArray(q.options) && q.options.length > 0) {
				const options = q.options
					.map((o) => {
						if (typeof o === "string") return o;
						if (!o || typeof o !== "object") return "";
						const opt = o as { label?: unknown; recommended?: unknown };
						return `${String(opt.label ?? "")}${opt.recommended ? " (推荐)" : ""}`;
					})
					.filter(Boolean);
				if (options.length > 0) lines.push(`   👉 选项：${options.join(" / ")}`);
			}
		}
	}
	const body = lines.length > 0 ? lines.join("\n") : "AI 正在等待您的确认回复";
	return [
		"🔔 【AI 提问待确认】",
		conversationId ? `💬 对话：${conversationId}` : "",
		`❓ 内容：\n${body}`,
		"💡 请前往网页端查看并确认",
	]
		.filter(Boolean)
		.join("\n");
}

export function formatApprovalText(toolName: unknown, reason: unknown): string {
	const name = String(toolName ?? "").trim() || "未知工具";
	const why = String(reason ?? "").trim();
	return [`🔐 【工具审批等待】${name}`, why ? `❓ 原因：${why}` : "", "💡 请前往网页端查看并确认"]
		.filter(Boolean)
		.join("\n");
}

export class ConversationDeliveryRouter {
	private readonly sink: ConversationDeliverySink;
	private readonly now: () => number;
	private readonly log: (message: string, err?: unknown) => void;
	private readonly pendingTtlMs: number;
	private readonly maxSessionBindings: number;
	private readonly bindings = new Map<string, RunBinding>();
	private readonly pendingByKey = new Map<string, Set<string>>();
	private readonly activeByKey = new Map<string, Set<string>>();
	private readonly byHostRunId = new Map<string, string>();
	private readonly byEngineRunId = new Map<string, string>();
	private readonly sessionBindings = new Map<string, SessionBinding>();
	private lastPruneAt = 0;

	constructor(options: ConversationDeliveryRouterOptions) {
		this.sink = options.sink;
		this.now = options.now ?? Date.now;
		this.log = options.log ?? ((message, err) => console.error(message, err ?? ""));
		this.pendingTtlMs = options.pendingTtlMs ?? 10 * 60 * 1000;
		this.maxSessionBindings = options.maxSessionBindings ?? 500;
	}

	/** 起轮前绑定：`chatFromPlugin` 在 prompt 之前调用，保证早到事件也能命中。 */
	bindRun(input: ConversationDeliveryBindingInput): void {
		const spec = normalizeConversationDeliverySpec(input.spec);
		if (!spec) return;
		const now = this.now();
		this.prune(now);
		const pluginId = String(input.pluginId ?? "").trim();
		if (!pluginId) return;
		const conversationId = String(input.conversationId ?? "").trim();
		const sessionFile = String(input.sessionFile ?? "").trim() || undefined;
		const hostRunId = String(input.runId ?? "").trim() || `pr-${now}-${++bindingSeq}`;
		const keys = identityKeys({ conversationId, sessionFile, sessionId: sessionFile });
		const id = `run:${pluginId}:${hostRunId}:${++bindingSeq}`;
		const binding: RunBinding = {
			id,
			pluginId,
			channel: spec.channel,
			target: spec.target,
			spec,
			source: "plugin",
			conversationId,
			...(sessionFile ? { sessionFile } : {}),
			...(input.clientId ? { clientId: input.clientId } : {}),
			hostRunId,
			state: "pending",
			keys,
			accumulatedText: "",
			streamText: "",
			lastProgressAt: now,
			lastStreamingAt: 0,
			lastStreamingText: "",
			pendingTools: [],
			heartbeatSent: false,
			resultSent: false,
			interactionKeys: new Set(),
			progressSeq: 0,
			createdAt: now,
		};
		this.bindings.set(id, binding);
		this.byHostRunId.set(hostRunId, id);
		this.indexKeys(this.pendingByKey, binding);
		if (spec.followSession) this.bindSession(pluginId, spec, conversationId, sessionFile, now);
	}

	/** 会话级持久订阅：Web 端在同一会话里发消息时也同步回渠道（按 sessionFile 锚定）。 */
	private bindSession(
		pluginId: string,
		spec: ConversationDeliverySpec,
		conversationId: string,
		sessionFile: string | undefined,
		now: number,
	): void {
		const anchor = sessionFile || conversationId;
		if (!anchor) return;
		const key = `${pluginId}\u0000${spec.channel}\u0000${anchor}`;
		const keys = identityKeys({ conversationId, sessionFile, sessionId: sessionFile });
		this.sessionBindings.set(key, {
			key,
			pluginId,
			channel: spec.channel,
			target: spec.target,
			spec,
			keys,
			createdAt: now,
		});
		while (this.sessionBindings.size > this.maxSessionBindings) {
			const oldest = this.sessionBindings.keys().next().value;
			if (oldest === undefined) break;
			this.sessionBindings.delete(oldest);
		}
	}

	handleRunEvent(ev: PluginRunEvent): void {
		if (!ev || typeof ev !== "object") return;
		const now = this.now();
		this.prune(now);
		if (ev.type === "run_start") {
			const binding = this.resolvePending(ev) ?? this.createExternalBinding(ev, now);
			if (!binding) return;
			this.activate(binding, ev, now);
			return;
		}
		let binding = this.resolveActive(ev);
		if (!binding && ev.type === "run_end") {
			binding = this.resolvePending(ev) ?? this.createExternalBinding(ev, now);
			if (binding) this.activate(binding, ev, now);
		}
		if (!binding) return;
		switch (ev.type) {
			case "message_delta": {
				if (typeof ev.delta === "string" && ev.delta) this.handleDelta(binding, ev.delta, now);
				break;
			}
			case "message": {
				const text = messageText(ev.message);
				binding.accumulatedText = text;
				break;
			}
			case "turn_start": {
				binding.streamText = "";
				binding.lastStreamingText = "";
				break;
			}
			case "tool_start": {
				if (ev.toolName === "ask_user_question") {
					const keyId = ev.toolCallId || `ask:${ev.toolName}:${binding.progressSeq}`;
					this.emitInteraction(
						binding,
						keyId,
						formatQuestionText(ev.argsText, binding.conversationId),
						ev.toolName,
						now,
					);
				} else if (ev.toolName) {
					this.queueToolProgress(binding, ev.toolName, now);
				}
				break;
			}
			case "approval_request": {
				const keyId = ev.toolCallId || `approval:${ev.toolName || "tool"}`;
				this.emitInteraction(binding, keyId, formatApprovalText(ev.toolName, ev.reason), ev.toolName, now);
				break;
			}
			case "run_end": {
				this.finalize(binding, ev, now);
				break;
			}
		}
	}

	dispose(): void {
		for (const binding of this.bindings.values()) this.clearTimers(binding);
		this.bindings.clear();
		this.pendingByKey.clear();
		this.activeByKey.clear();
		this.byHostRunId.clear();
		this.byEngineRunId.clear();
		this.sessionBindings.clear();
	}

	private identityKeysOf(ev: PluginRunEvent): Set<string> {
		return identityKeys({
			conversationId: ev.conversationId,
			sessionFile: ev.sessionFile,
			sessionId: ev.sessionId,
		});
	}

	private resolvePending(ev: PluginRunEvent): RunBinding | undefined {
		const ids = new Set<string>();
		for (const key of this.identityKeysOf(ev)) {
			for (const id of this.pendingByKey.get(key) ?? []) ids.add(id);
		}
		if (ev.runId) {
			const direct = this.byHostRunId.get(ev.runId);
			if (direct && this.bindings.get(direct)?.state === "pending") ids.add(direct);
		}
		const candidates: RunBinding[] = [];
		for (const id of ids) {
			const b = this.bindings.get(id);
			if (b?.state === "pending") candidates.push(b);
		}
		if (candidates.length === 0) return undefined;
		// 发起端优先看 controllerId（共享会话里宿主 runtime 的 clientId 可能与真正发起轮次的端点不同）。
		const initiator = String(ev.controllerId ?? ev.clientId ?? "").trim();
		const exact = initiator ? candidates.filter((b) => !b.clientId || b.clientId === initiator) : candidates;
		if (exact.length === 0) {
			// 别的端（如 Web）在同一会话上先起了轮：有会话级订阅就归 external，不要抢插件 pending 绑定。
			const keys = this.identityKeysOf(ev);
			for (const candidate of this.sessionBindings.values()) {
				if ([...candidate.keys].some((key) => keys.has(key))) return undefined;
			}
		}
		const pool = exact.length > 0 ? exact : candidates;
		let best: RunBinding | undefined;
		for (const b of pool) {
			if (!best || b.createdAt < best.createdAt) best = b;
		}
		return best;
	}

	private resolveActive(ev: PluginRunEvent): RunBinding | undefined {
		if (ev.runId) {
			const byEngine = this.byEngineRunId.get(ev.runId);
			if (byEngine) {
				const b = this.bindings.get(byEngine);
				if (b?.state === "active") return b;
			}
			const byHost = this.byHostRunId.get(ev.runId);
			if (byHost) {
				const b = this.bindings.get(byHost);
				if (b?.state === "active") return b;
			}
		}
		const ids = new Set<string>();
		for (const key of this.identityKeysOf(ev)) {
			for (const id of this.activeByKey.get(key) ?? []) ids.add(id);
		}
		let best: RunBinding | undefined;
		for (const id of ids) {
			const b = this.bindings.get(id);
			if (!b || b.state !== "active") continue;
			if (!best || (b.startedAt ?? b.createdAt) >= (best.startedAt ?? best.createdAt)) best = b;
		}
		return best;
	}

	private createExternalBinding(ev: PluginRunEvent, now: number): RunBinding | undefined {
		const keys = this.identityKeysOf(ev);
		let session: SessionBinding | undefined;
		for (const candidate of this.sessionBindings.values()) {
			if ([...candidate.keys].some((key) => keys.has(key))) {
				if (!session || candidate.createdAt > session.createdAt) session = candidate;
			}
		}
		if (!session) return undefined;
		const conversationId = String(ev.conversationId ?? "").trim();
		const sessionFile = String(ev.sessionFile ?? "").trim() || undefined;
		const hostRunId =
			String(ev.runId ?? "").trim() || `ext-${conversationId || sessionFile || "run"}-${now}-${++bindingSeq}`;
		const id = `ext:${session.pluginId}:${hostRunId}:${++bindingSeq}`;
		const binding: RunBinding = {
			id,
			pluginId: session.pluginId,
			channel: session.channel,
			target: session.target,
			spec: session.spec,
			source: "external",
			conversationId,
			...(sessionFile ? { sessionFile } : {}),
			...(ev.clientId ? { clientId: ev.clientId } : {}),
			hostRunId,
			state: "pending",
			keys: new Set([...keys, ...session.keys]),
			accumulatedText: "",
			streamText: "",
			lastProgressAt: now,
			lastStreamingAt: 0,
			lastStreamingText: "",
			pendingTools: [],
			heartbeatSent: false,
			resultSent: false,
			interactionKeys: new Set(),
			progressSeq: 0,
			createdAt: now,
		};
		this.bindings.set(id, binding);
		this.byHostRunId.set(hostRunId, id);
		this.indexKeys(this.pendingByKey, binding);
		return binding;
	}

	private activate(binding: RunBinding, ev: PluginRunEvent, now: number): void {
		if (binding.state !== "pending") return;
		binding.state = "active";
		binding.startedAt = now;
		binding.lastProgressAt = now;
		this.unindexKeys(this.pendingByKey, binding);
		for (const key of this.identityKeysOf(ev)) binding.keys.add(key);
		this.indexKeys(this.activeByKey, binding);
		if (ev.runId && ev.runId !== binding.hostRunId) {
			binding.engineRunId = ev.runId;
			this.byEngineRunId.set(ev.runId, binding.id);
		}
		const policy = this.policyOf(binding.spec);
		if (policy.mode !== "silent" && policy.heartbeatMs && policy.heartbeatMs > 0) {
			binding.heartbeatTimer = setTimeout(() => {
				binding.heartbeatTimer = undefined;
				if (binding.state !== "active" || binding.resultSent || binding.heartbeatSent) return;
				binding.heartbeatSent = true;
				this.emit(
					binding,
					{
						kind: "progress",
						conversationId: binding.conversationId,
						...(binding.sessionFile ? { sessionFile: binding.sessionFile } : {}),
						runId: binding.hostRunId,
						source: binding.source,
						stage: "heartbeat",
						text: "⏳ 任务仍在执行中…",
						at: this.now(),
					},
					"progress:heartbeat",
				);
			}, policy.heartbeatMs);
			binding.heartbeatTimer.unref?.();
		}
	}

	private policyOf(
		spec: ConversationDeliverySpec,
	): Required<Pick<ConversationDeliveryProgressPolicy, "mode" | "heartbeatMs" | "minIntervalMs">> {
		const mode = spec.progress?.mode ?? "milestones";
		const heartbeatMs =
			spec.progress?.heartbeatMs !== undefined
				? spec.progress.heartbeatMs
				: mode === "silent"
					? 0
					: DEFAULT_HEARTBEAT_MS;
		const minIntervalMs =
			spec.progress?.minIntervalMs !== undefined
				? spec.progress.minIntervalMs
				: mode === "streaming"
					? DEFAULT_STREAM_INTERVAL_MS
					: DEFAULT_MIN_INTERVAL_MS;
		return { mode, heartbeatMs, minIntervalMs };
	}

	private queueToolProgress(binding: RunBinding, toolName: string, now: number): void {
		const policy = this.policyOf(binding.spec);
		if (policy.mode === "silent") return;
		if (!binding.pendingTools.includes(toolName)) binding.pendingTools.push(toolName);
		const elapsed = now - binding.lastProgressAt;
		if (elapsed >= policy.minIntervalMs) {
			this.flushToolProgress(binding, now);
			return;
		}
		if (binding.toolTimer) return;
		const delay = Math.max(1, policy.minIntervalMs - elapsed);
		binding.toolTimer = setTimeout(() => {
			binding.toolTimer = undefined;
			if (binding.state !== "active" || binding.resultSent) return;
			this.flushToolProgress(binding, this.now());
		}, delay);
		binding.toolTimer.unref?.();
	}

	private flushToolProgress(binding: RunBinding, now: number): void {
		if (binding.toolTimer) {
			clearTimeout(binding.toolTimer);
			binding.toolTimer = undefined;
		}
		if (binding.pendingTools.length === 0) return;
		const tools = binding.pendingTools.splice(0, binding.pendingTools.length);
		binding.lastProgressAt = now;
		binding.progressSeq += 1;
		this.emit(
			binding,
			{
				kind: "progress",
				conversationId: binding.conversationId,
				...(binding.sessionFile ? { sessionFile: binding.sessionFile } : {}),
				runId: binding.hostRunId,
				source: binding.source,
				stage: "tool",
				text: `🔧 正在使用工具：${tools.join("、")}`,
				toolName: tools.length === 1 ? tools[0] : tools.join(","),
				at: now,
			},
			`progress:tool:${binding.progressSeq}`,
		);
	}

	private handleDelta(binding: RunBinding, delta: string, now: number): void {
		binding.streamText += delta;
		const policy = this.policyOf(binding.spec);
		if (policy.mode !== "streaming") return;
		const elapsed = now - binding.lastStreamingAt;
		if (elapsed >= policy.minIntervalMs) {
			this.emitDelta(binding, now);
			return;
		}
		if (binding.deltaTimer) return;
		const delay = Math.max(1, policy.minIntervalMs - elapsed);
		binding.deltaTimer = setTimeout(() => {
			binding.deltaTimer = undefined;
			if (binding.state !== "active" || binding.resultSent) return;
			this.emitDelta(binding, this.now());
		}, delay);
		binding.deltaTimer.unref?.();
	}

	private emitDelta(binding: RunBinding, now: number): void {
		if (binding.deltaTimer) {
			clearTimeout(binding.deltaTimer);
			binding.deltaTimer = undefined;
		}
		const text = stripInternalMarkers(binding.streamText);
		if (!text || text === binding.lastStreamingText) return;
		binding.lastStreamingText = text;
		binding.lastStreamingAt = now;
		binding.progressSeq += 1;
		this.emit(
			binding,
			{
				kind: "progress",
				conversationId: binding.conversationId,
				...(binding.sessionFile ? { sessionFile: binding.sessionFile } : {}),
				runId: binding.hostRunId,
				source: binding.source,
				stage: "delta",
				text,
				at: now,
			},
			`progress:delta:${binding.progressSeq}`,
		);
	}

	private emitInteraction(
		binding: RunBinding,
		keyId: string,
		text: string,
		toolName: string | undefined,
		now: number,
	): void {
		if (binding.interactionKeys.has(keyId)) return;
		binding.interactionKeys.add(keyId);
		this.emit(
			binding,
			{
				kind: "interaction",
				conversationId: binding.conversationId,
				...(binding.sessionFile ? { sessionFile: binding.sessionFile } : {}),
				runId: binding.hostRunId,
				source: binding.source,
				stage: "question",
				text,
				...(toolName ? { toolName } : {}),
				at: now,
			},
			`interaction:${keyId}`,
		);
	}

	private finalize(binding: RunBinding, ev: PluginRunEvent, now: number): void {
		if (binding.resultSent) return;
		binding.resultSent = true;
		this.clearTimers(binding);
		const rawText = ev.text !== undefined ? String(ev.text) : binding.accumulatedText || binding.streamText;
		const text = stripInternalMarkers(rawText);
		const rawStop = String(ev.stopReason ?? "").trim();
		const failed = ev.isError === true || rawStop === "error";
		const aborted = rawStop === "aborted" || rawStop === "user_interrupt";
		const stopReason: NonNullable<ConversationDeliveryPayload["stopReason"]> = failed
			? "error"
			: aborted
				? "aborted"
				: rawStop === "toolUse"
					? "toolUse"
					: "stop";
		const errorMessage =
			typeof ev.errorMessage === "string" && ev.errorMessage.trim() ? ev.errorMessage.trim() : undefined;
		this.emit(
			binding,
			{
				kind: "result",
				conversationId: binding.conversationId,
				...(binding.sessionFile ? { sessionFile: binding.sessionFile } : {}),
				runId: binding.hostRunId,
				source: binding.source,
				stage: "final",
				text,
				stopReason,
				...(errorMessage ? { errorMessage } : {}),
				at: now,
			},
			"result",
		);
		this.removeBinding(binding);
	}

	private emit(binding: RunBinding, payload: ConversationDeliveryPayload, keySuffix: string): void {
		if (this.sink.hasChannel && !this.sink.hasChannel(binding.pluginId, binding.channel)) return;
		const key = `conv:${binding.hostRunId}:${keySuffix}`;
		const target = cloneValue(binding.target) ?? binding.target;
		try {
			const result = this.sink.send(binding.pluginId, {
				channel: binding.channel,
				target,
				payload,
				key,
			});
			if (result && typeof (result as Promise<unknown>).catch === "function") {
				(result as Promise<unknown>).catch((err) =>
					this.log(`[delivery] ${binding.pluginId}/${binding.channel} send failed`, err),
				);
			}
		} catch (err) {
			this.log(`[delivery] ${binding.pluginId}/${binding.channel} send failed`, err);
		}
	}

	private indexKeys(index: Map<string, Set<string>>, binding: RunBinding): void {
		for (const key of binding.keys) {
			let set = index.get(key);
			if (!set) {
				set = new Set();
				index.set(key, set);
			}
			set.add(binding.id);
		}
	}

	private unindexKeys(index: Map<string, Set<string>>, binding: RunBinding): void {
		for (const key of binding.keys) {
			const set = index.get(key);
			if (!set) continue;
			set.delete(binding.id);
			if (set.size === 0) index.delete(key);
		}
	}

	private removeBinding(binding: RunBinding): void {
		this.unindexKeys(this.pendingByKey, binding);
		this.unindexKeys(this.activeByKey, binding);
		this.bindings.delete(binding.id);
		if (this.byHostRunId.get(binding.hostRunId) === binding.id) this.byHostRunId.delete(binding.hostRunId);
		if (binding.engineRunId && this.byEngineRunId.get(binding.engineRunId) === binding.id) {
			this.byEngineRunId.delete(binding.engineRunId);
		}
		binding.state = "done";
	}

	private clearTimers(binding: RunBinding): void {
		if (binding.toolTimer) clearTimeout(binding.toolTimer);
		if (binding.heartbeatTimer) clearTimeout(binding.heartbeatTimer);
		if (binding.deltaTimer) clearTimeout(binding.deltaTimer);
		binding.toolTimer = undefined;
		binding.heartbeatTimer = undefined;
		binding.deltaTimer = undefined;
	}

	private prune(now: number): void {
		if (now - this.lastPruneAt < 30_000) return;
		this.lastPruneAt = now;
		for (const binding of [...this.bindings.values()]) {
			if (binding.state === "pending" && now - binding.createdAt >= this.pendingTtlMs) {
				this.clearTimers(binding);
				this.removeBinding(binding);
			}
		}
		while (this.bindings.size > 2_000) {
			const oldest = this.bindings.values().next().value;
			if (!oldest) break;
			this.clearTimers(oldest);
			this.removeBinding(oldest);
		}
	}
}

function identityKeys(identity: { conversationId?: string; sessionFile?: string; sessionId?: string }): Set<string> {
	const keys = new Set<string>();
	const conversationId = String(identity.conversationId ?? "").trim();
	const sessionFile = String(identity.sessionFile ?? "").trim();
	const sessionId = String(identity.sessionId ?? "").trim();
	if (sessionFile) {
		keys.add(`file:${sessionFile}`);
		keys.add(`sess:${sessionFile}`);
	}
	if (sessionId) keys.add(`sess:${sessionId}`);
	if (conversationId) keys.add(`conv:${conversationId}`);
	return keys;
}
