/**
 * 「宿主要告诉模型的当前事实」的**唯一投递点**（#1190）。
 *
 * 为什么在这里而不在适配器的 `context` 钩子：事实必须**持久**、位置**唯一**（见
 * `contracts/turn-context.ts` 的不变量）。`context` 钩子拿到的是单次请求的临时投影，往里追加
 * 等于让下一请求的前缀对不上——Anthropic 通道把 `cache_control` 打在最后一条消息上，那一段
 * 就是每轮必失效的最深断点。
 *
 * 两个分支只差「引擎能不能追加旁注」：
 * - 能（pi SDK 会话有 `sendCustomMessage`）：投一条 `display: false` 的旁注，`deliverAs: "nextTurn"`
 *   让它在**本轮用户消息之后**落进转录（见 SDK `_prepareRun` 对 pending nextTurn 的拼装位置），
 *   缓存前缀因此成立。
 * - 不能（ACP / claude / codex 等）：拼进用户消息正文（历史口径 `universal-session.ts` 一直是这么做的）。
 *
 * 顺序陷阱：投放必须在**喂轮之前且同步发生**（第一个 `await` 之前入队），晚一步就漏这一轮 ——
 * 旁注会排到下一次 `prompt()` 才被消费。`TurnRunner.start()` 已按此顺序调用本函数。
 */
import type { TurnContextNote } from "../../contracts/turn-context.js";
import type { TurnCapableSession, TurnInput } from "../../contracts/session.js";

/** 旁注的 `customType`：前端不认它（`display: false` 也不出帧），只作为转录里的可辨认标记。 */
export const TURN_CONTEXT_CUSTOM_TYPE = "turn-context";

/** 这条会话能不能把旁注追加进转录（只有 SDK 系会话能）。 */
function canAppendNote(session: TurnCapableSession): boolean {
	return typeof session.sendCustomMessage === "function";
}

/**
 * 投递一条事实。**同步开始**（不等 resolve）：`deliverAs: "nextTurn"` 的入队是同步的，
 * 返回的 promise 只代表「写进去了」，调用方不得 `await` 它再喂轮（会把顺序挪到下一轮之后）。
 */
export function deliverTurnContextNote(session: TurnCapableSession, note: TurnContextNote): void {
	if (!canAppendNote(session)) return;
	const send = session.sendCustomMessage;
	if (typeof send !== "function") return;
	void Promise.resolve(
		send.call(
			session,
			{
				customType: TURN_CONTEXT_CUSTOM_TYPE,
				content: [{ type: "text", text: note.text }],
				// 不进界面：这是上下文，不是对话内容。
				display: false,
			},
			{ deliverAs: "nextTurn" },
		),
	).catch(() => {
		// 事实是锦上添花：投不进去也不能把这一轮拖下水（与旧 `context` 钩子的 fail-open 同口径）。
	});
}

/**
 * 引擎不能追加旁注时的形态：把事实拼进用户正文（段末，空行分隔）。
 *
 * 这是 ACP 唯一可用的物理形态，也是它历史上一直的形状 —— 正文落进引擎自己的转录，
 * 前缀同样成立。**不要**因为 pi 分支而删掉它。
 */
export function withTurnContext(text: string, note: TurnContextNote | undefined): string {
	if (!note) return text;
	return `${text}\n\n${note.text}`;
}

/**
 * 喂轮的唯一入口：按会话能力选形态投递事实，并把该喂的载荷原样交回给 `feedTurn`。
 *
 * - 能追加旁注：投旁注（同步入队，先于喂轮）→ 输入原样；
 * - 不能：把事实拼进正文 → 返回改过的输入。
 *
 * 为什么把「选形态」和「喂轮」放在同一步：两者一旦分开，调用方就可能只做一半
 * （投了事实却没喂轮，或喂了轮却把事实丢在下一个请求里）——那正是 #1190 的形状。
 */
export function attachTurnContext(
	session: TurnCapableSession,
	input: string | TurnInput,
	note: TurnContextNote | undefined,
): string | TurnInput {
	if (!note) return input;
	if (canAppendNote(session)) {
		deliverTurnContextNote(session, note);
		return input;
	}
	if (typeof input === "string") return withTurnContext(input, note);
	return { ...input, text: withTurnContext(input.text, note) };
}
