/**
 * 会话驻留登记（单源）：谁现在把这条会话装在内存里（驱动 / 租约 / owner）。
 *
 * 设计稿 §2.4 / §2.8：
 * - 驻留与「侧栏画哪一行」无关 —— 一行 = 一个会话，驻留只是行上的一个布尔值；
 * - `heldBy()` 是既有 `isHeldElsewhere` 语义的落点（别处持有 → 本席位不能直接切进去）；
 * - `evictIdle()` 是服务端**自动淘汰**的落点（现状：全库没有任何 idle 淘汰，驻留只能手动关）。
 *
 * 纯内存、无 IO：调用方负责把 `open/close` 接到驱动与资源释放上（P1/P2）。
 */
import { type SessionKey, sessionKeyId } from "../shared/session.js";

export interface ResidencyEntry {
	key: SessionKey;
	/** 持有者（席位 / 客户端标识）；缺省 = 本席位自用、不对外声张。 */
	owner?: string;
	openedAt: number;
	lastActiveAt: number;
}

export interface ResidencyOptions {
	now?: () => number;
}

/** 驻留自动淘汰的默认策略（`evictIdle` 的调用参数）：超上限且空闲够久才放掉（不删盘）。 */
export const RESIDENT_MAX = 12;
export const RESIDENT_IDLE_MS = 15 * 60 * 1000;
export const RESIDENT_SWEEP_MS = 60 * 1000;

export interface ResidentSnapshot {
	key: SessionKey;
	/** 最近活动时刻（缺省 0）。 */
	lastActiveAt: number;
	/** 不可淘汰（当前激活 / 在跑 / 置顶 / 有待回答提问 / 常驻执行对话 …）。 */
	protected: boolean;
}

/**
 * 从当前驻留快照里挑出该淘汰的：把可淘汰的按最近活动灌进 `ResidencyRegistry`，
 * 上限按「全部驻留（含受保护的）」算，再交给 `evictIdle` 裁——淘汰策略只有 `evictIdle` 一处。
 */
export function pickIdleEvictions(
	residents: readonly ResidentSnapshot[],
	maxResident = RESIDENT_MAX,
	idleMs = RESIDENT_IDLE_MS,
	now = Date.now(),
): SessionKey[] {
	const protectedCount = residents.reduce((n, r) => n + (r.protected ? 1 : 0), 0);
	const cap = Math.max(0, maxResident - protectedCount);
	const registry = new ResidencyRegistry({ now: () => now });
	for (const resident of residents) {
		if (resident.protected) continue;
		const entry = registry.open(resident.key);
		entry.lastActiveAt = resident.lastActiveAt;
	}
	return registry.evictIdle(cap, idleMs);
}

export class ResidencyRegistry {
	private readonly entries = new Map<string, ResidencyEntry>();
	private readonly now: () => number;

	constructor(options: ResidencyOptions = {}) {
		this.now = options.now ?? (() => Date.now());
	}

	/** 装入内存（幂等：已在内存只刷新活动时间；`owner` 给了就改归属）。 */
	open(key: SessionKey, owner?: string): ResidencyEntry {
		const id = sessionKeyId(key);
		const at = this.now();
		const existing = this.entries.get(id);
		if (existing) {
			existing.lastActiveAt = at;
			if (owner !== undefined) existing.owner = owner;
			return existing;
		}
		const entry: ResidencyEntry = { key, openedAt: at, lastActiveAt: at, ...(owner !== undefined ? { owner } : {}) };
		this.entries.set(id, entry);
		return entry;
	}

	/** 刷新活动时间（有交互 / 有输出时调；不在内存里就什么都不做）。 */
	touch(key: SessionKey): void {
		const entry = this.entries.get(sessionKeyId(key));
		if (entry) entry.lastActiveAt = this.now();
	}

	/** 放掉驻留（不删盘）。返回是否真的移出。 */
	close(key: SessionKey): boolean {
		return this.entries.delete(sessionKeyId(key));
	}

	has(key: SessionKey): boolean {
		return this.entries.has(sessionKeyId(key));
	}

	/** 持有者（`isHeldElsewhere` 的判据）；不在内存里或没记 owner → `undefined`。 */
	heldBy(key: SessionKey): string | undefined {
		return this.entries.get(sessionKeyId(key))?.owner;
	}

	entry(key: SessionKey): ResidencyEntry | undefined {
		return this.entries.get(sessionKeyId(key));
	}

	/** 按最近活动从新到旧。 */
	list(): ResidencyEntry[] {
		return Array.from(this.entries.values()).sort((a, b) => b.lastActiveAt - a.lastActiveAt);
	}

	/**
	 * 自动淘汰：超过 `maxResident` 条时，从最久没活动的开始放掉（只放空闲超过 `idleMs` 的）。
	 * 返回被放掉的 key（调用方据此释放驱动 / 资源）。
	 */
	evictIdle(maxResident: number, idleMs: number): SessionKey[] {
		const cap = Math.max(0, Math.floor(maxResident));
		if (this.entries.size <= cap) return [];
		const at = this.now();
		const candidates = Array.from(this.entries.values()).sort((a, b) => a.lastActiveAt - b.lastActiveAt);
		const evicted: SessionKey[] = [];
		let size = this.entries.size;
		for (const entry of candidates) {
			if (size <= cap) break;
			if (at - entry.lastActiveAt < idleMs) break;
			this.entries.delete(sessionKeyId(entry.key));
			evicted.push(entry.key);
			size--;
		}
		return evicted;
	}

	clear(): void {
		this.entries.clear();
	}

	size(): number {
		return this.entries.size;
	}
}
