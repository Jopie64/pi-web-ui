/**
 * 设备任务状态词表（单源）：hub 侧状态全集、设备可上报子集、终态判定都只在这里定义。
 *
 * 为什么必须一处：relay 校验帧、hub 接收帧、store 判终态原本各抄一份数组。
 * 加一个终态（例如 `canceled`）时漏抄一处，设备的最终结果帧会被当成「Unknown task」丢掉，
 * 任务在 hub 侧永不收尾；`:relay` 里同一函数内还有两份不同的子集（校验 vs 删除在飞记录），
 * 漂移一次就会把非终态帧也当成收尾。
 *
 * 纯常量 + 纯函数：不 import 任何模块（store / relay / hub 都引它，不能成环）。
 */

/** hub 侧全集（排队态只存在于 hub 侧，设备不会上报）。 */
export const TASK_STATUSES = ["queued", "waiting", "running", "completed", "failed", "interrupted"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** 设备可以上报的四种（与 wire 契约 `DeviceTaskEventFrame.status` 同一份）。 */
export const REPORTABLE_TASK_STATUSES = ["running", "completed", "failed", "interrupted"] as const;

/** 终态：到这三种就收尾（记账 / 释放锁 / 唤醒排队 / 允许移出）。 */
export const TERMINAL_TASK_STATUSES = ["completed", "failed", "interrupted"] as const;

export function isTaskStatus(value: unknown): value is TaskStatus {
	return typeof value === "string" && (TASK_STATUSES as readonly string[]).includes(value);
}

export function isReportableTaskStatus(value: unknown): value is (typeof REPORTABLE_TASK_STATUSES)[number] {
	return typeof value === "string" && (REPORTABLE_TASK_STATUSES as readonly string[]).includes(value);
}

export function isTerminalStatus(status: TaskStatus): boolean {
	return (TERMINAL_TASK_STATUSES as readonly string[]).includes(status);
}
