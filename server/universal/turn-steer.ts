/**
 * 回合中注入（steer）：在模型正在跑的回合里插一条用户消息。
 *
 * 从 universal-session.ts 的巨型类里抽出（同一个文件目录下的协作对象）。
 * 注入是异步的：回来时这一轮可能已经收口，内容仍要落账，但不再开新的流式消息。
 */
import { randomUUID } from "node:crypto";
import type { DiscoveredSkill } from "../skill-discovery.js";
import {
	createAttachmentUiMessages,
	formatPromptWithSkills,
	materializeUploads,
	scanAtMentions,
} from "./universal-attachments.js";
import type { PromptAttachment } from "../../shared/protocol.js";
import type { SteerOutcome } from "./driver-base.js";
import type { UniversalSessionStore } from "./session-store.js";
import type { ActiveUniversalTurn } from "./turn-plan.js";

export interface TurnSteerHost {
	clientId: string;
	dataDir: string;
	activeTurns: Map<string, ActiveUniversalTurn>;
	collectSkills: (cwd: string) => Promise<DiscoveredSkill[]>;
	currentModel: () => string;
	store: UniversalSessionStore;
	clearDraft: (conversationId: string) => void;
	flushAssistantStretch: (turn: ActiveUniversalTurn) => void;
	emitConversations: () => void;
	flushSnapshot: () => void;
}

export async function steerActiveTurn(
	host: TurnSteerHost,
	turn: ActiveUniversalTurn,
	text: string,
	attachments?: PromptAttachment[],
	clientId?: string,
): Promise<boolean> {
	const conv = turn.conv;
	turn.steeringInFlight = true;
	try {
		let finalPrompt: string;
		let effectiveAttachments: ReturnType<typeof materializeUploads>;
		try {
			const availableSkills = await host.collectSkills(turn.cwd);
			if (host.activeTurns.get(conv.id) !== turn) return false;
			// 技能扫描期间如果刚启动了工具，抢占式注入不能再发，否则会掐断该工具。
			if (turn.driver.steerPreempts && turn.pendingToolCalls > 0) return false;
			const scanResult = scanAtMentions(text, turn.cwd, availableSkills, attachments ?? []);
			effectiveAttachments = materializeUploads([...(attachments ?? []), ...scanResult.detectedAttachments], {
				clientId: host.clientId,
				dataDir: host.dataDir,
				maxInlineImageBytes: turn.driver.maxInlineImageBytes,
			});
			finalPrompt = formatPromptWithSkills(text, scanResult.detectedSkills);
		} catch {
			return false;
		}
		let outcome: SteerOutcome;
		try {
			outcome = await turn.driver.steer(finalPrompt, effectiveAttachments);
		} catch {
			return false;
		}
		if (outcome !== "injected") {
			// `unsupported` 已由驱动自己落到能力位上（`getEngineCapabilities().steer === false`），
			// 这里只需让界面立刻知道，不再维护第二份状态。
			if (outcome === "unsupported") host.flushSnapshot();
			return false;
		}
		// 注入是异步的（含 30s RPC 超时）：回来时这一轮可能已经收口。此时**内容不能丢**
		// （引擎已经收下了），但也不能再给它开一条新的流式消息——那会留下一个永远等不到
		// 后续的空消息。判定只影响「要不要开新段」，不影响「要不要落账」。
		const turnStillLive = host.activeTurns.get(conv.id) === turn;

		// Split the assistant stretch at the injection point so the user message
		// lands between what the model said before and after the steer, then start
		// a fresh streaming message for the continuation.
		host.flushAssistantStretch(turn);
		const now = Date.now();
		conv.messages.push({
			id: `u-${now}-${randomUUID().slice(0, 6)}`,
			...(clientId ? { clientId } : {}),
			role: "user",
			content: [{ type: "text", text }],
			timestamp: now,
		});
		if (effectiveAttachments.length > 0) {
			for (const card of createAttachmentUiMessages(effectiveAttachments, now)) conv.messages.push(card);
		}
		conv.updatedAt = now;
		if (!conv.isEphemeral) void host.store.saveConversation(turn.cwd, conv).catch(() => undefined);
		host.clearDraft(conv.id);
		host.emitConversations();
		if (turnStillLive) {
			turn.streamingMessage = {
				id: `a-${now}-${randomUUID().slice(0, 6)}`,
				role: "assistant",
				content: [],
				timestamp: now,
				model: host.currentModel(),
			};
		}
		host.flushSnapshot();
		return true;
	} finally {
		turn.steeringInFlight = false;
	}
}
