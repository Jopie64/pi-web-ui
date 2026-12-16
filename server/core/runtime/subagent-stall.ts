/**
 * 子代理停滞裁定（#1199 下半）：按父代理的连续静默观测判定，不靠后台定时器。
 * 语义：
 * - 只有连续的父侧观测（`get_result` / `wait_all` 轮询切片）才推进计数；单次静默不判停滞；
 * - 连续两次观测都超过配置的无活动窗口 → 返回 `stalled`，调用方把运行以 `failed` 收口；
 * - 活动时间戳刷新（或回到窗口内）或运行已到终态 → 计数清零；
 * - 绝不读取工具参数/输出，只在快照上读 `lastActivityAt` 与终态字段。
 */
export const STALL_ERROR_PREFIX = "stall: no-activity";
export const STALL_SILENT_OBSERVATIONS = 2;
const MAX_TIMESTAMP_MS = 8_640_000_000_000_000;

export interface SubagentStallView {
	streaming?: boolean;
	taskPending?: boolean;
	error?: string;
	canceled?: boolean;
	lastActivityAt?: number;
}

export interface SubagentStallObservation {
	stalled: boolean;
	silent: boolean;
	silentCount: number;
	idleMs?: number;
	reason?: string;
}

export interface SubagentStallTracker {
	observe(
		runId: string,
		snapshot: SubagentStallView,
		opts: { now: number; thresholdMs: number },
	): SubagentStallObservation;
	forget(runId: string): void;
}

interface Tracked {
	silentCount: number;
	firstSeenAt: number;
	lastActivityAt?: number;
}

function isTerminal(snapshot: SubagentStallView): boolean {
	return !snapshot.streaming && (!snapshot.taskPending || !!snapshot.error || !!snapshot.canceled);
}

function isUsableTimestamp(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_TIMESTAMP_MS;
}

export function isStallError(error: unknown): boolean {
	return typeof error === "string" && error.trim().startsWith(STALL_ERROR_PREFIX);
}

export function formatStallReason(idleMs: number, thresholdMs: number, lastActivityAt?: number): string {
	const idleSecs = Math.max(0, Math.round(idleMs / 1000));
	const thresholdSecs = Math.max(0, Math.round(thresholdMs / 1000));
	const since = isUsableTimestamp(lastActivityAt)
		? ` (last activity ${new Date(lastActivityAt).toISOString()})`
		: " (no activity timestamp)";
	return `${STALL_ERROR_PREFIX} for ${idleSecs}s (threshold ${thresholdSecs}s)${since}`;
}

const trackerByHost = new WeakMap<object, SubagentStallTracker>();

/** 同一宿主工具面跨工具定义重建（例如每轮重建 `conversation` 定义）仍共享连续观测计数。 */
export function stallTrackerFor(host: object): SubagentStallTracker {
	let tracker = trackerByHost.get(host);
	if (!tracker) {
		tracker = createSubagentStallTracker();
		trackerByHost.set(host, tracker);
	}
	return tracker;
}

export function createSubagentStallTracker(): SubagentStallTracker {
	const states = new Map<string, Tracked>();
	return {
		observe(runId, snapshot, opts) {
			const existing = states.get(runId);
			if (isTerminal(snapshot) || opts.thresholdMs <= 0) {
				states.delete(runId);
				return { stalled: false, silent: false, silentCount: 0 };
			}
			const activityAt = isUsableTimestamp(snapshot.lastActivityAt) ? snapshot.lastActivityAt : undefined;
			const entry: Tracked = existing ?? {
				silentCount: 0,
				firstSeenAt: opts.now,
				...(activityAt !== undefined ? { lastActivityAt: activityAt } : {}),
			};
			if (activityAt !== undefined) entry.lastActivityAt = activityAt;
			states.set(runId, entry);
			// 没有活动时间戳时，以首次观测时刻为基线；窗口仍按真实经过时间算。
			const baseline = activityAt ?? entry.firstSeenAt;
			const idleMs = Math.max(0, opts.now - baseline);
			if (idleMs <= opts.thresholdMs) {
				entry.silentCount = 0;
				return { stalled: false, silent: false, silentCount: 0, idleMs };
			}
			entry.silentCount += 1;
			const stalled = entry.silentCount >= STALL_SILENT_OBSERVATIONS;
			return {
				stalled,
				silent: true,
				silentCount: entry.silentCount,
				idleMs,
				...(stalled ? { reason: formatStallReason(idleMs, opts.thresholdMs, activityAt) } : {}),
			};
		},
		forget(runId) {
			states.delete(runId);
		},
	};
}
