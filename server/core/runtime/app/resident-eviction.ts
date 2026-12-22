/**
 * pi 引擎席位的**驻留自动淘汰**（设计稿 §2.8）：服务端定时跑，超出上限且空闲够久的对话
 * 从内存里放掉（等同手动「关闭对话」：退役、摘出注册表、释放 SDK 会话；**不删盘**）。
 *
 * 判据与淘汰策略单源在 `server/residency.ts`（`pickIdleEvictions` → `ResidencyRegistry.evictIdle`）；
 * 这里只负责：把注册表里的对话算成快照（谁不可淘汰、多久没活动），再把选中的走 `dismiss` 放掉。
 *
 * 保护口径与通用引擎席位（`server/universal/resident-eviction.ts`）对齐，另加 pi 侧的生命周期约束：
 * - 当前激活 / 在跑 / 压缩中 / 排队中有消息 / 消息在飞（`turnInFlight`）；
 * - 置顶（内存 + 磁盘钉子合流）/ 待答提问 / 原生 CLI 会话；
 * - 未落盘草稿 / 一次性子代理（`ephemeral` / `kind: "subagent"`）/ 只读对话；
 * - 有活着的子对话（父对话拆了子行就成孤儿）/ 跨引擎子代理挂靠的父对话 / 审查者模式的常驻执行对话；
 * - 宿主证据（`retainEvidence`）：活着的子代理运行 / 等唤醒订阅 / 在跑后台任务 / 阻塞终端 / 评审 / 向导 / 投递在飞 / 在流。
 */
import type { Conversation, ConversationRegistry } from "../kernel/conversation/index.js";
import type { DisplaceRetainFacts } from "../domains/sessions/retain.js";
import {
	pickIdleEvictions,
	RESIDENT_IDLE_MS,
	RESIDENT_MAX,
	RESIDENT_SWEEP_MS,
	type ResidentSnapshot,
} from "../../../residency.js";
import { sessionKeyOf } from "../../../../shared/session.js";
import type { EngineId } from "../../../../shared/protocol.js";

const PI_ENGINE: EngineId = "pi";

/** 淘汰所需的席位端口（`ClientRuntime` 结构满足它）。 */
export interface PiResidentEvictionHost {
	isDisposed(): boolean;
	readonly registry: ConversationRegistry<Conversation>;
	/** 消息已受理、这一轮还没真正开始（`turnInFlight`）。 */
	isTurnInFlight(id: string): boolean;
	/** 置顶（内存态 + 磁盘钉子合流后的口径）。 */
	isPinned(id: string): boolean;
	hasQuestionOf?(id: string): boolean;
	hasNativeCli?(id: string): boolean;
	/** 跨引擎子代理挂靠的父对话（宿主缓存）。 */
	hasExternalSubagentChild?(id: string): boolean;
	/** 审查者模式的常驻执行对话（`delegateConvId` 指向它）。 */
	isDelegateTarget?(conversation: Conversation): boolean;
	/** 换活动对话时的那份宿主证据（子代理运行 / 等唤醒 / 后台任务 / 终端 / 评审 / 向导 / 投递在飞 / 在流）。 */
	retainEvidence?(conversation: Conversation): Partial<DisplaceRetainFacts>;
	/** 放掉驻留：退役、摘出注册表、释放会话（不删盘）。 */
	dismiss(id: string): Promise<void>;
}

export interface ResidentEvictionOptions {
	maxResident?: number;
	idleMs?: number;
	sweepMs?: number;
	now?: () => number;
}

function evidenceOf(host: PiResidentEvictionHost, conv: Conversation): Partial<DisplaceRetainFacts> {
	try {
		return host.retainEvidence?.(conv) ?? {};
	} catch {
		// 宿主扫描抛错 = 不知道；不能让一次扫盘失败把「不可淘汰」判成「可淘汰」。
		return {};
	}
}

/** 宿主证据里有没有「它正在干活」的事实（缺项 = 不知道 = false）。 */
function hasLiveEvidence(evidence: Partial<DisplaceRetainFacts>): boolean {
	return (
		evidence.hasActiveSubagentRun === true ||
		evidence.hasPendingWake === true ||
		evidence.hasRunningBackgroundTask === true ||
		evidence.reviewing === true ||
		evidence.wizardRunning === true ||
		evidence.promptInFlight === true ||
		evidence.streaming === true ||
		(evidence.openTerminals ?? 0) > 0
	);
}

/** 不可淘汰（缺省全都可淘汰；每一条都只会「多留一会儿」）。 */
function isProtected(host: PiResidentEvictionHost, conv: Conversation, liveChildParents: ReadonlySet<string>): boolean {
	if (host.registry.activeId() === conv.id) return true;
	if (conv.phase === "running" || conv.phase === "retiring") return true;
	if (conv.compaction !== null) return true;
	if (conv.queues.total() > 0) return true;
	if (host.isTurnInFlight(conv.id)) return true;
	if (host.isPinned(conv.id)) return true;
	if (conv.meta.ephemeral === true || conv.meta.readOnly === true) return true;
	if (conv.meta.kind === "subagent") return true;
	if (host.hasQuestionOf?.(conv.id) === true) return true;
	if (host.hasNativeCli?.(conv.id) === true) return true;
	if (liveChildParents.has(conv.id)) return true;
	if (host.hasExternalSubagentChild?.(conv.id) === true) return true;
	if (host.isDelegateTarget?.(conv) === true) return true;
	return hasLiveEvidence(evidenceOf(host, conv));
}

/** 本轮驻留快照：一条对话一行，带上「不可淘汰」与「最近活动时刻」（`meta.lastActiveAt`）。 */
export function piResidentSnapshots(host: PiResidentEvictionHost): ResidentSnapshot[] {
	const conversations = host.registry.list();
	const liveChildParents = new Set<string>();
	for (const conv of conversations) {
		const parentId = conv.meta.parentId;
		if (parentId && conv.phase !== "retired" && host.registry.has(parentId)) liveChildParents.add(parentId);
	}
	return conversations.map((conv) => ({
		key: sessionKeyOf(PI_ENGINE, conv.id),
		// 活跃时间：对话对象被动过（开 / 跑 / 改）的时刻；`lastEditedAt` 只记用户编辑，不能当空闲判定。
		lastActiveAt: conv.meta.lastActiveAt ?? conv.meta.createdAt ?? 0,
		protected: isProtected(host, conv, liveChildParents),
	}));
}

/**
 * 跑一轮淘汰：只放掉内存（`host.dismiss` → 退役 + 摘出注册表 + 释放会话），**不删盘、不动转录**。
 * 返回被放掉的对话 id。没有淘汰时什么都不发帧（`dismiss` 自己出补丁帧）。
 */
export async function sweepPiResidents(
	host: PiResidentEvictionHost,
	options: ResidentEvictionOptions = {},
): Promise<string[]> {
	if (host.isDisposed()) return [];
	const victims = pickIdleEvictions(
		piResidentSnapshots(host),
		options.maxResident ?? RESIDENT_MAX,
		options.idleMs ?? RESIDENT_IDLE_MS,
		options.now?.() ?? Date.now(),
	);
	const evicted: string[] = [];
	for (const key of victims) {
		if (host.isDisposed()) break;
		const conv = host.registry.get(key.id);
		if (!conv || conv.phase === "retired") continue;
		if (host.registry.activeId() === key.id) continue;
		try {
			await host.dismiss(key.id);
			evicted.push(conv.id);
		} catch {
			// 单条放不掉（并发关闭 / 宿主收尾抛错）不该拦住其余淘汰；下一轮巡检自会再看它。
		}
	}
	return evicted;
}

/** 定时巡检（`unref`：不拦进程退出；席位 dispose 后下一次巡检自己停）。返回停止函数（测试用）。 */
export function startPiResidentSweep(host: PiResidentEvictionHost, options: ResidentEvictionOptions = {}): () => void {
	const timer = setInterval(() => {
		if (host.isDisposed()) {
			clearInterval(timer);
			return;
		}
		void sweepPiResidents(host, options).catch(() => {});
	}, options.sweepMs ?? RESIDENT_SWEEP_MS);
	timer.unref?.();
	return () => clearInterval(timer);
}
