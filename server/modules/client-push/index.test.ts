import { WebSocket } from "ws";
import { describe, expect, it } from "vitest";
import { createClientPush, type PushClient } from "./index.js";

function fakeClient(overrides: Partial<PushClient> = {}) {
	const sent: string[] = [];
	const client: PushClient = {
		readyState: WebSocket.OPEN,
		bufferedAmount: 0,
		send: (data: string) => sent.push(data),
		...overrides,
	};
	return { sent, client };
}

describe("client-push", () => {
	it("只发给 OPEN 且未超背压上限的客户端", () => {
		const open = fakeClient();
		const closed = fakeClient({ readyState: WebSocket.CLOSED });
		const backlogged = fakeClient({ bufferedAmount: 101 });
		const push = createClientPush({ clients: () => [open.client, closed.client, backlogged.client], maxBytes: 100 });

		push.notice("warning", "注意", "careful");

		expect(open.sent).toHaveLength(1);
		expect(closed.sent).toHaveLength(0);
		expect(backlogged.sent).toHaveLength(0);
		expect(JSON.parse(open.sent[0] as string)).toEqual({
			type: "notice",
			level: "warning",
			text: "注意",
			textEn: "careful",
		});
	});

	it("单个 socket 发送抛错不连坐其他客户端", () => {
		const bad = fakeClient({
			send: () => {
				throw new Error("socket gone");
			},
		});
		const good = fakeClient();
		const push = createClientPush({ clients: () => [bad.client, good.client], maxBytes: 100 });

		push.schedulerTasks([{ id: "t1" }]);

		expect(good.sent).toHaveLength(1);
		expect(JSON.parse(good.sent[0] as string)).toEqual({ type: "scheduler_tasks", tasks: [{ id: "t1" }] });
	});

	it("通知载荷带未读数", () => {
		const c = fakeClient();
		const push = createClientPush({ clients: () => [c.client], maxBytes: 100 });

		push.notifications({ items: [{ id: "n1" }], unreadCount: 2 });

		expect(JSON.parse(c.sent[0] as string)).toEqual({
			type: "notifications",
			items: [{ id: "n1" }],
			unreadCount: 2,
		});
	});
});
