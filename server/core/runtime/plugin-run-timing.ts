import type { PluginRunEvent } from "./contracts/plugin.js";

/**
 * 一轮的结局（`run_end` 带给插件的部分）。
 *
 * 两个引擎（pi / universal）共用同一个判定：**只看最后一条 assistant 消息**。
 * 以前 `run_end` 不带结局，失败轮（正文为空）与「正常但无正文」在插件眼里一模一样，
 * 于是 403 之类的失败被回成了「✅ 任务已完成（无文本输出）」。
 */
export interface PluginRunOutcome {
	stopReason?: string;
	errorMessage?: string;
	isError?: boolean;
}

/** 从消息序列里取这一轮的结局（只看最后一条 assistant）；`aborted` 由引擎自己报（消息里可能没有痕迹）。 */
export function lastAssistantOutcome(
	messages: readonly unknown[] | undefined,
	options?: { aborted?: boolean },
): PluginRunOutcome {
	const list = Array.isArray(messages) ? messages : [];
	for (let i = list.length - 1; i >= 0; i--) {
		const m = list[i] as { role?: unknown; author?: unknown; stopReason?: unknown; errorMessage?: unknown } | undefined;
		if (!m || (m.role !== "assistant" && m.author !== "assistant")) continue;
		const stopReason = typeof m.stopReason === "string" && m.stopReason ? m.stopReason : undefined;
		const errorMessage =
			typeof m.errorMessage === "string" && m.errorMessage.trim() ? m.errorMessage.trim() : undefined;
		const failed = stopReason === "error" || Boolean(errorMessage);
		const outcome: PluginRunOutcome = {
			...(stopReason ? { stopReason } : {}),
			...(errorMessage ? { errorMessage } : {}),
			...(failed ? { isError: true } : {}),
		};
		// 消息里没留下任何结局痕迹（universal 引擎的正常收尾就是这种）时，才拿引擎自己报的中止补上。
		if (!stopReason && !errorMessage) return options?.aborted ? { stopReason: "aborted" } : {};
		return outcome;
	}
	return options?.aborted ? { stopReason: "aborted" } : {};
}

/** 从消息序列里取最后一条 assistant 的正文（工具调用 / 错误空正文都按空串处理）。 */
export function lastAssistantText(messages: readonly unknown[] | undefined): string {
	const list = Array.isArray(messages) ? messages : [];
	for (let i = list.length - 1; i >= 0; i--) {
		const m = list[i] as { role?: unknown; author?: unknown; content?: unknown; stopReason?: unknown } | undefined;
		if (!m || (m.role !== "assistant" && m.author !== "assistant")) continue;
		if (m.stopReason === "toolUse") return "";
		const content = m.content;
		if (typeof content === "string") return content.trim();
		if (!Array.isArray(content)) return "";
		const hasToolCall = content.some((block) => {
			if (!block || typeof block !== "object") return false;
			const t = (block as { type?: unknown }).type;
			return t === "toolCall" || t === "tool_use" || t === "function_call";
		});
		if (hasToolCall) return "";
		return content
			.map((block) => {
				if (typeof block === "string") return block;
				if (!block || typeof block !== "object") return "";
				const b = block as { type?: unknown; text?: unknown };
				return b.type === "text" ? String(b.text ?? "") : "";
			})
			.filter(Boolean)
			.join("\n")
			.trim();
	}
	return "";
}

export interface PluginTurnIdentity {
	conversationId: string;
	clientId?: string;
	sessionId?: string;
	sessionFile?: string;
}

/**
 * 一次模型请求的首包计时器。
 *
 * turn_start -> 首个 assistant 增量 -> turn_end 是各引擎统一的插件语义；
 * 首包只记一次，结束/清理后迟到增量不会借到下一轮。
 */
export class PluginTurnTimer {
	private startedAt: number | null = null;
	private active = false;

	constructor(
		private readonly emit: (event: PluginRunEvent) => void,
		private readonly identity: PluginTurnIdentity,
	) {}

	get isActive(): boolean {
		return this.active;
	}

	setSessionId(sessionId?: string): void {
		this.identity.sessionId = sessionId;
	}

	start(at = Date.now()): void {
		this.active = true;
		this.startedAt = at;
		this.emit({ ...this.identity, type: "turn_start", at });
	}

	first(at = Date.now()): void {
		if (!this.active || this.startedAt === null) return;
		const startedAt = this.startedAt;
		this.startedAt = null;
		this.emit({
			...this.identity,
			type: "turn_first_token",
			at,
			durationMs: Math.max(1, at - startedAt),
		});
	}

	end(at = Date.now()): void {
		if (!this.active) return;
		this.active = false;
		this.startedAt = null;
		this.emit({ ...this.identity, type: "turn_end", at });
	}

	clear(): void {
		this.active = false;
		this.startedAt = null;
	}
}
