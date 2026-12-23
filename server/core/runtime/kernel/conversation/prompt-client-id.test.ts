import { describe, expect, it } from "vitest";
import { Conversation } from "./conversation.js";
import { ConversationQueues } from "./queues.js";

describe("issue #1229: prompt clientId reaches the transcript", () => {
	it("SDK 消费队列条目时按 FIFO 登记投递（同文本不串号）", () => {
		const queues = new ConversationQueues();
		queues.enqueue("steer", "同一句", { clientId: "c1" });
		queues.enqueue("steer", "同一句", { clientId: "c2" });

		queues.reconcile("steer", ["同一句"]);
		expect(queues.takeDelivery()?.clientId).toBe("c1");

		queues.reconcile("steer", []);
		expect(queues.takeDelivery()?.clientId).toBe("c2");
		expect(queues.takeDelivery()).toBeUndefined();
	});

	it("队列重写（clearQueue + 重投）不算投递", () => {
		const queues = new ConversationQueues();
		queues.enqueue("steer", "a", { clientId: "c1" });
		queues.beginRewrite();
		queues.reconcile("steer", []);
		queues.replace("steer", [{ id: "keep", clientId: "c1", text: "a" }]);
		queues.endRewrite();
		expect(queues.takeDelivery()).toBeUndefined();
	});

	it("投影只给新 user 消息认领幂等键，历史消息与已缓存 id 都不重复消费", () => {
		const conv = new Conversation({ id: "conv-1", clientId: "owner", cwd: "/repo", kind: "user", createdAt: 1 });
		conv.beginPromptProjection(["u-old"]);
		expect(conv.claimPromptClientId("u-old")).toBeUndefined();

		conv.queues.noteDelivery("cli-new");
		expect(conv.claimPromptClientId("u-new")).toBe("cli-new");
		// 重复投影同一 id 不能吃掉下一条投递。
		expect(conv.claimPromptClientId("u-new")).toBe("cli-new");
		conv.queues.noteDelivery("cli-next");
		expect(conv.claimPromptClientId("u-next")).toBe("cli-next");
	});
});
