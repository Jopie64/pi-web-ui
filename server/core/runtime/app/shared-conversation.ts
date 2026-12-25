import type { DispatchSession } from "../engine-service.js";
import type { PageCallRequest, PageCallResult } from "../contracts/page.js";
import type { ServerMessage } from "../../../../shared/protocol.js";
import { buildSnapshotProduct, SnapshotChannel, type SnapshotProduct } from "../domains/snapshots/index.js";
import type { ClientRuntime } from "./client-runtime.js";
import { isUnattendedClientId } from "../client-id-utils.js";

type FrameSender = (msg: ServerMessage) => void | boolean;

export interface SharedViewerEntry {
	ownerId: string;
	conversationId: string;
	readOnly: boolean;
	send: FrameSender;
	/** 观众自己这条投递流的版本号（只增不减；与宿主运行时活动对话的 rev 无关）。 */
	rev: number;
}

function sharedOf(viewer: Pick<SharedViewerEntry, "ownerId" | "conversationId" | "readOnly">, controller?: string) {
	return {
		owner: viewer.ownerId,
		conversationId: viewer.conversationId,
		readOnly: viewer.readOnly,
		...(controller ? { controller } : {}),
	};
}

/**
 * 多端共享会话注册表：一个对话托管在某个服务端运行态（owner）里，任何端都可以附着成
 * 只读/可写观众；所有观众共享同一份宿主快照与同一把「活跃运行 / 输入控制」锁。
 *
 * - 打开（open）只是登记并推一帧初始快照：**不迁移对话、不改所有权**；
 * - 宿主状态有变（refreshOwner）就按每个观众自己的基线推差异（各自的 rev / 消息序列）；
 * - 观众发来的输入由 `shared-conversation-dispatch.ts` 路由回宿主运行时，不另开写者。
 */
export class SharedViewerRegistry {
	private readonly viewers = new Map<string, SharedViewerEntry>();
	/** 观众各自一份基线：转发也是「一个 sink 只会收到它还不持有的内容」。 */
	private readonly channels = new WeakMap<FrameSender, SnapshotChannel>();

	get size(): number {
		return this.viewers.size;
	}

	entry(viewerId: string): SharedViewerEntry | undefined {
		return this.viewers.get(viewerId);
	}

	open(
		viewerId: string,
		ownerId: string,
		convId: string,
		send: FrameSender,
		runtimes: ReadonlyMap<string, ClientRuntime>,
		options?: { readOnly?: boolean },
	): boolean {
		const ownerRt = runtimes.get(ownerId);
		// 兼容客户端传稳定 sessionId（UUID）而非持有方局部 convId（如 c-2）：先在持有方已打开会话里按 UUID 定位。
		const conv =
			ownerRt?.registry.get(convId) ??
			(ownerRt && !/^c-\d+$/.test(convId)
				? ownerRt.registry.list().find((item) => item.meta.sessionFile?.includes(convId))
				: undefined);
		if (!ownerRt || !conv) return false;
		// 默认可写共享：只有显式要求 readOnly:true（如专门预览）才锁输入。
		const readOnly = options?.readOnly === true;
		const resolvedConvId = conv.id;
		const prev = this.viewers.get(viewerId);
		if (prev && prev.send !== send) this.channels.delete(prev.send);
		const entry: SharedViewerEntry = {
			ownerId,
			conversationId: resolvedConvId,
			readOnly,
			send,
			rev: prev && prev.ownerId === ownerId && prev.conversationId === convId ? prev.rev : 0,
		};
		this.viewers.set(viewerId, entry);
		// 初始帧强制全量：观众手上此时还没有这条对话的基线。
		this.pushEntry(entry, ownerRt, { force: true });
		return true;
	}

	/** 宿主 runtime 被孤儿认领换了 clientId：附着在它上面的观众跟着改键，共享视图不断线。 */
	remapOwner(fromOwnerId: string, toOwnerId: string): void {
		if (fromOwnerId === toOwnerId) return;
		for (const entry of this.viewers.values()) {
			if (entry.ownerId === fromOwnerId) entry.ownerId = toOwnerId;
		}
	}

	/** 解除某个观众的共享视图（客户端切回自己的对话 / 断开时调用）。 */
	close(viewerId: string, runtimes: ReadonlyMap<string, ClientRuntime>): void {
		const entry = this.viewers.get(viewerId);
		if (!this.viewers.delete(viewerId)) return;
		// 基线跟观众走：同一条 `send` 再开一次共享时不能继承上一段的进度。
		if (entry) this.channels.delete(entry.send);
		runtimes.get(viewerId)?.publisher.flush({ forceFull: true });
	}

	cleanupClient(clientId: string, runtimes: ReadonlyMap<string, ClientRuntime>): void {
		const own = this.viewers.get(clientId);
		if (own) this.channels.delete(own.send);
		this.viewers.delete(clientId);
		for (const [viewerId, viewer] of [...this.viewers.entries()]) {
			if (viewer.ownerId === clientId) {
				this.close(viewerId, runtimes);
			}
		}
	}

	target(
		viewerId: string,
		runtimes: ReadonlyMap<string, ClientRuntime>,
	): { conversationId: string; owner: DispatchSession; ownerClientId: string } | undefined {
		const viewer = this.viewers.get(viewerId);
		if (!viewer) return undefined;
		const ownerRt = runtimes.get(viewer.ownerId);
		if (!ownerRt) {
			this.viewers.delete(viewerId);
			return undefined;
		}
		return {
			conversationId: viewer.conversationId,
			owner: ownerRt.handlers(),
			ownerClientId: viewer.ownerId,
		};
	}

	/** 宿主运行时出了一帧快照（或任一状态变更触发 flush）：把附着在它上面的所有观众按各自基线刷新。 */
	refreshOwner(ownerId: string, runtimes: ReadonlyMap<string, ClientRuntime>, options: { force?: boolean } = {}): void {
		if (this.viewers.size === 0) return;
		const ownerRt = runtimes.get(ownerId);
		for (const [viewerId, entry] of [...this.viewers.entries()]) {
			if (entry.ownerId !== ownerId) continue;
			if (!ownerRt || !ownerRt.registry.get(entry.conversationId)) {
				this.viewers.delete(viewerId);
				this.channels.delete(entry.send);
				continue;
			}
			this.pushEntry(entry, ownerRt, options);
		}
	}

	/** 观众重连换了帧出口（同一 clientId 刷新/重连）：把既有共享视图的帧改投新连接并补一帧全量。 */
	rebindSender(viewerId: string, send: FrameSender, runtimes: ReadonlyMap<string, ClientRuntime>): boolean {
		const entry = this.viewers.get(viewerId);
		if (!entry) return false;
		if (entry.send !== send) {
			this.channels.delete(entry.send);
			entry.send = send;
		}
		return this.refreshViewer(viewerId, runtimes, { force: true });
	}

	/** 单推某个观众的当前快照（`get_state` / 控制权交接后立即刷新）。 */
	refreshViewer(
		viewerId: string,
		runtimes: ReadonlyMap<string, ClientRuntime>,
		options: { force?: boolean } = {},
	): boolean {
		const entry = this.viewers.get(viewerId);
		if (!entry) return false;
		const ownerRt = runtimes.get(entry.ownerId);
		if (!ownerRt || !ownerRt.registry.get(entry.conversationId)) return false;
		this.pushEntry(entry, ownerRt, options);
		return true;
	}

	/** 宿主运行时产出的全局帧（如 notice）也发给附着在它上面的所有观众。 */
	broadcastToOwnerViewers(ownerId: string, msg: ServerMessage, exceptViewerId?: string): void {
		for (const [viewerId, entry] of this.viewers) {
			if (entry.ownerId !== ownerId || viewerId === exceptViewerId) continue;
			this.deliverTo(entry, msg);
		}
	}

	/**
	 * 宿主运行时的交互帧（待答问卷 / 工具审批）也转给对应的共享观众：
	 * 观众可像宿主自己的页面一样作答，答案按 owner/global 回到同一个等待方。
	 */
	relayOwnerInteraction(ownerId: string, msg: ServerMessage): void {
		if (
			msg.type !== "tool_approval_pending" &&
			msg.type !== "question_pending" &&
			msg.type !== "tool_approval_resolved" &&
			msg.type !== "question_retracted"
		)
			return;
		const convId = "conversationId" in msg ? (msg.conversationId as string | undefined) : undefined;
		for (const entry of this.viewers.values()) {
			if (entry.ownerId !== ownerId) continue;
			if (convId && entry.conversationId !== convId) continue;
			this.deliverTo(entry, { ...msg, owner: ownerId, global: true });
		}
	}

	/** 向观众推一帧（notice 等非快照帧直接透传）。 */
	sendFrame(viewerId: string, msg: ServerMessage): boolean {
		const entry = this.viewers.get(viewerId);
		if (!entry) return false;
		try {
			return entry.send(msg) !== false;
		} catch {
			return false;
		}
	}

	/**
	 * 轻量控制权交接：把观众升级为可写、其余不动；若当前有活跃运行且允许抢占，先让当前轮中止
	 * （让出写锁），随后观众即可直接发送（发送本身就是等锁/抢占）。
	 */
	async handoff(
		viewerId: string,
		ownerId: string,
		convId: string,
		runtimes: ReadonlyMap<string, ClientRuntime>,
		options: { preempt?: boolean } = {},
	): Promise<boolean> {
		const entry = this.viewers.get(viewerId);
		if (!entry || entry.ownerId !== ownerId || entry.conversationId !== convId) return false;
		entry.readOnly = false;
		const ownerRt = runtimes.get(ownerId);
		const conv = ownerRt?.registry.get(convId);
		if (!ownerRt || !conv) return false;
		if (options.preempt !== false && conv.phase === "running") {
			const opened = ownerRt.options.sessions?.get(convId);
			try {
				await opened?.session.abort?.();
			} catch {}
			// 中止后的结算在喂轮 promise 的 finally 里：最多等一小会儿让相位回收，不把交接卡死。
			await Promise.race([
				ownerRt.turns.whenIdle(convId),
				new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, 3_000);
					timer.unref?.();
				}),
			]);
			ownerRt.publisher.flush({ forceFull: false });
		}
		this.refreshViewer(viewerId, runtimes, { force: true });
		return true;
	}

	private pushEntry(entry: SharedViewerEntry, ownerRt: ClientRuntime, options: { force?: boolean } = {}): void {
		const state = ownerRt.snapshotStateFor(entry.conversationId);
		if (!state) return;
		const conv = ownerRt.registry.get(entry.conversationId);
		const controller = conv?.controller?.holder;
		entry.rev += 1;
		const { messages, ...light } = state;
		const product: SnapshotProduct = buildSnapshotProduct(
			{ ...light, rev: entry.rev, sharedConversation: sharedOf(entry, controller) },
			messages,
		);
		this.channelFor(entry.send).push(product, (message) => this.deliverTo(entry, message), options);
	}

	private channelFor(send: FrameSender): SnapshotChannel {
		let channel = this.channels.get(send);
		if (!channel) {
			channel = new SnapshotChannel();
			this.channels.set(send, channel);
		}
		return channel;
	}

	/** 观众 socket 抛错 / 背压 → 按「没送到」记账，基线不提交，下一帧补全量。 */
	private deliverTo(viewer: SharedViewerEntry, message: ServerMessage): boolean {
		try {
			return viewer.send(message) !== false;
		} catch {
			return false;
		}
	}
}

/** 后台/定时任务发起浏览器页内操作时，优先路由到在线且具备桥接能力的客户端，否则回退无头浏览器。 */
export async function dispatchBackgroundPageCall(
	runtimes: ReadonlyMap<string, ClientRuntime>,
	sockets: ReadonlyMap<string, Set<FrameSender>>,
	req: PageCallRequest,
	signal: { aborted?: boolean },
	headlessPageCall?: (req: PageCallRequest, signal: { aborted?: boolean }) => Promise<PageCallResult>,
): Promise<PageCallResult> {
	for (const [cid, rt] of runtimes) {
		if (isUnattendedClientId(cid)) continue;
		if ((sockets.get(cid)?.size ?? 0) === 0) continue;
		const fn = rt.handlers().pageCall;
		if (!fn) continue;
		// 先以 1.5s 短超时探测在线客户端是否真的具备浏览器桥接能力（避免普通网页无扩展时干等 30s）。
		const probe = await fn(
			req.op === "status"
				? { ...req, timeoutMs: Math.min(req.timeoutMs ?? 1500, 1500) }
				: { op: "status", timeoutMs: 1500 },
			signal,
		);
		if (!probe.ok) continue;
		if (req.op === "status") return probe;
		return fn(req, signal);
	}
	if (headlessPageCall) {
		return headlessPageCall(req, signal);
	}
	return { ok: false, error: "No browser client connected" };
}

export function findScheduledConversationFile(
	runtimes: ReadonlyMap<string, ClientRuntime>,
	ownerId: string,
	convId: string,
): string | undefined {
	const direct = runtimes.get(ownerId)?.registry.get(convId)?.meta.sessionFile;
	if (direct) return direct;
	if (ownerId.startsWith("scheduler:") && !ownerId.startsWith("scheduler:wake-")) {
		const wakeOwner = `scheduler:wake-${ownerId.slice("scheduler:".length)}`;
		return runtimes.get(wakeOwner)?.registry.get(convId)?.meta.sessionFile;
	}
	return undefined;
}

export interface ReleaseScheduledResult {
	status: "idle" | "released" | "running";
	title?: string;
	ownerId?: string;
	conversationId?: string;
}

export function releaseScheduledConversation(
	runtimes: ReadonlyMap<string, ClientRuntime>,
	owner: { clientId: string; isStreaming: boolean; title?: string; conversationId?: string } | null | undefined,
	cleanupRuntime: (clientId: string, runtime: ClientRuntime) => void,
	notifyExternalRunning: () => void,
): ReleaseScheduledResult {
	if (!owner || !owner.clientId.startsWith("scheduler:")) {
		return { status: "idle" };
	}
	if (owner.isStreaming) {
		return {
			status: "running",
			title: owner.title,
			ownerId: owner.clientId,
			conversationId: owner.conversationId,
		};
	}
	const rt = runtimes.get(owner.clientId);
	if (rt) {
		cleanupRuntime(owner.clientId, rt);
		notifyExternalRunning();
	}
	return { status: "released", title: owner.title };
}

export function disposeAllCoreResources(state: {
	recordInterruptedRuns: () => void;
	offlineTimers: Map<string, ReturnType<typeof setTimeout>>;
	offlineSince: Map<string, number>;
	askWaiters: Map<string, unknown>;
	approvalWaiters: Map<string, unknown>;
	runtimes: Map<string, ClientRuntime>;
	claims: { clear: () => void };
	senders: Map<string, FrameSender>;
	sockets: Map<string, Set<FrameSender>>;
	connectFrames: Map<string, () => void>;
	projectSource: { close: () => void };
}): void {
	state.recordInterruptedRuns();
	for (const timer of state.offlineTimers.values()) clearTimeout(timer);
	state.offlineTimers.clear();
	state.offlineSince.clear();
	state.askWaiters.clear();
	state.approvalWaiters.clear();
	for (const runtime of state.runtimes.values()) runtime.dispose();
	state.runtimes.clear();
	state.claims.clear();
	state.senders.clear();
	state.sockets.clear();
	state.connectFrames.clear();
	state.projectSource.close();
}
