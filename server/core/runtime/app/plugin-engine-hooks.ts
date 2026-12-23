import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type {
	PluginChatRequest,
	PluginConversationQuery,
	PluginConversationSnapshot,
	PluginNewChatRequest,
	PluginRunEvent,
	PluginToolEvent,
} from "../contracts/plugin.js";
import { normalizeConversationDeliverySpec, type ConversationDeliveryBindingInput } from "../conversation-delivery.js";
import { CHANNEL_CUSTOM_TYPE, channelOfEntries, normalizeChannelName } from "../channel-marker.js";
import {
	AGENT_PROFILE_CUSTOM_TYPE,
	normalizeConversationAgentProfile,
	sameConversationAgentProfile,
} from "../agent-profile.js";
import type { DispatchSession } from "../engine-service.js";
import type { ClientRuntime } from "./client-runtime.js";
import type { Conversation } from "../kernel/conversation/index.js";
import { projectSessionMessages, projectStreamingMessage } from "../adapters/sdk/view.js";
import { statsOfSession } from "../adapters/sdk/session-stats.js";
import { QuiesceRejectedError } from "../contracts/quiesce.js";
import { PluginTurnTimer, lastAssistantOutcome, lastAssistantText } from "../plugin-run-timing.js";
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
		messages: projectSessionMessages(session, conv),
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
	// 身份**每事件现取**：过户会改 `conv.meta.id / clientId`，续开/改名会改 `sessionFile`。
	// 构造期快照下来的值会在过户后让事件仍带着旧 clientId / UUID 形态的 sessionId，插件全部匹配落空。
	const identity: {
		conversationId: string;
		clientId?: string;
		controllerId?: string;
		sessionId?: string;
		sessionFile?: string;
	} = { conversationId: options.conv.id };
	const syncIdentity = () => {
		const sessionFile = options.conv.meta.sessionFile;
		identity.conversationId = options.conv.meta.id ?? options.conv.id;
		identity.clientId = options.conv.meta.clientId ?? options.clientId;
		const controller = options.conv.controller?.holder;
		if (controller) identity.controllerId = controller;
		else delete identity.controllerId;
		// sessionId 与 chat 回包同形（稳定会话文件路径）：插件按会话身份匹配不再因 UUID/路径不同形而丢事件。
		identity.sessionId = sessionFile ?? options.sessionId;
		if (sessionFile) identity.sessionFile = sessionFile;
		else delete identity.sessionFile;
		return identity;
	};
	syncIdentity();
	const turnTimer = new PluginTurnTimer((event) => options.onRunEvent?.(event), identity);
	const unsubscribe = options.session.subscribe((event: any) => {
		try {
			options.onChange();
			if (!event || typeof event !== "object") return;
			const now = Date.now();
			const live = syncIdentity();
			const id = {
				conversationId: live.conversationId,
				clientId: live.clientId,
				...(live.controllerId ? { controllerId: live.controllerId } : {}),
				sessionId: live.sessionId,
				...(live.sessionFile ? { sessionFile: live.sessionFile } : {}),
			};
			switch (event.type) {
				case "tool_execution_start": {
					if (event.toolCallId) toolStarts.set(event.toolCallId, now);
					options.onToolEvent?.({
						phase: "start",
						toolName: event.toolName,
						conversationId: live.conversationId,
						toolCallId: event.toolCallId,
					});
					let argsText: string | undefined;
					if (event.args !== undefined) {
						try {
							argsText = JSON.stringify(event.args);
						} catch {}
					}
					options.onRunEvent?.({
						type: "tool_start",
						...id,
						toolCallId: event.toolCallId,
						toolName: event.toolName,
						...(argsText ? { argsText } : {}),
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
						conversationId: live.conversationId,
						toolCallId: event.toolCallId,
						...(durationMs !== undefined ? { durationMs } : {}),
						isError: event.isError,
					});
					options.onRunEvent?.({
						type: "tool_end",
						...id,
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
						...id,
						at: now,
					});
					break;
				}
				case "agent_end": {
					const lastText =
						typeof options.session?.getLastAssistantText === "function"
							? String(options.session.getLastAssistantText() ?? "")
							: lastAssistantText(options.session?.messages);
					if (lastText.trim()) {
						options.onRunEvent?.({
							type: "message",
							...id,
							message: {
								id: `${live.conversationId}:assistant:${now}`,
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
						...id,
						at: now,
						text: lastText,
						...outcome,
					});
					break;
				}
				case "message_update": {
					// SDK 的首个 assistant 增量就是首包；工具调用同样属于模型首包。
					turnTimer.first(now);
					const ame = event.assistantMessageEvent as { type?: unknown; delta?: unknown } | undefined;
					if (ame?.type === "text_delta" && typeof ame.delta === "string" && ame.delta) {
						options.onRunEvent?.({
							type: "message_delta",
							...id,
							delta: ame.delta,
							at: now,
						});
					}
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

/** 插件标题落盘重试上限（新会话的转录文件要等第一条消息才写盘）。 */
const PERSIST_TITLE_MAX_ATTEMPTS = 8;

export async function chatFromPlugin(
	engine: {
		runtimes: Map<string, ClientRuntime>;
		attach(clientId: string, send: (msg: any) => void): Promise<any>;
		isQuiesced(): boolean;
		delivery?: { bindRun(input: ConversationDeliveryBindingInput): void };
		/** 推送其他端运行态的 `conversations` 帧（渠道新建会话后让网页侧栏立刻见行）。 */
		notifyExternalRunning?: (excludeClientId?: string) => void;
	},
	pluginId: string,
	req: PluginChatRequest,
	mode: { newConversation?: boolean } = {},
): Promise<{ conversationId: string; clientId: string; sessionId?: string; runId?: string }> {
	const safe = String(pluginId ?? "plugin").replace(/[^A-Za-z0-9_-]/g, "") || "plugin";
	const acct = String(req?.accountId ?? "default").replace(/[^A-Za-z0-9_-]/g, "") || "default";
	const clientId = `plugin:${safe}:${acct}`;
	const text = String(req?.text ?? "");
	if (!mode.newConversation && !text.trim()) throw new Error("chatFromPlugin: text 为空");
	if (engine.isQuiesced()) throw new QuiesceRejectedError("插件无头调用被拒绝，请等服务器恢复后重试");
	const runId = `pr-${randomUUID()}`;
	const target = String(req?.conversationId ?? "").trim();
	// 稳定身份只有会话文件：`conversationId` 是本进程运行时的自增句柄（`c-1`…），重启就没了。
	// 插件要把「同一个聊天对象 = 同一段对话」存盘，就得拿 `sessionId` 回传，这里先续开它。
	const targetSession = String(req?.sessionId ?? "").trim();
	/**
	 * 插件指定的会话标题（QQ 私聊 xx / QQ 群 xx）：
	 * - 立即改名对话对象，否则首条 prompt 会把默认标题自动改写成用户消息预览（群聊就变成「【昵称】@机器人 …」）；
	 * - 同时落盘到转录；新会话的转录文件要等第一条消息才写盘，`renameSessionFile` 找不到文件会 fail-closed，
	 *   所以按短退避重试几次，并吞掉 rejection（不把未处理异常漏到进程级）。
	 */
	const applyTitle = (runtime: ClientRuntime, conv: Conversation, attempt = 0): void => {
		const title = String(req.title ?? "").trim();
		if (!title) return;
		const named = conv as unknown as { rename?: (next: string) => void };
		try {
			if (typeof named.rename === "function") named.rename(title);
			else conv.meta.title = title;
		} catch {}
		const sessionFile = conv.meta.sessionFile;
		if (!sessionFile) return;
		const retry = (): void => {
			if (attempt >= PERSIST_TITLE_MAX_ATTEMPTS) return;
			const timer = setTimeout(() => applyTitle(runtime, conv, attempt + 1), 200 * (attempt + 1));
			timer.unref?.();
		};
		try {
			const result = runtime.options.persistSessionTitle?.(sessionFile, title);
			if (result && typeof (result as Promise<unknown>).then === "function") {
				(result as Promise<unknown>).catch(retry);
			}
		} catch {
			retry();
		}
	};
	/**
	 * 渠道身份落盘（`keel/channel`）+ 写回对话 meta：对话被浏览器打开 / 重启成历史行之后仍认得是哪个渠道。
	 * 先写转录（custom 条目会创建首份转录文件，顺手让后面的标题落盘不再找不到文件）。
	 */
	const markChannel = (runtime: ClientRuntime, conv: Conversation): void => {
		const channel = normalizeChannelName(pluginId);
		if (!channel) return;
		const opened = runtime.options.sessions?.get?.(conv.id);
		const existing = conv.meta.channel ?? channelOfEntries(opened?.getEntries?.());
		conv.meta.channel = channel;
		if (existing === channel) return;
		try {
			opened?.appendCustomEntry?.(CHANNEL_CUSTOM_TYPE, { channel });
		} catch {}
	};
	const notifyConversations = (): void => {
		try {
			engine.notifyExternalRunning?.(clientId);
		} catch {}
	};
	/** 请求带了 agentProfile 就应用到对话并写进转录；未带时保持该对话已有档案。 */
	const applyAgentProfile = (runtime: ClientRuntime, conv: Conversation): void => {
		if (!Object.prototype.hasOwnProperty.call(req ?? {}, "agentProfile")) return;
		const next = normalizeConversationAgentProfile(req.agentProfile);
		if (sameConversationAgentProfile(conv.meta.agentProfile, next)) return;
		try {
			const target = conv as unknown as { setAgentProfile?: (profile?: typeof next) => void };
			if (typeof target.setAgentProfile === "function") target.setAgentProfile(next);
			else if (next) conv.meta.agentProfile = next;
			else delete conv.meta.agentProfile;
		} catch {}
		const opened = runtime.options.sessions?.get?.(conv.id);
		try {
			opened?.appendCustomEntry?.(AGENT_PROFILE_CUSTOM_TYPE, { profile: next ?? null });
		} catch {}
		try {
			runtime.options.sessions?.replayToolGating?.(conv.id);
		} catch {}
	};
	const bindDelivery = (conv: Conversation) => {
		const spec = normalizeConversationDeliverySpec(req.delivery);
		if (!spec || !engine.delivery) return;
		const input: ConversationDeliveryBindingInput = {
			pluginId,
			conversationId: conv.id,
			...(conv.meta.sessionFile ? { sessionFile: conv.meta.sessionFile } : {}),
			// 发起端是插件账号（不是托管这条对话的运行时 clientId）：路由器按 controllerId 认领本轮。
			clientId,
			runId,
			spec,
		};
		engine.delivery.bindRun(input);
	};
	const openConv = async (ownerId: string, runtime: ClientRuntime, conv: Conversation) => {
		if (runtime.registry.activeId() !== conv.id) {
			await runtime.handlers().switchConversation(conv.id);
		}
		await runtime.options.sessions?.ensure(conv);
		applyAgentProfile(runtime, conv);
		markChannel(runtime, conv);
		applyTitle(runtime, conv);
		if (req.model) await applyPluginModel(runtime, conv, req.model);
		if (req.thinkingLevel)
			runtime
				.handlers()
				.setThinking(req.thinkingLevel as Parameters<ReturnType<ClientRuntime["handlers"]>["setThinking"]>[0]);
		// 起轮即绑定（prompt 是火并即忘）：早到事件也能命中，不再需要插件侧 earlyRunEvents。
		bindDelivery(conv);
		// 标题 / 绑定变了立刻推运行列表帧：网页侧栏不等本轮收尾才看到这行。
		notifyConversations();
		const handlers = runtime.handlers();
		// 发起端是插件账号（即便这条会话托管在别的端点运行时里）：输入控制权与实际发起方对齐。
		if (handlers.submitPrompt) void handlers.submitPrompt({ text, controllerId: clientId });
		else void handlers.prompt(text);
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
	// 「立刻新开一条」：走运行时唯一的新建对话入口（空白对话复用 / 切活跃 / 出帧都在里面），
	// 只补插件自己的标题、渠道标记与档案。不发消息，所以没有 runId / 投递绑定。
	if (mode.newConversation) {
		if (req.cwd) await runtime.handlers().setCwd(req.cwd);
		let createdId = "";
		await runtime.handlers().newChat(
			undefined,
			false,
			(id) => {
				createdId = id;
			},
			true,
		);
		const created = createdId ? runtime.registry.get(createdId) : undefined;
		if (!created) throw new Error("newChat: 宿主未能创建新对话（可能还没打开项目）");
		await runtime.options.sessions?.ensure(created);
		applyAgentProfile(runtime, created);
		if (req.model) await applyPluginModel(runtime, created, req.model);
		if (req.thinkingLevel) runtime.handlers().setThinking(req.thinkingLevel as any);
		markChannel(runtime, created);
		applyTitle(runtime, created);
		notifyConversations();
		return { conversationId: created.id, clientId, sessionId: created.meta.sessionFile ?? created.id };
	}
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
		resumed ??
		(target || targetSession ? undefined : runtime.registry.activeConv()) ??
		runtime.createConversation(req.title ? { title: String(req.title).trim() } : undefined);
	if (runtime.registry.activeId() !== conv.id) {
		await runtime.handlers().switchConversation(conv.id);
	}
	// 首轮新建的对话在 openTurnSession 前没有 sessionFile；先落盘拿到真实转录路径再返回，
	// 否则插件存下的是易逝的 `c-1`，重启后无法续开同一段对话。
	await runtime.options.sessions?.ensure(conv);
	applyAgentProfile(runtime, conv);
	if (req.model) {
		await applyPluginModel(runtime, conv, req.model);
	}
	if (req.thinkingLevel) {
		runtime.handlers().setThinking(req.thinkingLevel as any);
	}
	markChannel(runtime, conv);
	applyTitle(runtime, conv);
	bindDelivery(conv);
	notifyConversations();
	const handlers = runtime.handlers();
	if (handlers.submitPrompt) void handlers.submitPrompt({ text, controllerId: clientId });
	else void handlers.prompt(text);
	return { conversationId: conv.id, clientId, sessionId: conv.meta.sessionFile ?? conv.id, runId };
}

/**
 * 立刻开一条新对话，不发消息。
 *
 * 与 `chat()` 的区别：它只建会话（并用稳定 `sessionId` 回包），所以渠道插件的 `/new`
 * 能在网页侧栏立刻出现那一行，而不是等用户下一条消息才懒创建。
 */
export function newChatFromPlugin(
	engine: {
		runtimes: Map<string, ClientRuntime>;
		attach(clientId: string, send: (msg: any) => void): Promise<any>;
		isQuiesced(): boolean;
		notifyExternalRunning?: (excludeClientId?: string) => void;
	},
	pluginId: string,
	req: PluginNewChatRequest,
): Promise<{ conversationId: string; clientId: string; sessionId?: string }> {
	return chatFromPlugin(engine, pluginId, { ...req, text: "" }, { newConversation: true });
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
