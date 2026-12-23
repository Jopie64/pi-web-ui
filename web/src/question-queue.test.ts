import { describe, expect, it } from "vitest";
import { resolveQuestionQueue } from "./question-queue";
import type { UiPendingQuestion, UiQueuedQuestion } from "./types";

const sampleQuestion = (id: string, conversationId = "conv-1"): UiPendingQuestion => ({
	id,
	conversationId,
	questions: [{ id: "q1", question: "Continue?" }],
});

describe("resolveQuestionQueue", () => {
	it("includes snapshot pendingQuestion in shared conversation even when questionQueue is []", () => {
		const q = sampleQuestion("req-1", "conv-shared");
		const result = resolveQuestionQueue([], q, null, [], "desktop-owner");
		expect(result).toHaveLength(1);
		expect(result[0]).toMatchObject({
			id: "req-1",
			conversationId: "conv-shared",
			owner: "desktop-owner",
			global: true,
			audience: "user",
		});
	});

	it("includes snapshot/live question when questionQueue is [] locally", () => {
		const q = sampleQuestion("req-2", "conv-local");
		const result = resolveQuestionQueue([], q, null, []);
		expect(result).toHaveLength(1);
		expect(result[0]).toMatchObject({
			id: "req-2",
			conversationId: "conv-local",
			audience: "user",
		});
	});

	it("does not duplicate when question is already in questionQueue", () => {
		const q = sampleQuestion("req-3", "conv-1");
		const queued: UiQueuedQuestion[] = [
			{
				...q,
				owner: "local-client",
				createdAt: 12345,
				audience: "user",
			},
		];
		const result = resolveQuestionQueue(queued, q, null, []);
		expect(result).toHaveLength(1);
		expect(result[0].createdAt).toBe(12345);
	});

	it("does not duplicate when question is already in globalQuestions for the same sharedOwner", () => {
		const q = sampleQuestion("req-4", "conv-shared");
		const global: UiPendingQuestion[] = [
			{
				...q,
				owner: "desktop-owner",
				global: true,
				createdAt: 67890,
			},
		];
		const result = resolveQuestionQueue([], q, null, global, "desktop-owner");
		expect(result).toHaveLength(1);
		expect(result[0]).toMatchObject({
			id: "req-4",
			owner: "desktop-owner",
			global: true,
			createdAt: 67890,
		});
	});
});
