/**
 * 通用引擎席位的**驻留自动淘汰**（设计稿 §2.8）：服务端定时跑，超出上限且空闲够久的对话
 * 从内存里放掉（不删盘）——用户不再需要手动关对话来省内存。
 *
 * 判据与淘汰策略单源在 `server/residency.ts`（`pickIdleEvictions` → `ResidencyRegistry.evictIdle`）；
 * 这里只负责：把席位内存里的对话算成快照（谁不可淘汰、多久没活动），再把选中的从内存摘掉。
 */
import type { EngineId } from "../../shared/protocol.js";
import { sessionKeyOf } from "../../shared/session.js";
import {
	pickIdleEvictions,
	RESIDENT_IDLE_MS,
	RESIDENT_MAX,
	RESIDENT_SWEEP_MS,
	type ResidentSnapshot,
} from "../residency.js";
import type { BaseAgentDriver } from "./driver-base.js";
import type { UniversalConversation } from "./universal-types.js";

/** 淘汰所需的席位端口（`UniversalSessionCompositionHost` 结构满足它）。 */
export interface ResidentEvictionHost {
	readonly disposed: boolean;
	readonly engine: EngineId;
	readonly activeConvId: string;
	readonly conversations: Map<string, UniversalConversation>;
	readonly conversationDrivers: Map<string, BaseAgentDriver>;
	readonly driver: BaseAgentDriver;
	readonly questionCreatedAt: Map<string, number>;
	isTurnActive(convId: string): boolean;
	releaseUiBridge(convId: string): void;
	emitConversations(): unknown;
	flushSnapshot(forceFull?: boolean): void;
	refreshSessions(): Promise<void>;
}

export interface ResidentEvictionOptions {
	maxResident?: number;
	idleMs?: number;
	sweepMs?: number;
	now?: () => number;
}

/** 被驻留对话引用的常驻执行对话（`delegateConvId`）：父对话还在就一起留着。 */
function delegateTargetsOf(host: ResidentEvictionHost): Set<string> {
	const out = new Set<string>();
	for (const conv of host.conversations.values()) {
		if (conv.delegateConvId) out.add(conv.delegateConvId);
	}
	return out;
}

/** 本轮驻留快照：当前激活 / 在跑 / 置顶 / 待回答提问 / 未落盘草稿 / 只读原生子会话 不可淘汰。 */
export function residentSnapshots(host: ResidentEvictionHost): ResidentSnapshot[] {
	const delegateTargets = delegateTargetsOf(host);
	const snapshots: ResidentSnapshot[] = [];
	for (const conv of host.conversations.values()) {
		const guards =
			conv.id === host.activeConvId ||
			host.isTurnActive(conv.id) ||
			conv.pinned === true ||
			conv.isEphemeral === true ||
			conv.subagentReadOnly === true ||
			host.questionCreatedAt.has(conv.id) ||
			delegateTargets.has(conv.id);
		snapshots.push({
			key: sessionKeyOf(host.engine, conv.id),
			lastActiveAt: conv.updatedAt ?? conv.createdAt ?? 0,
			protected: guards,
		});
	}
	return snapshots;
}

/**
 * 跑一轮淘汰：只放掉内存（驱动 + UI 桥的会话条目），**不删盘、不动会话 JSON、不删草稿**。
 * 返回被放掉的对话 id（没有淘汰时什么都不发帧）。
 */
export async function sweepUniversalResidents(
	host: ResidentEvictionHost,
	options: ResidentEvictionOptions = {},
): Promise<string[]> {
	if (host.disposed) return [];
	const victims = pickIdleEvictions(
		residentSnapshots(host),
		options.maxResident ?? RESIDENT_MAX,
		options.idleMs ?? RESIDENT_IDLE_MS,
		options.now?.() ?? Date.now(),
	);
	const evicted: string[] = [];
	for (const key of victims) {
		const conv = host.conversations.get(key.id);
		if (!conv || conv.id === host.activeConvId) continue;
		const driver = host.conversationDrivers.get(conv.id);
		if (driver && driver !== host.driver) {
			try {
				void driver.dispose();
			} catch {}
		}
		host.conversationDrivers.delete(conv.id);
		host.conversations.delete(conv.id);
		host.releaseUiBridge(conv.id);
		evicted.push(conv.id);
	}
	if (evicted.length > 0) {
		host.emitConversations();
		host.flushSnapshot();
		void host.refreshSessions();
	}
	return evicted;
}

/** 定时巡检（`unref`：不拦进程退出；席位 dispose 后下一次巡检自己停）。返回停止函数（测试用）。 */
export function startUniversalResidentSweep(
	host: ResidentEvictionHost,
	options: ResidentEvictionOptions = {},
): () => void {
	const timer = setInterval(() => {
		if (host.disposed) {
			clearInterval(timer);
			return;
		}
		void sweepUniversalResidents(host, options).catch(() => {});
	}, options.sweepMs ?? RESIDENT_SWEEP_MS);
	timer.unref?.();
	return () => clearInterval(timer);
}
