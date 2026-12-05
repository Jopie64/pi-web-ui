/**
 * 思考档位词表（单源）：由弱到强，模型支持集只是它的子集。
 *
 * 曾经有 12 处各写一遍数组（driver 默认值、「凭支持集收窄」的顺序、durable 模型目录、
 * 群组路由校验、斜杠命令回退…）。加/改名一个档位时漏改任何一处，就会出现
 * 「UI 里有这个档位、驱动查 indexOf 得 -1 于是静默降成 off」这种错位。
 *
 * 纯常量 + 纯函数：不 import 任何模块。
 */

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}
