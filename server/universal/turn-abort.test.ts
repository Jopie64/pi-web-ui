import { describe, expect, it, vi } from "vitest";
import {
	abortUniversalConversation,
	emitUniversalDelta,
	guardUniversalSink,
	type TurnAbortHost,
} from "./turn-abort.js";

describe("turn-abort", () => {
	it("guards turn-scoped callbacks while allowing connection-scoped subagent callbacks", () => {
		const onDelta = vi.fn();
		const onSubagentMessage = vi.fn();
		const guarded = guardUniversalSink(
			{ onDelta, onSubagentMessage, supportsApproval: true } as any,
			() => false,
			() => true,
		);
		expect((guarded as any).supportsApproval).toBe(true);
		(guarded as any).onDelta("x");
		(guarded as any).onSubagentMessage("sub-1", {});
		expect(onDelta).not.toHaveBeenCalled();
		expect(onSubagentMessage).toHaveBeenCalledTimes(1);
	});

	it("aborts active turn once and increments delta sequence", async () => {
		const abortDriver = vi.fn(async () => {});
		const abortController = new AbortController();
		const turn = {
			conv: { id: "c1", messages: [], updatedAt: 0 },
			streamingMessage: { id: "m1" },
			abortController,
			steeringQueue: [{ text: "s" }],
			followUpQueue: [{ text: "f" }],
			driver: { abort: abortDriver },
		} as any;

		const host: TurnAbortHost = {
			activeTurns: new Map([["c1", turn]]),
			conversationAborts: new Map(),
			deltaSeqByConversation: new Map(),
			store: { saveConversation: vi.fn(async () => {}) } as any,
			getCwd: () => "/tmp",
			getCurrentModel: () => "m",
			flushAssistantStretch: vi.fn(),
			denyPendingApprovals: vi.fn(),
			cancelQuestions: vi.fn(),
			finalizeTurn: vi.fn(),
			emitNotice: vi.fn(),
			emitConversations: vi.fn(),
			flushSnapshot: vi.fn(),
			refreshSessions: vi.fn(async () => {}),
			send: vi.fn(),
		};

		emitUniversalDelta(host, turn, { type: "text_delta", delta: "hi" });
		expect(host.send).toHaveBeenCalledWith(expect.objectContaining({ type: "message_delta", seq: 1 }));

		await abortUniversalConversation(host, "c1");
		expect(abortController.signal.aborted).toBe(true);
		expect(turn.steeringQueue).toHaveLength(0);
		expect(turn.followUpQueue).toHaveLength(0);
		expect(abortDriver).toHaveBeenCalledTimes(1);
	});
});
