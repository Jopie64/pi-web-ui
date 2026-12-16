/**
 * 子代理时间参数单源：等待上限（#449/issue cap）与无活动停滞阈值（#1199）。
 * 阈值默认 10 分钟；`KEEL_SUBAGENT_STALL_MS=0` 关闭停滞裁定（只保留活动面展示）。
 */
export const DEFAULT_SUBAGENT_STALL_MS = 10 * 60_000;

export function computeWaitCapMs(watchdogMs?: number): number {
	const customSecs = Number(process.env.KEEL_SUBAGENT_WAIT_CAP_SECONDS);
	if (Number.isFinite(customSecs) && customSecs > 0) {
		return Math.max(Math.floor(customSecs * 1000), 5_000);
	}
	const envWatchdog = Number(process.env.KEEL_TOOL_TIMEOUT_MS);
	const watchdog =
		typeof watchdogMs === "number" && Number.isFinite(watchdogMs) && watchdogMs > 0
			? watchdogMs
			: Number.isFinite(envWatchdog) && envWatchdog > 0
				? envWatchdog
				: 20 * 60_000;
	return Math.max(Math.floor(watchdog * 0.8), 5_000);
}

/** 停滞窗口（毫秒）。非法文本回落默认值；`0`/`off`/`false`/`no` 表示关闭裁定。 */
export function subagentStallThresholdMs(env: NodeJS.ProcessEnv = process.env): number {
	const raw = (env.KEEL_SUBAGENT_STALL_MS ?? "").trim();
	if (!raw) return DEFAULT_SUBAGENT_STALL_MS;
	if (/^(0|off|false|no)$/i.test(raw)) return 0;
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0) return DEFAULT_SUBAGENT_STALL_MS;
	return Math.max(1, Math.floor(value));
}
