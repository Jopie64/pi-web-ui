import { describe, expect, it } from "vitest";
import { UnifiedSessionIndex } from "./unified-sessions.js";

describe("UnifiedSessionIndex case-insensitive sessionId matching", () => {
	it("marks and clears unread even when sessionId casing differs", () => {
		const index = new UnifiedSessionIndex();
		index.syncEngineSessions("pi", "/repo/app", [
			{
				path: "/sessions/s1.jsonl",
				sessionId: "ABC-123",
				cwd: "/repo/app",
				firstMessage: "Hello",
				messageCount: 2,
				modified: 1000,
			},
		]);

		expect(index.markUnread("abc-123", true, "pi")).toBe(true);
		expect(index.listSessions("/repo/app").sessions[0]?.unread).toBe(true);

		index.syncEngineConversations(
			"pi",
			[
				{
					id: "conv-1",
					title: "Test",
					cwd: "/repo/app",
					messageCount: 2,
					isStreaming: false,
					isSubagent: false,
					sessionId: "abc-123",
				},
			],
			"conv-1",
			true,
		);
		expect(index.listSessions("/repo/app").sessions[0]?.unread).toBeUndefined();
	});

	it("finds running conversation case-insensitively by id or sessionId", () => {
		const index = new UnifiedSessionIndex();
		index.syncEngineConversations(
			"claude",
			[
				{
					id: "UConv-XYZ",
					title: "Test",
					cwd: "/repo/app",
					messageCount: 1,
					isStreaming: true,
					isSubagent: false,
					sessionId: "UConv-XYZ",
				},
			],
			"UConv-XYZ",
			true,
		);

		expect(index.findRunningConversation("uconv-xyz", "claude")?.conv.id).toBe("UConv-XYZ");
	});
});
