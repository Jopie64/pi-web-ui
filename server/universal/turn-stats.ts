/**
 * 对话统计与成本：零值统计、上下文占用唯一写法、回合成本结算。
 *
 * 从 universal-session.ts 的巨型类里抽出（同一个文件目录下的协作对象）。
 * 成本口径由引擎自己的 `computeTurnCost` 定，差分基线按对话存。
 */
import { contextUsagePercent, type ContextWindowSource } from "../core/runtime/context-usage-percent.js";
import type { AgentTurnMeta, BaseAgentDriver } from "./driver-base.js";
import type { ModelRegistry } from "./model-registry.js";
import { turnCostOf } from "./turn-cost.js";
import type { UniversalConversation, UniversalConversationStats } from "./universal-types.js";

export interface TurnStatsHost {
	currentModel: () => string;
	agentDir: () => string;
}

export class TurnStats {
	/** 引擎的累计成本读数每对话一条，差分基线也按对话存。 */
	private readonly costBaselines = new Map<string, number>();

	constructor(
		private readonly models: ModelRegistry,
		private readonly host: TurnStatsHost,
	) {}

	/**
	 * 结算一回合的成本（USD）：通用底座里唯一的成本出口。
	 *
	 * 口径由引擎自己的 `computeTurnCost` 定：默认「引擎报什么算什么」（累计读数取差分），
	 * 只报 token 的引擎覆盖它按自家价目表算。差分基线按对话存（引擎的累计读数每对话一条）。
	 */
	settleTurnCost(conv: UniversalConversation, driver: BaseAgentDriver, meta: AgentTurnMeta | undefined): number {
		const input = {
			usage: meta?.usage,
			reading: { usd: meta?.costUSD ?? meta?.usage?.costUSD, basis: meta?.usage?.costBasis },
			spentUSD: conv.stats?.cost ?? 0,
			lastCumulativeUSD: this.costBaselines.get(conv.id),
		};
		// 测试里的假驱动可能没有这个方法（不是真 `BaseAgentDriver`），退回同一份纯函数。
		const compute = typeof driver.computeTurnCost === "function" ? driver.computeTurnCost.bind(driver) : turnCostOf;
		const result = compute(input);
		if (typeof result.lastCumulativeUSD === "number") this.costBaselines.set(conv.id, result.lastCumulativeUSD);
		return result.costUSD;
	}

	/** 对话统计的零值：新建对话 / 回合结束兜底 / 子代理会话共用这一个构造点。 */
	emptyStats(contextWindow = this.resolveCurrentModelContextWindow()): UniversalConversationStats {
		return {
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: 0,
			contextUsage: { tokens: null, contextWindow, percent: null },
		};
	}

	ensureStats(conv: UniversalConversation): UniversalConversationStats {
		conv.stats ??= this.emptyStats();
		return conv.stats;
	}

	/**
	 * 上下文占用的唯一写法：引擎给「已用 / 窗口」，百分比只在这里算。
	 * 回合结束（`finalizeTurn`）与回合进行中（`onUsageUpdate`）走同一支。
	 */
	applyContextUsage(
		conv: UniversalConversation,
		tokens: number | null,
		contextWindow?: number,
		source?: ContextWindowSource,
	): void {
		this.noteRuntimeContextWindow(contextWindow);
		const stats = this.ensureStats(conv);
		const win = contextWindow ?? stats.contextUsage.contextWindow ?? this.resolveCurrentModelContextWindow();
		stats.contextUsage = {
			tokens,
			contextWindow: win,
			percent: contextUsagePercent(tokens, win),
			contextWindowSource:
				source ?? stats.contextUsage.contextWindowSource ?? this.resolveCurrentModelContextMeta().source,
		};
	}

	resolveCurrentModelContextWindow(): number {
		return this.models.resolveContextWindow(this.host.currentModel(), this.host.agentDir());
	}

	private resolveCurrentModelContextMeta(): { contextWindow: number; source: ContextWindowSource } {
		return this.models.resolveContextMeta(this.host.currentModel(), this.host.agentDir());
	}

	/** 记下引擎报的真实窗口（只认引擎给的，不用本地推导值回填，免得自证循环）。 */
	private noteRuntimeContextWindow(contextWindow: number | undefined): void {
		this.models.noteRuntimeContextWindow(this.host.currentModel(), contextWindow);
	}
}
