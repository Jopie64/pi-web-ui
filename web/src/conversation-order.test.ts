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
});
