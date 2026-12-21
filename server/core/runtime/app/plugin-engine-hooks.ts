import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type {
	PluginChatRequest,
	PluginConversationQuery,
	PluginConversationSnapshot,
	PluginRunEvent,
	PluginToolEvent,
} from "../contracts/plugin.js";
import type { DispatchSession } from "../engine-service.js";
import type { ClientRuntime } from "./client-runtime.js";
import type { Conversation } from "../kernel/conversation/index.js";
import { projectSessionMessages, projectStreamingMessage } from "../adapters/sdk/view.js";
import { statsOfSession } from "../adapters/sdk/session-stats.js";
import { QuiesceRejectedError } from "../contracts/quiesce.js";
import { PluginTurnTimer, lastAssistantOutcome } from "../plugin-run-timing.js";
import { modelKeyOf, parseModelId } from "../domains/models/project-memory.js";

/**
 * 把插件请求的模型套到这条会话上。
 *
 * 两条硬约束：
 * 1) **不写项目记忆** —— 插件（QQ / 微信 …）的「这条聊天用什么模型」是会话级选择，
 *    写进项目记忆会连网页端该项目的模型一起改掉，两边互相覆盖（用户看到的就是「模型选择记不住」）；
 * 2) **失败要出声** —— `setModel` 把错误发成 notice，而插件运行时的 transport 是空实现，
 *    静默失败会让用户以为「切了模型但没生效」。
 */
async function applyPluginModel(runtime: ClientRuntime, conv: Conversation, modelId: string): Promise<void> {
	const session = runtime.options.sessions?.get?.(conv.id)?.session;
	const before = modelKeyOf(session?.model);
	await runtime.handlers().setModel(modelId, { remember: false });
	const wanted = parseModelId(modelId);
	const after = modelKeyOf(session?.model);
	// 拿得到会话模型才校验（会话未开 / 测试替身不参与判断）。
	// 判据是「没变且不是目标」：目标模型被别名解析到另一个 id 也算成功。
	const unchanged = before && after ? before.provider === after.provider && before.id === after.id : before === after;
	const isTarget = Boolean(wanted && after && after.provider === wanted.provider && after.id === wanted.id);
	if (session && !isTarget && unchanged) {
		throw new Error(`模型切换失败：${modelId}（模型不存在、供应商未注册或该供应商没有可用凭据）`);
	}
}

export function modelChangeKey(snap: { clientId: string; conversationId: string; model?: string }): string {
	return `${snap.clientId}\u0000${snap.conversationId}\u0000${snap.model ?? ""}`;
}

export function pickLatestClientSnapshot<T extends { isSubagent: boolean; at: number }>(
	snapshots: Iterable<T | null | undefined>,
): T | null {
	let best: T | null = null;
	for (const s of snapshots) {
		if (!s || s.isSubagent) continue;
		if (!best || s.at > best.at) best = s;
	}
	return best;
}

export function snapshotForConversation(runtime: ClientRuntime, conv: Conversation): PluginConversationSnapshot | null {
	const opened = runtime.options.sessions?.get(conv.id);
	const session = opened?.session;
	let stats = {
		totalMessages: 0,
		tokens: { input: 0, output: 0, total: 0 },
		cost: 0,
	};
	if (session) {
		try {
			const s = statsOfSession(session);
			if (s) {
				stats = {
					totalMessages: s.totalMessages,
					tokens: s.tokens,
					cost: (session as any).getSessionStats?.()?.cost ?? 0,
				};
			}
		} catch {}
	}
	const curModel = session?.model as { provider?: string; id?: string } | undefined;
	const modelId =
		curModel && typeof curModel === "object" && curModel.provider && curModel.id
			? `${curModel.provider}/${curModel.id}`
			: undefined;
	const sessionFile = opened?.sessionFile ?? conv.meta.sessionFile;
	const sessionDir =
		(opened?.session as any)?.sessionManager?.getSessionDir?.() ?? (sessionFile ? dirname(sessionFile) : undefined);
	return {
		clientId: runtime.clientId,
		conversationId: conv.id,
		isSubagent: Boolean(conv.meta.kind === "subagent"),
		sessionId: opened?.sessionId ?? conv.meta.sessionFile ?? conv.id,
		...(sessionFile ? { sessionFile } : {}),
		...(sessionDir ? { sessionDir } : {}),
		title: conv.meta.title,
		...(modelId ? { model: modelId } : {}),
		// 这里只有 pi 引擎的会话；原生 CLI 会话走自己的快照（universal / dsh）
		engine: "pi",
		at: conv.meta.lastActiveAt,
		isStreaming: session?.isStreaming ?? conv.phase === "running",
		messages: projectSessionMessages(session),
		streamingMessage: projectStreamingMessage(session),
		stats,
	};
}

export function readConversationForPlugins(
	runtimes: ReadonlyMap<string, ClientRuntime>,
	opts?: PluginConversationQuery,
): PluginConversationSnapshot | null {
	const want = (opts?.clientId ?? "").trim();
	if (want) {
		const runtime = runtimes.get(want);
		if (runtime) {
			try {
				const conv = runtime.registry.activeConv() ?? runtime.registry.list().at(-1);
				if (conv) {
					const snap = snapshotForConversation(runtime, conv);
					if (snap) return snap;
				}
			} catch {}
		}
	}
	const snaps: PluginConversationSnapshot[] = [];
	for (const runtime of runtimes.values()) {
		try {
			const conv = runtime.registry.activeConv() ?? runtime.registry.list().at(-1);
			if (conv) {
				const s = snapshotForConversation(runtime, conv);
				if (s) snaps.push(s);
			}
		} catch {}
	}
	return pickLatestClientSnapshot(snaps);
}

export function notifyPluginModelChange(
	engine: {
		onClientModelChanged?: ((snap: PluginConversationSnapshot) => void) | undefined;
	},
	modelKeys: Map<string, string>,
	runtimes: ReadonlyMap<string, ClientRuntime>,
	clientId: string,
	conversationId: string,
): void {
	if (!engine.onClientModelChanged) return;
	try {
		const snap = readConversationForPlugins(runtimes, { clientId });
		if (!snap || snap.conversationId !== conversationId) return;
		const key = modelChangeKey(snap);
		if (modelKeys.get(snap.conversationId) === key) return;
		modelKeys.set(snap.conversationId, key);
		engine.onClientModelChanged(snap);
	} catch (err) {
		console.error("[core-engine] onClientModelChanged failed:", err);
	}
}

export function pickPluginClient(runtimes: ReadonlyMap<string, ClientRuntime>): DispatchSession | undefined {
	let fallback: ClientRuntime | undefined;
	for (const runtime of runtimes.values()) {
		if (!fallback) fallback = runtime;
		try {
			if (runtime.registry.list().length > 0) {
				fallback = runtime;
				break;
			}
		} catch {}
	}
	if (!fallback) return undefined;
	const runtime = fallback;
	const handlers = runtime.handlers();
	return Object.assign(Object.create(handlers), {
		listRunningForPlugins(): Array<{
			id: string;
			title: string;
			cwd: string;
			kind: "running";
			isStreaming: boolean;
		}> {
			return runtime.registry.list().map((conv) => {
				const opened = runtime.options.sessions?.get(conv.id);
				return {
					id: conv.id,
					title: conv.meta.title,
					cwd: conv.meta.cwd,
					kind: "running" as const,
					isStreaming: opened?.session.isStreaming ?? conv.phase === "running",
				};
			});
		},
		async listHistoryForPlugins(_limit = 50) {
			return [];
		},
		async searchForPlugins(query: string, limit = 20) {
			const q = query.trim().toLowerCase();
			if (!q) return [];
			return runtime.registry
				.list()
				.filter((c) => c.meta.title.toLowerCase().includes(q))
				.slice(0, limit)
				.map((c) => ({ id: c.id, title: c.meta.title }));
		},
		async writeForPlugins(id: string, text: string) {
			const conv = runtime.registry.get(id);
			if (!conv) return { ok: false, error: `未知对话：${id}` };
			if (id !== runtime.registry.activeId()) await handlers.switchConversation(id);
			await handlers.prompt(text);
			return { ok: true };
		},
		async listModelsForPlugins() {
			return [];
		},
		async steerForPlugins(id: string, text: string) {
			const trimmed = text.trim();
			if (!trimmed) return { ok: false, error: "空消息" };
			const conv = runtime.registry.get(id);
			if (!conv) return { ok: false, error: `未知对话：${id}` };
			try {
				await runtime.noteConversation(id, trimmed);
				return { ok: true };
			} catch (err) {
				return { ok: false, error: (err as Error).message };
			}
		},
		async abortForPlugins(id?: string) {
			if (id) {
				const conv = runtime.registry.get(id);
				if (!conv) return { ok: false, error: `未知对话：${id}` };
				const opened = runtime.options.sessions?.get(id);
				await opened?.session.abort?.();
				return { ok: true };
			}
			await handlers.abort();
			return { ok: true };
		},
	});
}

export function subscribePluginSessionEvents(options: {
	session: any;
	conv: Conversation;
	clientId: string;
	sessionId?: string;
	onChange: () => void;
	onToolEvent?: ((ev: PluginToolEvent) => void) | undefined;
	onRunEvent?: ((ev: PluginRunEvent) => void) | undefined;
}): () => void {
	if (!options.session?.subscribe) return () => {};
	const toolStarts = new Map<string, number>();
	const turnTimer = new PluginTurnTimer((event) => options.onRunEvent?.(event), {
		conversationId: options.conv.id,
		clientId: options.clientId,
		sessionId: options.sessionId,
	});
	const unsubscribe = options.session.subscribe((event: any) => {
		try {
			options.onChange();
			if (!event || typeof event !== "object") return;
			const now = Date.now();
			switch (event.type) {
				case "tool_execution_start": {
					if (event.toolCallId) toolStarts.set(event.toolCallId, now);
					options.onToolEvent?.({
						phase: "start",
						toolName: event.toolName,
						conversationId: options.conv.id,
						toolCallId: event.toolCallId,
					});
					options.onRunEvent?.({
						type: "tool_start",
						conversationId: options.conv.id,
						clientId: options.clientId,
						sessionId: options.sessionId,
						toolCallId: event.toolCallId,
						toolName: event.toolName,
						at: now,
					});
					break;
				}
				case "tool_execution_end": {
					const startedAt = event.toolCallId ? toolStarts.get(event.toolCallId) : undefined;
					if (event.toolCallId) toolStarts.delete(event.toolCallId);
					const durationMs = startedAt !== undefined ? now - startedAt : undefined;
					options.onToolEvent?.({
						phase: "end",
						toolName: event.toolName,
						conversationId: options.conv.id,
						toolCallId: event.toolCallId,
						...(durationMs !== undefined ? { durationMs } : {}),
						isError: event.isError,
					});
					options.onRunEvent?.({
						type: "tool_end",
						conversationId: options.conv.id,
						clientId: options.clientId,
						sessionId: options.sessionId,
						toolCallId: event.toolCallId,
						toolName: event.toolName,
						...(durationMs !== undefined ? { durationMs } : {}),
						isError: event.isError,
						at: now,
					});
					break;
				}
				case "agent_start": {
					options.onRunEvent?.({
						type: "run_start",
						conversationId: options.conv.id,
						clientId: options.clientId,
						sessionId: options.sessionId,
						at: now,
					});
					break;
				}
				case "agent_end": {
					const lastText =
						typeof options.session?.getLastAssistantText === "function"
							? String(options.session.getLastAssistantText() ?? "")
							: "";
					if (lastText.trim()) {
						options.onRunEvent?.({
							type: "message",
							conversationId: options.conv.id,
							clientId: options.clientId,
							sessionId: options.sessionId,
							message: {
								id: `${options.conv.id}:assistant:${now}`,
								role: "assistant",
								content: [{ type: "text", text: lastText }],
								timestamp: now,
							},
							at: now,
						});
					}
					// 结局只从会话的最后一条 assistant 消息取：失败轮正文为空、也没有 `message` 事件，
					// 不把 `stopReason` / `errorMessage` 带出去，插件就只能把失败回成「任务已完成」。
					const outcome = lastAssistantOutcome(options.session?.messages);
					options.onRunEvent?.({
						type: "run_end",
						conversationId: options.conv.id,
						clientId: options.clientId,
						sessionId: options.sessionId,
						at: now,
						...outcome,
					});
					break;
				}
				case "message_update": {
					// SDK 的首个 assistant 增量就是首包；工具调用同样属于模型首包。
					turnTimer.first(now);
					break;
				}
				case "turn_start": {
					turnTimer.start(now);
					break;
				}
				case "turn_end": {
					turnTimer.end(now);
					break;
				}
			}
		} catch (err) {
			console.error("[core-engine] subscribePluginSessionEvents failed:", err);
		}
	});
	return () => {
		turnTimer.clear();
		unsubscribe?.();
	};
}

export async function chatFromPlugin(
	engine: {
		runtimes: Map<string, ClientRuntime>;
		attach(clientId: string, send: (msg: any) => void): Promise<any>;
		isQuiesced(): boolean;
	},
	pluginId: string,
	req: PluginChatRequest,
): Promise<{ conversationId: string; clientId: string; sessionId?: string; runId?: string }> {
	const safe = String(pluginId ?? "plugin").replace(/[^A-Za-z0-9_-]/g, "") || "plugin";
	const acct = String(req?.accountId ?? "default").replace(/[^A-Za-z0-9_-]/g, "") || "default";
	const clientId = `plugin:${safe}:${acct}`;
	const text = String(req?.text ?? "");
	if (!text.trim()) throw new Error("chatFromPlugin: text 为空");
	if (engine.isQuiesced()) throw new QuiesceRejectedError("插件无头调用被拒绝，请等服务器恢复后重试");
	const runId = `pr-${randomUUID()}`;
	const target = String(req?.conversationId ?? "").trim();
	// 稳定身份只有会话文件：`conversationId` 是本进程运行时的自增句柄（`c-1`…），重启就没了。
	// 插件要把「同一个聊天对象 = 同一段对话」存盘，就得拿 `sessionId` 回传，这里先续开它。
	const targetSession = String(req?.sessionId ?? "").trim();
	const keepTitle = (runtime: ClientRuntime, conv: Conversation) => {
		const title = String(req.title ?? "").trim();
		if (!title) return;
		// 插件要一条固定名字的对话（例如 QQ 对话）：标题落在会话文件里，重启/续开都还在。
		try {
			void runtime.options.persistSessionTitle?.(conv.meta.sessionFile ?? conv.id, title);
		} catch {
			// 命名失败不影响本轮对话
		}
	};
	const openConv = async (ownerId: string, runtime: ClientRuntime, conv: Conversation) => {
		if (runtime.registry.activeId() !== conv.id) {
			await runtime.handlers().switchConversation(conv.id);
		}
		await runtime.options.sessions?.ensure(conv);
		keepTitle(runtime, conv);
		if (req.model) await applyPluginModel(runtime, conv, req.model);
		if (req.thinkingLevel)
			runtime
				.handlers()
				.setThinking(req.thinkingLevel as Parameters<ReturnType<ClientRuntime["handlers"]>["setThinking"]>[0]);
		void runtime.handlers().prompt(text);
		return {
			conversationId: conv.id,
			clientId: ownerId,
			sessionId: conv.meta.sessionFile ?? conv.id,
			runId,
		};
	};
	if (target || targetSession) {
		for (const [ownerId, runtime] of engine.runtimes) {
			const conv =
				(target ? runtime.registry.get(target) : undefined) ??
				(targetSession ? runtime.registry.bySessionFile(targetSession) : undefined);
			if (conv) return openConv(ownerId, runtime, conv);
		}
	}
	let runtime = engine.runtimes.get(clientId);
	if (!runtime) {
		await engine.attach(clientId, () => {});
		runtime = engine.runtimes.get(clientId);
	}
	if (!runtime) throw new Error(`chatFromPlugin: failed to attach client ${clientId}`);
	// 没开着但插件给了会话文件：先在该账号自己的运行时里续开。开关失败（文件没了 / 正在
	// 别处跑）就落到本账号的新对话，绝不把 QQ 的消息倒进「碰巧是当前活动」的别人的会话。
	if (targetSession && !runtime.registry.bySessionFile(targetSession)) {
		try {
			await runtime.handlers().switchSession(targetSession);
		} catch {
			// 续开失败不是致命错误：下面会新建一条并照常作答。
		}
	}
	const resumed = targetSession ? runtime.registry.bySessionFile(targetSession) : undefined;
	// 已经续开旧会话时不再调 setCwd：setCwd 在目录不完全一致时会重绑出一条空白对话，把刚续开的上下文顶掉。
	if (req.cwd && !resumed) {
		await runtime.handlers().setCwd(req.cwd);
	}
	const conv =
		resumed ?? (target || targetSession ? undefined : runtime.registry.activeConv()) ?? runtime.createConversation();
	if (runtime.registry.activeId() !== conv.id) {
		await runtime.handlers().switchConversation(conv.id);
	}
	// 首轮新建的对话在 openTurnSession 前没有 sessionFile；先落盘拿到真实转录路径再返回，
	// 否则插件存下的是易逝的 `c-1`，重启后无法续开同一段对话。
	await runtime.options.sessions?.ensure(conv);
	if (req.model) {
		await applyPluginModel(runtime, conv, req.model);
	}
	if (req.thinkingLevel) {
		runtime.handlers().setThinking(req.thinkingLevel as any);
	}
	keepTitle(runtime, conv);
	void runtime.handlers().prompt(text);
	return { conversationId: conv.id, clientId, sessionId: conv.meta.sessionFile ?? conv.id, runId };
}

export function mcpProjectCwds(runtimes: ReadonlyMap<string, ClientRuntime>): string[] {
	const set = new Set<string>();
	for (const runtime of runtimes.values()) {
		set.add(runtime.cwd);
		for (const conv of runtime.registry.list()) {
			set.add(conv.meta.cwd);
		}
	}
	return [...set];
}

export function refreshMcpProject(runtimes: ReadonlyMap<string, ClientRuntime>, cwd: string): void {
	const key = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
	const target = key(cwd);
	for (const runtime of runtimes.values()) {
		if (key(runtime.cwd) !== target) continue;
		runtime.options.plugins?.()?.broadcastMcpServers?.(cwd);
		runtime.pushSettings();
	}
}
