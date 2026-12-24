import { describe, expect, it } from "vitest";
import { createOptimisticQueueTracker } from "../../../optimistic-queue";
import type { UiState } from "../../../types";
import type { ChatState } from "../types";
import { reduceSnapshots } from "./snapshots";

function ui(id: string, sessionFile = ""): UiState {
	return {
		clientId: "c",
		cwd: "/w",
		sessionId: id,
		...(sessionFile ? { sessionFile } : {}),
		conversationId: id,
		rev: 1,
		messages: [],
		streamingMessage: null,
		isStreaming: false,
		model: null,
		thinkingLevel: "off",
		availableThinkingLevels: [],
		queue: { steering: [], followUp: [] },
		tools: [],
		version: 1,
		piConfigured: true,
		piAgentInstalled: true,
		stats: {
			totalMessages: 0,
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: 0,
			contextUsage: { tokens: null, contextWindow: 0, percent: null },
		},
		pendingQuestion: null,
		bot: null,
	} as UiState;
}

function stateOf(partial: Partial<ChatState> = {}): ChatState {
	return {
		ready: true,
		state: null,
		cachedStates: {},
		cachedStateOrder: [],
		transition: null,
		reaskConversationId: null,
		approval: null,
		approvals: [],
		activeConversationId: "",
		liveOutputs: new Map(),
		toolStatuses: new Map(),
		optimisticQueue: createOptimisticQueueTracker(),
		...partial,
	} as ChatState;
}

describe("reduceSnapshots · 导航目标过滤", () => {
	it("切换会话途中迟到的旧会话快照只回填缓存，不覆盖当前画面", () => {
		const current = ui("a");
		const state = stateOf({
			state: current,
			activeConversationId: "a",
			transition: {
				kind: "session",
				target: "/sessions/b.jsonl",
				progress: 30,
				textKey: "transitionStreamingSession",
				startedAt: 1,
			} as any,
		});
		const stale = ui("old", "/sessions/old.jsonl");
		const next = reduceSnapshots(state, { type: "snapshot", state: stale })!;
		expect(next.state?.conversationId).toBe("a");
		expect(next.activeConversationId).toBe("a");
		expect(next.cachedStates?.old?.conversationId).toBe("old");
	});

	it("目标会话快照正常落地并结束缓存态", () => {
		const state = stateOf({
			state: ui("a"),
			activeConversationId: "a",
			transition: {
				kind: "session",
				target: "/sessions/b.jsonl",
				progress: 60,
				textKey: "transitionStreamingSession",
				startedAt: 1,
			} as any,
		});
		const target = ui("b", "/sessions/b.jsonl");
		const next = reduceSnapshots(state, { type: "snapshot", state: target })!;
		expect(next.state?.conversationId).toBe("b");
		expect(next.activeConversationId).toBe("b");
		expect(next.stateFromCache).toBe(false);
	});
});
