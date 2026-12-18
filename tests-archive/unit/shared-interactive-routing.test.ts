import { describe, expect, it, vi } from "vitest";
import { handleInteractiveResponseMessage } from "../../server/dispatch-domain-handlers.js";
import type { DispatchSession } from "../../server/engine-service.js";

describe("shared conversation interactive responses", () => {
	it("routes a global questionnaire answer to its original owner", () => {
		const localAnswer = vi.fn();
		const resolveSharedQuestion = vi.fn(() => true);
		const answers = [{ id: "scope", selected: ["TUI"] }];
		expect(
			handleInteractiveResponseMessage(
				{ type: "question_answer", id: "question-shared", answers },
				{ answerQuestion: localAnswer } as unknown as DispatchSession,
				{ resolveSharedQuestion },
				"browser",
				vi.fn(),
			),
		).toBe(true);
		expect(resolveSharedQuestion).toHaveBeenCalledWith("browser", "question-shared", answers, undefined, undefined);
		expect(localAnswer).not.toHaveBeenCalled();
	});

	it("preserves approval decisions, edited parameters, reasons and scope", () => {
		const localResolve = vi.fn();
		const resolveSharedToolApproval = vi.fn(() => true);
		handleInteractiveResponseMessage(
			{
				type: "tool_approval_response",
				id: "approval-shared",
				decision: "approve",
				editedParams: { command: "pwd" },
				reason: "reviewed",
				scope: "once",
			},
			{ resolveToolApproval: localResolve } as unknown as DispatchSession,
			{ resolveSharedToolApproval },
			"browser",
			vi.fn(),
		);
		expect(resolveSharedToolApproval).toHaveBeenCalledWith(
			"browser",
			"approval-shared",
			"approve",
			{ command: "pwd" },
			"reviewed",
			"once",
		);
		expect(localResolve).not.toHaveBeenCalled();
	});

	it("keeps ordinary local questionnaire handling when no shared request matches", () => {
		const localAnswer = vi.fn();
		const answers = [{ id: "scope", selected: [] }];
		handleInteractiveResponseMessage(
			{ type: "question_answer", id: "local-question", answers, cancelled: true },
			{ answerQuestion: localAnswer } as unknown as DispatchSession,
			{ resolveSharedQuestion: () => false },
			"browser",
			vi.fn(),
		);
		expect(localAnswer).toHaveBeenCalledWith("local-question", answers, true, undefined);
	});

	it("routes global=true question_answer and tool_approval_response directly to the target owner before local cs", () => {
		const localAnswer = vi.fn(() => true);
		const localApproval = vi.fn(() => true);
		const resolveGlobalQuestion = vi.fn(() => true);
		const resolveGlobalToolApproval = vi.fn(() => true);
		const answers = [{ id: "q", selected: ["ok"] }];

		expect(
			handleInteractiveResponseMessage(
				{ type: "question_answer", id: "q-1", owner: "scheduler:1", global: true, answers },
				{ resolveQuestion: localAnswer } as unknown as DispatchSession,
				{ resolveGlobalQuestion },
				"browser",
				vi.fn(),
			),
		).toBe(true);
		expect(resolveGlobalQuestion).toHaveBeenCalledWith("q-1", answers, undefined, undefined, "scheduler:1");
		expect(localAnswer).not.toHaveBeenCalled();

		expect(
			handleInteractiveResponseMessage(
				{ type: "tool_approval_response", id: "appr-1", owner: "scheduler:1", global: true, decision: "approve" },
				{ resolveToolApproval: localApproval } as unknown as DispatchSession,
				{ resolveGlobalToolApproval },
				"browser",
				vi.fn(),
			),
		).toBe(true);
		expect(resolveGlobalToolApproval).toHaveBeenCalledWith(
			"appr-1",
			"approve",
			undefined,
			undefined,
			undefined,
			"scheduler:1",
		);
		expect(localApproval).not.toHaveBeenCalled();
	});

	it("falls back to resolveGlobalToolApproval when local cs does not hold the approval", () => {
		const localApproval = vi.fn(() => false);
		const resolveGlobalToolApproval = vi.fn(() => true);

		expect(
			handleInteractiveResponseMessage(
				{ type: "tool_approval_response", id: "appr-9", decision: "deny", reason: "nope" },
				{ resolveToolApproval: localApproval } as unknown as DispatchSession,
				{ resolveGlobalToolApproval },
				"browser",
				vi.fn(),
			),
		).toBe(true);
		expect(localApproval).toHaveBeenCalled();
		expect(resolveGlobalToolApproval).toHaveBeenCalledWith("appr-9", "deny", undefined, "nope", undefined);
	});

	it("no pending remains (approval canceled/stopped): echoes tool_approval_resolved so stale dialogs self-heal", () => {
		const send = vi.fn();
		expect(
			handleInteractiveResponseMessage(
				{ type: "tool_approval_response", id: "appr-gone", owner: "scheduler:1", global: true, decision: "approve" },
				{ resolveToolApproval: vi.fn(() => false) } as unknown as DispatchSession,
				{ resolveGlobalToolApproval: vi.fn(() => false) },
				"browser",
				send,
			),
		).toBe(true);
		expect(send).toHaveBeenCalledWith({
			type: "tool_approval_resolved",
			id: "appr-gone",
			global: true,
			owner: "scheduler:1",
		});
	});
});
