import { describe, expect, it } from "vitest";
import { ConversationOrder, conversationOrderScope } from "./conversation-order.js";

describe("ConversationOrder pinned & sorting", () => {
	it("places pinned conversations before newer unpinned conversations", () => {
		const order = new ConversationOrder();
		const scope = conversationOrderScope("all", "/repo/a");
		const items = [
			{ id: "c1", editedAt: 1000, pinned: false },
			{ id: "c2", editedAt: 3000, pinned: false },
			{ id: "c3", editedAt: 500, pinned: true },
		];
		const sorted = order.sort(scope, items, (item) => item);
		expect(sorted.map((item) => item.id)).toEqual(["c3", "c2", "c1"]);
	});

	it("orders multiple pinned conversations by editedAt / promoted descending", () => {
		const order = new ConversationOrder();
		const scope = conversationOrderScope("all", "/repo/b");
		const items = [
			{ id: "p1", editedAt: 1000, pinned: true },
			{ id: "p2", editedAt: 2000, pinned: true },
			{ id: "u1", editedAt: 9000, pinned: false },
		];
		const sorted = order.sort(scope, items, (item) => item);
		expect(sorted.map((item) => item.id)).toEqual(["p2", "p1", "u1"]);
	});

	it("keeps historical order when opening a conversation without editedAt, and only promotes on prompt", () => {
		const order = new ConversationOrder();
		const scope = conversationOrderScope("all", "/repo/c");
		// 模拟重启后首次打开：先收到无 editedAt 的活动对话（对应旧会话 s1）
		order.observe(scope, [{ id: "conv-1", sessionFile: "/sessions/s1.jsonl" }], false);
		// 随后收到磁盘历史列表（s2 比 s1 更新）
		const history = [
			{ path: "/sessions/s1.jsonl", editedAt: 1000 },
			{ path: "/sessions/s2.jsonl", editedAt: 3000 },
		];
		const sortedBeforePrompt = order.sort(scope, history, (item) => item);
		expect(sortedBeforePrompt.map((item) => item.path)).toEqual(["/sessions/s2.jsonl", "/sessions/s1.jsonl"]);

		// 只有开始对话（promote）时才改变顺序
		order.promote(scope, { id: "conv-1", sessionFile: "/sessions/s1.jsonl" });
		const sortedAfterPrompt = order.sort(scope, history, (item) => item);
		expect(sortedAfterPrompt.map((item) => item.path)).toEqual(["/sessions/s1.jsonl", "/sessions/s2.jsonl"]);
	});
});
