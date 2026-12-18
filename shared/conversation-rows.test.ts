import { describe, expect, it } from "vitest";
import { conversationRowKind, isDefaultConversationTitle, withConversationRow } from "./conversation-rows.js";

describe("conversation-rows", () => {
	it("默认标题判定：空白 / 新对话 / New chat 等", () => {
		for (const t of [undefined, "", "   ", "新对话", "New chat", "New Chat", "对话", "Chat"]) {
			expect(isDefaultConversationTitle(t), String(t)).toBe(true);
		}
		expect(isDefaultConversationTitle("修复滚动卡顿")).toBe(false);
	});

	describe("conversationRowKind", () => {
		it("进行中的回合、提问、强制出行都归 open", () => {
			expect(conversationRowKind({ forceOpen: true, hasHistoryRow: true })).toBe("open");
			expect(conversationRowKind({ isStreaming: true })).toBe("open");
			expect(conversationRowKind({ completionPending: true })).toBe("open");
			expect(conversationRowKind({ hasQuestion: true })).toBe("open");
		});

		it("一次性子代理 / 固定 / 临时 / 原生 CLI 自占一行", () => {
			expect(conversationRowKind({ isSubagent: true, hasHistoryRow: true })).toBe("open");
			expect(conversationRowKind({ pinned: true, hasHistoryRow: true })).toBe("open");
			expect(conversationRowKind({ isEphemeral: true })).toBe("open");
			expect(conversationRowKind({ nativeCli: {}, hasHistoryRow: true })).toBe("open");
		});

		it("明确有历史行才归 history；未声明时宁可多一行", () => {
			expect(conversationRowKind({ hasHistoryRow: true })).toBe("history");
			expect(conversationRowKind({})).toBe("open");
		});

		it("parentId 不参与判定（它是树边，不是身份）", () => {
			expect(conversationRowKind({ parentId: "p1", hasHistoryRow: true })).toBe("history");
		});
	});

	it("withConversationRow 不覆盖引擎已经给的行归属", () => {
		type Summary = Parameters<typeof withConversationRow>[0];
		const summary = { id: "c1", title: "t", rowKind: "history" } as unknown as Summary;
		expect(withConversationRow(summary, { isStreaming: true }).rowKind).toBe("history");
		expect(withConversationRow({ id: "c2", title: "t" } as unknown as Summary, { hasHistoryRow: true }).rowKind).toBe(
			"history",
		);
	});
});
