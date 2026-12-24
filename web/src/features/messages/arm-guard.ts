/**
 * Responsibility: 「重试 / 重问」这类一次点按就发起模型请求的按钮的两段式误触守卫策略。
 * Invariants: 纯函数，不碰 DOM 与时钟；窗口时长由调用方传入，UI 状态在 use-arm-to-fire。
 */

/** 上膛后的确认窗口：超过就当作没上膛，避免「上膛后隔很久再点一下」被当成确认。 */
export const ARM_WINDOW_MS = 3500;

/**
 * 最小上膛间隔。手机端快速连点与布局漂移产生的幽灵点击会落在刚刚出现的「确认」键上，
 * 间隔内的第二次点按一律吞掉（保持上膛，不放行也不解除）。
 */
export const ARM_MIN_MS = 300;

export type ArmDecision = "arm" | "fire" | "ignore";

/** 第一次点按只上膛，窗口内且过了最小间隔的第二次点按才放行。 */
export function armDecision(
	armedAt: number | null,
	now: number,
	windowMs: number = ARM_WINDOW_MS,
	minMs: number = ARM_MIN_MS,
): ArmDecision {
	// 后台标签页的定时器会被节流，自动解除可能迟到：过期只按重新上膛处理，绝不直接放行。
	if (armedAt === null || now - armedAt > windowMs) return "arm";
	if (now - armedAt < minMs) return "ignore";
	return "fire";
}
