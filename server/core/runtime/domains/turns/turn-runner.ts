import type { ConversationId } from "../../contracts/ids.js";
import type { ClockPort } from "../../contracts/ports.js";
import type { TurnAgentMessage } from "../../contracts/turns.js";
import type {
	TurnCapableSession,
	TurnEvents,
	TurnInput,
	TurnOutcome,
	TurnPromptDisposition,
	TurnStartOptions,
} from "../../contracts/session.js";
import type { HostTurnContext } from "../../contracts/host-tools.js";
import { shouldDeliverTurnContext, turnContextNoteOf } from "../../contracts/turn-context.js";
import type { TurnContextNote } from "../../contracts/turn-context.js";
import type { Conversation } from "../../kernel/conversation/index.js";
import { lastAssistantError } from "./entries.js";
import { feedSteer, feedTurn, isSessionRetiredError } from "./feed.js";
import { attachTurnContext } from "./turn-context.js";
import { isCompactionRejection, TurnGatedError, turnGateOf } from "./gate.js";

export type TurnDeliveryState = "delivered" | "queued" | "started" | "missed";

export interface TurnDeliveryReceipt {
	state: TurnDeliveryState;
	/** `missed` 时的原因：宿主如实转给用户 / 定时任务，别让它只剩一条 console。 */
	error?: string;
}

export interface TurnDeliverOptions {
	/**
	 * 空闲态**即将开一轮**之前的同步钩子（例如子代理把已收口的 run 重新挂回在跑）。
	 * 只在这一调用真会开一轮时调；投递到别人正在跑的一轮（steer）不会调。
	 */
	onBeforeStart?: () => void;
	/**
	 * 门关（压缩）时唯一的去处：留队，等门开的排空点重投。返回 false = 没接住（回执如实报 `missed`）。
	 * 不传 = 这条调用没有留队能力，门关时同样报 `missed`，绝不装作投进去了。
	 */
	park?(conversationId: string, input: string | TurnInput): boolean;
}

export class TurnRejectedError extends Error {
	readonly code = "turn_rejected" as const;

	constructor(conversationId: ConversationId, reason: string) {
		super(`conversation ${conversationId} rejected the turn: ${reason}`);
		this.name = "TurnRejectedError";
	}
}

export interface TurnRunnerDeps {
	clock: ClockPort;
	events?: TurnEvents;
	/**
	 * 这条对话的「当前事实」来源（宿主现算，例如并行认领简报）：缺省 = 不注入。
	 *
	 * 由回合执行口在**喂轮之前**同步投放（`turn-context.ts`）。为什么门的判据放在这一层而不是
	 * 上层提交面：只有这里同时知道「这次调用真会开一轮」与「会话能不能追加旁注」。放在提交面
	 * 会让「投了事实却没开轮」（门关、被并进别人那一轮）也留下一条过期旁注。
	 */
	turnContextFor?(conversationId: string): HostTurnContext | undefined;
}

/**
 * 回合执行口：相位（kernel 聚合）与喂轮（`feed.ts`）之间唯一的接缝。
 * 只负责相位、streaming 与事件；会话退役与否由喂轮出口判定，其错误（`SessionRetiredError`，
 * 按 name/code 识别）必须原样上抛，让调用方按 code 决定留队重投还是如实报错。
 *
 * 相位是**投递门的真相**（`gate.ts` 只读 `conv`）；SDK 的 `isStreaming` 只用于快照显示。
 * 两者分叉时不做定时对账：SDK 把输入并进它自己那一轮时这里 `release()` 归还相位，
 * 之后的入站全走 SDK 的排队语义——看门狗只会给一个已经能自愈的态再加一条定时器。
 */
export class TurnRunner {
	private readonly streaming = new Set<string>();
	/**
	 * 这一轮是不是被中止的（SDK `agent_settled{aborted}` 是唯一判据）。
	 * 必须单独记：`prompt()` 在被中止时是**正常 resolve** 的，光看喂轮结果会把「用户插话掐断的一轮」
	 * 报成 `done`，子代理就会在仍在跑的时候给父对话发一条「已完成」回执。
	 */
	private readonly abortedRuns = new Set<string>();
	private readonly idleWaiters = new Map<string, Array<() => void>>();
	private readonly activeTools = new Map<string, Set<string>>();
	/**
	 * 每条对话上一次投出去的「当前事实」指纹（`contracts/turn-context.ts`）：同 key 不重复投，
	 * 事实变了才再说一遍。按会话内存记账：会话重开（跟着转录重读）时会重投一次，多花一次
	 * 缓存写入，换来「换会话 / 换引擎后模型不丢事实」，是刻意的取舍。
	 */
	private readonly lastTurnContext = new Map<string, string>();

	constructor(private readonly deps: TurnRunnerDeps) {}

	isStreaming(conversationId: string): boolean {
		return this.streaming.has(conversationId);
	}

	/** 追踪当前正在执行中的工具调用，供插队时区分“纯流式吐字”与“工具执行中”。 */
	trackToolEvent(conversationId: string, event: unknown): void {
		if (!event || typeof event !== "object") return;
		const ev = event as { type?: unknown; toolCallId?: unknown };
		if (ev.type === "tool_execution_start" && typeof ev.toolCallId === "string" && ev.toolCallId) {
			let set = this.activeTools.get(conversationId);
			if (!set) {
				set = new Set<string>();
				this.activeTools.set(conversationId, set);
			}
			set.add(ev.toolCallId);
			return;
		}
		if (ev.type === "tool_execution_end" && typeof ev.toolCallId === "string" && ev.toolCallId) {
			const set = this.activeTools.get(conversationId);
			if (set) {
				set.delete(ev.toolCallId);
				if (set.size === 0) this.activeTools.delete(conversationId);
			}
			return;
		}
		if (ev.type === "agent_settled") {
			// 中止的一轮与正常结束同样是「喂轮 promise 正常 resolve」，差别只在这里。
			if ((ev as { aborted?: unknown }).aborted === true) this.abortedRuns.add(conversationId);
			this.activeTools.delete(conversationId);
			return;
		}
		if (ev.type === "agent_end") {
			this.activeTools.delete(conversationId);
		}
	}

	hasActiveTool(conversationId: string): boolean {
		return (this.activeTools.get(conversationId)?.size ?? 0) > 0;
	}

	/**
	 * 等这个对话正在跑的这一轮真的收尾（相位回到 idle）。`abort()` 之后 SDK 已经是 idle，
	 * 但回合的结算在喂轮 promise 的 `finally` 里：编辑重问要等它落地，否则会撞上「相位还在跑」。
	 */
	whenIdle(conversationId: string): Promise<void> {
		if (!this.streaming.has(conversationId)) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const waiters = this.idleWaiters.get(conversationId) ?? [];
			waiters.push(resolve);
			this.idleWaiters.set(conversationId, waiters);
		});
	}

	async start(
		conv: Conversation,
		session: TurnCapableSession,
		input: string | TurnInput,
		opts?: TurnStartOptions,
	): Promise<TurnOutcome> {
		this.assertAcceptsTurns(conv);
		this.assertGateOpen(conv);
		// 事实只在「这次调用真会开一轮」时算：并入别人正在跑的一轮（steer / followUp）不算开轮，
		// 投出去的旁注会排到下一次 `prompt()`，届时内容早已过期。
		const pending = conv.phase === "running" ? undefined : this.resolveTurnContext(conv, session);
		if (conv.phase === "running") {
			if (!opts?.deliverAs) {
				throw new TurnRejectedError(conv.id, `a turn is already running in phase ${conv.phase}`);
			}
			const clientId = typeof input === "string" ? undefined : input.clientId;
			await feedTurn(session, attachTurnContext(session, input, pending), {
				deliverAs: opts.deliverAs,
				onDisposition: (next) => {
					// 真进了转录（插队/直接跑）才登记；入队的由队列消费时统一登记（#1229）。
					if (next !== "queued") conv.queues.noteDelivery(clientId);
					opts.onDisposition?.(next);
				},
			});
			return "done";
		}
		if (conv.phase !== "idle")
			throw new TurnRejectedError(conv.id, `conversation cannot start a turn in phase ${conv.phase}`);

		const at = this.deps.clock.now();
		conv.beginTurn(at);
		// 新开的这一轮由谁发起，本轮输入控制权就归谁（轮次收尾 `endTurn` 自动释放）。
		const controllerId = typeof input === "string" ? undefined : input.controllerId;
		if (controllerId) conv.claimControl(controllerId, at);
		this.setStreaming(conv.id, true, at);
		let outcome: TurnOutcome = "failed";
		let failure: unknown;
		let finalOutcome: TurnOutcome | undefined;
		let disposition: TurnPromptDisposition | undefined;
		let ownsTurn = true;
		/**
		 * 事实在**喂轮之前**投放（旁注走 SDK 的 nextTurn 队列，必须抢在这一次 `prompt()` 之前），
		 * 但**记账要在这一轮被受理之后**：投出去了、这一轮却没起来（退役 / 门关 / SDK 秒拒）时
		 * 不能说「已经告诉过模型了」——那一份事实模型一个字都没看到，下一次还得再说。
		 *
		 * 受理判据只能取 SDK 的 `onDisposition`（`feedTurn` 的 promise 要等整轮跑完才落定）；
		 * 老适配器不回调时退化成「喂轮返回即受理」。
		 */
		let pendingNote = pending;
		const consumeNote = (): void => {
			if (!pendingNote) return;
			this.claimTurnContext(conv.id, pendingNote);
			pendingNote = undefined;
		};
		try {
			await feedTurn(session, attachTurnContext(session, input, pendingNote), {
				deliverAs: opts?.deliverAs ?? "steer",
				onDisposition: (next) => {
					consumeNote();
					disposition = next;
					if (next !== "queued") conv.queues.noteDelivery(typeof input === "string" ? undefined : input.clientId);
					opts?.onDisposition?.(next);
				},
			});
			consumeNote();
			ownsTurn = disposition !== "queued";
			outcome = "done";
		} catch (error) {
			failure = error;
			throw error;
		} finally {
			// SDK 在准备期间撞上另一轮时只会把输入入队，这一调用不拥有该轮，不能替别人 endTurn。
			// 但也不能就这么走开：`beginTurn` 已经把相位推进到 running，不还回去就是永久的 running
			// （`whenIdle` 再也没有出口，此后一切入站只能 steer）。所以只归还相位，不结算轮次。
			if (ownsTurn) finalOutcome = this.settle(conv, session, outcome, failure);
			else this.release(conv);
		}
		return finalOutcome ?? outcome;
	}

	async steer(
		conv: Conversation,
		session: TurnCapableSession,
		input: string | TurnInput,
		opts?: { onDisposition?(disposition: TurnPromptDisposition): void },
	): Promise<void> {
		this.assertAcceptsTurns(conv);
		this.assertGateOpen(conv);
		if (conv.phase !== "running") {
			throw new TurnRejectedError(conv.id, `steer needs a running turn, phase is ${conv.phase}`);
		}
		const clientId = typeof input === "string" ? undefined : input.clientId;
		await feedSteer(session, input, {
			onDisposition: (next) => {
				if (next !== "queued") conv.queues.noteDelivery(clientId);
				opts?.onDisposition?.(next);
			},
		});
	}

	/**
	 * 这一轮要投的「当前事实」：问宿主端口，取原话后按指纹去重。
	 *
	 * 只做三件事——取原话、包成 `{key,text}`、按指纹去重。文本本身的确定性与语义（哪些算「别人」、
	 * 排序、截断）全在宿主，内核不认识「认领」，也不猜它内容。端口是**唯一**来源：多一个入口
	 * （例如让调用方直接传一段话）就等于多一条没人守的真相。
	 */
	private resolveTurnContext(conv: Conversation, session: TurnCapableSession): TurnContextNote | undefined {
		const port = this.deps.turnContextFor?.(conv.id);
		if (!port) return undefined;
		let text: string | undefined;
		try {
			text = port({ messages: session.messages ?? [] });
		} catch {
			// 事实是锦上添花：算不出来就这一轮不说，别把用户的话挡住。
			return undefined;
		}
		const note = turnContextNoteOf(text);
		if (!note) {
			/**
			 * 「这一轮没有事实」必须**忘掉**上次说过什么：并行结束再开始、认领释放再被认领，
			 * 文案可能逐字相同（`claimBriefingText` 保证确定性），但那是**新的事实**。
			 * 留着旧指纹会把第二次发生当「已经说过了」，模型就永远不知道它又在并行。
			 */
			this.lastTurnContext.delete(conv.id);
			return undefined;
		}
		// 只判「该不该说」，记账留到这一轮真的被受理之后（见 `claimTurnContext`）。
		return shouldDeliverTurnContext(this.lastTurnContext.get(conv.id), note) ? note : undefined;
	}

	/**
	 * 记账点：事实随这一轮一起被受理了 —— 从此它在这条转录里存在，不必再说第二遍。
	 * 与解析分开是刻意的：先投递、后记账，中间任何失败都不会让一份没说出口的事实被当成说过了。
	 */
	private claimTurnContext(conversationId: string, note: TurnContextNote): TurnContextNote {
		this.lastTurnContext.set(conversationId, note.key);
		return note;
	}

	/**
	 * 统一投递口（门态判定 → 留队 / 运行中 steer / 空闲开新一轮），并返回**真实**回执。
	 *
	 * 回执有两种谎都必须堵住：
	 * 1. 门关（压缩）时不碰 SDK——SDK 只会抛 `compaction is in progress`，这一条就真丢了；
	 * 2. 不在「还没进去」时先说 `started`：回执是「进去了吗」，不是「跑完了吗」。受理之后的失败
	 *    （模型 401 / 引擎秒退）属于这一轮自己的事，由 `onTurnSettled` 报——退化成 `missed` 会让
	 *    上层把同一轮再跑一遍（副作用翻倍）。
	 *
	 * 没提供 `park` 的门关同样是 `missed`：宁可让调用方转无头 / 报错，也不假装收下了。
	 */
	async deliver(
		conv: Conversation,
		session: TurnCapableSession,
		input: string | TurnInput,
		opts?: TurnDeliverOptions,
	): Promise<TurnDeliveryReceipt> {
		const gate = turnGateOf(conv);
		if (gate === "closed") return { state: "missed", error: `conversation ${conv.id} is ${conv.phase}` };
		if (gate === "compacting") return this.parkReceipt(conv, input, opts);
		if (conv.phase === "idle") return this.startReceipt(conv, session, input, opts);
		if (conv.phase !== "running") return { state: "missed", error: `conversation ${conv.id} is ${conv.phase}` };

		let disposition: TurnPromptDisposition | undefined;
		try {
			await this.steer(conv, session, input, {
				onDisposition: (next) => {
					disposition = next;
				},
			});
		} catch (error) {
			if (isSessionRetiredError(error)) return { state: "missed", error: messageOf(error) };
			// 门在判定之后关上了（判据与真压缩之间的竞态）：这一条同样没进去，留队重投。
			if (error instanceof TurnGatedError || isCompactionRejection(error)) return this.parkReceipt(conv, input, opts);
			throw error;
		}
		return { state: disposition === "queued" ? "queued" : "delivered" };
	}

	/**
	 * 空闲态投递：等 SDK 报告「这段输入的实际去向」再回执（上一条不变式 2）。
	 *
	 * 这里**不** await 整轮：`start()` 的 promise 要等这一轮跑完，而唤醒方只等受理。所以回执
	 * 由 `onDisposition` / 失败两个出口里的第一个来结算，跑完之后的结局照旧走 `onTurnSettled`。
	 */
	private async startReceipt(
		conv: Conversation,
		session: TurnCapableSession,
		input: string | TurnInput,
		opts?: TurnDeliverOptions,
	): Promise<TurnDeliveryReceipt> {
		opts?.onBeforeStart?.();
		let settle: (receipt: TurnDeliveryReceipt) => void = () => {};
		const receipt = new Promise<TurnDeliveryReceipt>((resolve) => {
			settle = resolve;
		});
		let decided = false;
		const decide = (next: TurnDeliveryReceipt): void => {
			if (decided) return;
			decided = true;
			settle(next);
		};
		void this.start(conv, session, input, {
			onDisposition: () => decide({ state: "started" }),
		}).then(
			() => decide({ state: "started" }),
			(error: unknown) => {
				// 已受理：这一轮成/败由 `onTurnSettled` 报，别让回执退化成 missed（上层会重跑）。
				if (decided) {
					console.error("[core] turn delivered by deliver() failed:", error);
					return;
				}
				if (error instanceof TurnGatedError || isCompactionRejection(error))
					decide(this.parkReceipt(conv, input, opts));
				else decide({ state: "missed", error: messageOf(error) });
			},
		);
		return receipt;
	}

	private parkReceipt(conv: Conversation, input: string | TurnInput, opts?: TurnDeliverOptions): TurnDeliveryReceipt {
		const parked = opts?.park?.(conv.id, input) ?? false;
		if (parked) return { state: "queued" };
		return { state: "missed", error: `conversation ${conv.id} is compacting and no queue accepted the input` };
	}

	/** 以结构化自定义消息开启一轮（如后台任务完成通知），复用统一的相位与 streaming 生命周期。 */
	async startCustom(conv: Conversation, deliver: () => Promise<void>): Promise<TurnOutcome> {
		this.assertAcceptsTurns(conv);
		this.assertGateOpen(conv);
		if (conv.phase !== "idle") throw new TurnRejectedError(conv.id, `a turn is already running in phase ${conv.phase}`);

		const at = this.deps.clock.now();
		conv.beginTurn(at);
		this.setStreaming(conv.id, true, at);
		let outcome: TurnOutcome = "failed";
		let failure: unknown;
		let finalOutcome: TurnOutcome | undefined;
		try {
			await deliver();
			outcome = "done";
		} catch (error) {
			failure = error;
			throw error;
		} finally {
			finalOutcome = this.settle(conv, undefined, outcome, failure);
		}
		return finalOutcome ?? outcome;
	}

	/**
	 * 一轮的最终结论（唯一计算点）：抛异常已经是 failed 就原样保留；正常 resolve 时才看
	 * `abortedRuns` 与最后一条 assistant —— SDK 中止/模型报错时 `prompt()` 都正常 resolve。
	 * 中止优先于报错（中止也可能留下 stopReason=error 的消息）；没有 `messages` 的会话照旧。
	 */
	private finalOutcomeOf(
		conversationId: string,
		session: TurnCapableSession | undefined,
		outcome: TurnOutcome,
		error?: unknown,
	): { outcome: TurnOutcome; error?: unknown } {
		if (outcome !== "done") return error === undefined ? { outcome } : { outcome, error };
		if (this.abortedRuns.has(conversationId)) return { outcome: "aborted" };
		const messages = session?.messages;
		if (!messages) return { outcome: "done" };
		const failure = lastAssistantError(messages as readonly TurnAgentMessage[]);
		return failure === undefined ? { outcome: "done" } : { outcome: "failed", error: failure };
	}

	/** 只把相位还回去：这一轮不归我们（SDK 把输入排进了别人的轮），所以不报 `onTurnSettled`。 */
	private release(conv: Conversation): void {
		const at = this.deps.clock.now();
		this.activeTools.delete(conv.id);
		this.abortedRuns.delete(conv.id);
		if (conv.phase === "running") conv.endTurn(at);
		this.setStreaming(conv.id, false, at);
	}

	private settle(
		conv: Conversation,
		session: TurnCapableSession | undefined,
		outcome: TurnOutcome,
		error?: unknown,
	): TurnOutcome {
		const at = this.deps.clock.now();
		this.activeTools.delete(conv.id);
		const { outcome: final, error: finalError } = this.finalOutcomeOf(conv.id, session, outcome, error);
		// 中止标记跟这一轮走完：下一轮是干净的，不能继承上一轮的「被掐断」。
		this.abortedRuns.delete(conv.id);
		// 相位可能已被退役路径带走（running → retiring）：跳过 endTurn，别让它掩盖原始错误。
		if (conv.phase === "running") conv.endTurn(at);
		this.setStreaming(conv.id, false, at);
		this.deps.events?.onTurnSettled?.(conv.id, final, at, finalError);
		return final;
	}

	private setStreaming(conversationId: ConversationId, streaming: boolean, at: number): void {
		if (streaming) {
			// 新一轮开跑：上一轮留下的中止标记到此为止。
			this.abortedRuns.delete(conversationId);
			this.streaming.add(conversationId);
		} else {
			this.streaming.delete(conversationId);
			const waiters = this.idleWaiters.get(conversationId);
			if (waiters) {
				this.idleWaiters.delete(conversationId);
				for (const resolve of waiters) resolve();
			}
		}
		this.deps.events?.onStreamingChanged?.(conversationId, streaming, at);
	}

	private assertAcceptsTurns(conv: Conversation): void {
		if (!conv.acceptsTurns) throw new TurnRejectedError(conv.id, `phase ${conv.phase} no longer accepts turns`);
	}

	/** 压缩门：门关时**不碰 SDK**。这是唯一判定（`gate.ts`），六个入站口都经过这里。 */
	private assertGateOpen(conv: Conversation): void {
		if (turnGateOf(conv) === "compacting") throw new TurnGatedError(conv.id, conv.compaction?.reason ?? "manual");
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
