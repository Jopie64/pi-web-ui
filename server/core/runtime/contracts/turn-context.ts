/**
 * 「宿主要告诉模型的一段当前事实」的投递契约（单源）。
 *
 * 事实的**内容**归宿主叶子（例如 `claim-files-tool.ts` 的认领简报），**放在哪、什么时候放**只归这里。
 * 为什么必须分开：0.134 把这条简报做成「每次请求临时追加的尾部 system 消息」，前缀在下一请求里
 * 无法复现，Anthropic 的最深缓存断点（打在本条最后一条消息上）每轮全量失效（#1190 网关实测
 * `cache_read` 恒为提示词+工具那一段）。位置策略一旦能被某个适配器随手决定，这类退化就无法被检查。
 *
 * 不变量（**任何注入都必须满足**）：
 * 1. **持久**：投出去的事实要落进转录（旁注 / 用户正文），下一请求的整段消息序列以本请求为前缀；
 * 2. **位置唯一**：只能在「回合抬头」（本轮用户消息之后、模型开始回答之前）出现，别处不许插；
 * 3. **不重复**：同一 `key`（内容指纹）在同一转录里连投两轮只投一次；`key` 变了才代表事实变了。
 *    但「某一轮没有事实」= 清空记账：同样的文案在事实消失后再出现时算**新的事实**，
 *    必须再说一遍（并行结束再开始、认领释放再被认领，文案可能逐字相同）。
 *
 * 边界：本模块只定义形状与纯判定，不碰 IO、不认识任何引擎。pi 的 `sendCustomMessage`、
 * ACP 的「拼进用户消息」都在 `domains/turns/turn-context.ts` 的兑现函数里。
 */

export interface TurnContextNote {
	/** 内容指纹（`turnContextKey()` 生成）。同 key = 同一份事实，不必再说第二遍。 */
	key: string;
	/** 要给模型看的那段话（纯文本）。 */
	text: string;
}

/** 一段事实的指纹：文本确定 ⇒ 指纹确定（`claimBriefingText` 已保证文案逐字稳定）。 */
export function turnContextKey(text: string): string {
	// 只用于判等，不对外展示；FNV-1a 足够且无需 node:crypto（前端/测试也能直接用）。
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i += 1) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return `ctx-${hash.toString(16)}-${text.length}`;
}

/** 把宿主返回的原话包成契约值；空串 / 纯空白 = 这一轮没有事实要说。 */
export function turnContextNoteOf(text: string | undefined | null): TurnContextNote | undefined {
	const trimmed = typeof text === "string" ? text.trim() : "";
	if (!trimmed) return undefined;
	return { key: turnContextKey(trimmed), text: trimmed };
}

/**
 * 「这一轮要不要再投一次」的唯一判据。
 *
 * `lastKey` 是**这条转录里上一次投出去的事实指纹**（内核按会话内存记账）：第一次（`undefined`）
 * 必投，此后同一份事实不再重复。刻意不做「超过 N 轮重投一遍」——那会让缓存每 N 轮抖一次，
 * 而事实没变时模型也不需要被再提醒一遍。
 */
export function shouldDeliverTurnContext(
	lastKey: string | undefined,
	note: TurnContextNote | undefined,
): note is TurnContextNote {
	return Boolean(note) && note!.key !== lastKey;
}

/**
 * 「这份事实在这条转录里说过没有」的记账（**唯一实现**：内核 `TurnRunner` 与通用引擎
 * `UniversalSession` 共用同一张账，别再各写一份）。
 *
 * 为什么解析与记账分开：先投递、后记账。投出去了但这一轮没被受理（门关 / 退役 / 秒拒）
 * 时，那一份事实模型一个字都没看到，不能被当成说过了 —— 下一次还得再说。
 */
export class TurnContextLedger {
	private readonly lastKeys = new Map<string, string>();

	/**
	 * 这一轮要投的事实（`undefined` = 不必再说）。
	 *
	 * 「这一轮没有事实」= 忘掉上次说过什么：并行结束再开始、认领释放再被认领，文案可能逐字相同，
	 * 但那是**新的事实**；留着旧指纹会把第二次发生当「已经说过了」。
	 */
	noteFor(conversationId: string, text: string | undefined | null): TurnContextNote | undefined {
		const note = turnContextNoteOf(text);
		if (!note) {
			this.lastKeys.delete(conversationId);
			return undefined;
		}
		return shouldDeliverTurnContext(this.lastKeys.get(conversationId), note) ? note : undefined;
	}

	/** 记账点：事实随这一轮一起被受理了 —— 从此它在这条转录里存在，不必再说第二遍。 */
	commit(conversationId: string, note: TurnContextNote | undefined): void {
		if (note) this.lastKeys.set(conversationId, note.key);
	}
}
