import { describe, expect, it } from "vitest";
import { DEFAULT_UNIVERSAL_CAPABILITIES } from "../engine-capabilities.js";
import { buildUniversalSnapshotState } from "./snapshot-projection.js";

describe("snapshot-projection", () => {
	it("projects active turn pending tool results, queues, and context usage", () => {
		const state = buildUniversalSnapshotState({
			clientId: "c1",
			cwd: "/tmp/proj",
			rev: 4,
			version: 9,
			conversation: {
				id: "conv-1",
				title: "Test",
				createdAt: 1,
				updatedAt: 2,
				messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 } as any],
				stats: {
					tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, total: 150 },
					cost: 0.01,
					contextUsage: { tokens: 500, contextWindow: 1000, percent: 50, contextWindowSource: "discovered" },
				},
			} as any,
			activeTurn: {
				streamingMessage: { id: "m2", role: "assistant", content: [], timestamp: 2 } as any,
				pendingToolResults: [{ id: "tr1", role: "toolResult", content: [], timestamp: 3 } as any],
				steeringQueue: [{ id: "q1", text: "steer" } as any],
				followUpQueue: [],
				compaction: { reason: "auto", startedAt: 100 },
			} as any,
			modelInfo: { id: "m", name: "Model", provider: "p", vision: true },
			contextMeta: { contextWindow: 2000, source: "discovered" },
			thinkingLevel: "medium",
			availableThinkingLevels: ["low", "medium", "high"],
			draft: null,
			engineCapabilities: DEFAULT_UNIVERSAL_CAPABILITIES,
			sandbox: null,
			worktree: null,
			workspaceRoots: ["/tmp/proj"],
			actionSuggestions: null,
			plan: null,
			pendingQuestion: undefined,
			pendingApprovals: [],
			subagentHandoffs: [],
		});

		expect(state.rev).toBe(4);
		expect(state.version).toBe(9);
		expect(state.isStreaming).toBe(true);
		expect(state.messages).toHaveLength(2);
		expect(state.queue.steering).toEqual(["steer"]);
		expect(state.stats?.contextUsage).toEqual({
			tokens: 500,
			contextWindow: 2000,
			percent: 25,
			contextWindowSource: "discovered",
		});
		expect(state.compaction).toEqual({ reason: "auto", startedAt: 100 });
	});
});
