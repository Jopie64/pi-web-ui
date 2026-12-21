/**
 * 跨引擎交接：把当前对话的**任务状态**（不是逐条历史）交给另一个引擎，新建一条目标对话。
 * 源对话保持不动；目标对话带 `handoffFrom`，首轮上下文由 `pendingContextRebuild` 注入简报。
 *
 * 从 universal-session.ts 的巨型类里抽出（同一个文件目录下的协作对象）。
 */
import { buildHandoffBrief, messageText, renderHandoffPrompt } from "../../shared/handoff.js";
import type { PlanStore } from "../core/runtime/domains/goals/plan-store.js";
import type { BaseAgentDriver } from "./driver-base.js";
import type { UniversalSessionStore } from "./session-store.js";
import type { UniversalConversation } from "./universal-types.js";

export interface HandoffHost {
	cwd: () => string;
	engine: () => string;
	driverName: () => string;
	lang: () => "zh" | "en";
	conversations: Map<string, UniversalConversation>;
	store: UniversalSessionStore;
	conversationDriver: (conv: UniversalConversation) => BaseAgentDriver;
	/** 让源引擎压缩当前对话（一次真实的模型调用）。 */
	compactConversation: (conv: UniversalConversation) => Promise<void>;
	planStore: PlanStore;
	createEmptyConversation: (title: string, ephemeral: boolean) => UniversalConversation;
	setActiveConversation: (id: string) => void;
	emitConversations: () => void;
	flushSnapshot: () => void;
	emitNotice: (level: "info" | "warning" | "error", text: string, textEn: string) => void;
}

/**
 * `detailed = true` 时先让模型生成摘要（一次额外调用）；没有摘要器就**失败**，不静默降级。
 */
export async function handoffConversation(
	host: HandoffHost,
	conversationId: string,
	targetEngine: string,
	options: { readonly detailed?: boolean } = {},
): Promise<string | null> {
	const source = host.conversations.get(conversationId) ?? host.store.loadConversation(host.cwd(), conversationId);
	if (!source) return null;
	if (source.engine === targetEngine) {
		host.emitNotice("warning", "目标引擎与当前对话相同，无需交接", "Target engine is the same; nothing to hand off");
		return null;
	}

	let summary: string | undefined;
	if (options.detailed) {
		// 「先生成简报」= 先让源引擎压缩当前对话（一次真实的模型调用），再把压缩摘要带进简报。
		// 不支持手动压缩的引擎明确失败，不假装生成了摘要。
		const canCompact = Boolean(host.conversationDriver(source).handlesNativeSlashCommand?.("compact"));
		if (!canCompact) {
			host.emitNotice(
				"error",
				`${host.driverName()} 引擎不支持手动压缩，无法「先生成简报」；请改用直接交接`,
				`${host.driverName()} does not support manual compaction, so a briefing cannot be generated; use direct handoff`,
			);
			return null;
		}
		try {
			await host.compactConversation(source);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			host.emitNotice("error", `生成交接简报失败：${message}`, `Handoff briefing failed: ${message}`);
			return null;
		}
		const card = [...source.messages].reverse().find((message) => message.role === "compactionSummary");
		summary = card ? messageText(card) : undefined;
	}
	const plan = host.planStore.getPlan(source.id, source.id);
	const brief = buildHandoffBrief({
		conversation: {
			id: source.id,
			title: source.title,
			engine: source.engine ?? host.engine(),
			messages: source.messages,
		},
		...(plan?.steps ? { planSteps: plan.steps.map((step) => ({ text: step.content, status: step.status })) } : {}),
		...(summary ? { summary } : {}),
	});

	const target = host.createEmptyConversation(source.title, false);
	const at = Date.now();
	target.cwd = source.cwd ?? host.cwd();
	target.engine = targetEngine;
	target.handoffFrom = { conversationId: source.id, engine: source.engine ?? host.engine(), at };
	// 简报作为一条卡片消息落库：用户看得见带了什么，首轮上下文由重建机制注入同一条文本。
	target.messages = [
		{
			id: `handoff-${at}`,
			role: "user",
			content: [{ type: "text", text: renderHandoffPrompt(brief, host.lang()) }],
			timestamp: at,
			customType: "handoff",
		},
	];
	target.pendingContextRebuild = true;
	host.conversations.set(target.id, target);
	host.setActiveConversation(target.id);
	if (!target.isEphemeral) await host.store.saveConversation(target.cwd, target);
	host.emitConversations();
	host.flushSnapshot();
	host.emitNotice(
		"info",
		`已交接给 ${targetEngine}（只带简报与最近几轮，原对话保留）`,
		`Handed off to ${targetEngine} (brief + recent turns only; source kept)`,
	);
	return target.id;
}
