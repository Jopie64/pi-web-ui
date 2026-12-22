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

describe("ConversationOrder family rank（族优先级：打开行恒在历史行之上）", () => {
	it("族优先于时间：历史行编辑时间再新也排在打开行之后", () => {
		const order = new ConversationOrder();
		const scope = conversationOrderScope("all", "/repo/family");
		const items = [
			{ id: "history-new", editedAt: 9000, family: 1 },
			{ id: "open-old", editedAt: 1000, family: 0 },
		];
		const sorted = order.sort(scope, items, (item) => item);
		expect(sorted.map((item) => item.id)).toEqual(["open-old", "history-new"]);
	});

	it("族内仍按 pinned → editedAt → promoted → key 排", () => {
		const order = new ConversationOrder();
		const scope = conversationOrderScope("all", "/repo/family-2");
		const items = [
			{ id: "h1", editedAt: 500, family: 1, pinned: false },
			{ id: "h2", editedAt: 900, family: 1, pinned: false },
			{ id: "h3", editedAt: 100, family: 1, pinned: true },
			{ id: "o1", editedAt: 200, family: 0, pinned: false },
			{ id: "o2", editedAt: 300, family: 0, pinned: false },
		];
		const sorted = order.sort(scope, items, (item) => item);
		expect(sorted.map((item) => item.id)).toEqual(["o2", "o1", "h3", "h2", "h1"]);
	});

	it("缺省 family = 0（老调用点行为不变）", () => {
		const order = new ConversationOrder();
		const scope = conversationOrderScope("all", "/repo/family-3");
		const items = [
			{ id: "a", editedAt: 1000 },
			{ id: "b", editedAt: 2000 },
		];
		const sorted = order.sort(scope, items, (item) => item);
		expect(sorted.map((item) => item.id)).toEqual(["b", "a"]);
	});
});
