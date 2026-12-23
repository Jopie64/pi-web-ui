import { describe, expect, it, vi } from "vitest";
import { QqBotBridge } from "./index.mjs";
import { ReplyTargetStore } from "./reply-targets.mjs";

describe("ReplyTargetStore", () => {
	it("按 msgId 精确命中目标并在未传时回退到当前作用域最新消息", () => {
		const store = new ReplyTargetStore(3);
		store.record("group:g1", { groupOpenid: "g1", msgId: "m1" }, { speaker: "张三" });
		store.record("group:g1", { groupOpenid: "g1", msgId: "m2" }, { speaker: "李四" });

		expect(store.resolve({ msgId: "m1" })?.target.msgId).toBe("m1");
		expect(store.resolve({ msgId: "m2" })?.target.msgId).toBe("m2");
		expect(store.resolve({ scopeKey: "group:g1" })?.target.msgId).toBe("m2");

		// 超出 maxEntries 时淘汰最早的 m1
		store.record("group:g1", { groupOpenid: "g1", msgId: "m3" });
		store.record("group:g1", { groupOpenid: "g1", msgId: "m4" });
		expect(store.resolve({ msgId: "m1" })).not.toBeNull(); // 回退到唯一活跃作用域最新消息 m4
		expect(store.byMsgId.has("m1")).toBe(false);
		expect(store.byMsgId.has("m4")).toBe(true);
	});

	it("记账本轮是否已通过 qq_reply 主动回复，finishRun 后清理", () => {
		const store = new ReplyTargetStore();
		store.beginRun("group:g1", "pr-1");
		expect(store.wasReplied({ scopeKey: "group:g1", runId: "pr-1" })).toBe(false);

		store.markReplied("group:g1");
		expect(store.wasReplied({ scopeKey: "group:g1", runId: "pr-1" })).toBe(true);

		store.finishRun({ scopeKey: "group:g1", runId: "pr-1" });
		expect(store.wasReplied({ scopeKey: "group:g1", runId: "pr-1" })).toBe(false);
	});
});

describe("QQ 群聊多消息插队与主动回复兜底降级", () => {
	const CFG = { allowAllSenders: true, appId: "app-1", useSandbox: false, replyMode: "text" };

	it("生成期间同一人或不同人继续发消息不拦截，直接以插队方式喂进同一会话", async () => {
		const chatCalls: any[] = [];
		const bridge = new QqBotBridge({
			host: {
				chat: vi.fn(async (req: any) => {
					chatCalls.push(req);
					return {
						conversationId: "c-group-1",
						clientId: `plugin:qq:${req.accountId}`,
						sessionId: "/tmp/sessions/qq-group.jsonl",
						runId: "pr-1",
					};
				}),
			},
			getConfig: () => CFG,
		});
		const reply = vi.fn(async (_target: any, _text: string) => {});
		bridge.replyMessage = reply;

		const t1 = { eventType: "GROUP_AT_MESSAGE_CREATE", groupOpenid: "g1", msgId: "msg-1" };
		const t2 = { eventType: "GROUP_AT_MESSAGE_CREATE", groupOpenid: "g1", msgId: "msg-2" };
		const t3 = { eventType: "GROUP_AT_MESSAGE_CREATE", groupOpenid: "g1", msgId: "msg-3" };

		await bridge.driveAuthor("user-a", "【张三 | msg_id:msg-1】你好", t1);
		await bridge.driveAuthor("user-a", "【张三 | msg_id:msg-2】顺便查下天气", t2);
		await bridge.driveAuthor("user-b", "【李四 | msg_id:msg-3】我也问个问题", t3);

		// 没有拒绝提示（不再发「当前会话仍在执行」）
		expect(reply).not.toHaveBeenCalled();
		// 3 条消息全部送到宿主：首条带 delivery，后续两条不覆盖 delivery（直接 steer）
		expect(chatCalls).toHaveLength(3);
		expect(chatCalls[0].delivery).toBeDefined();
		expect(chatCalls[1].delivery).toBeUndefined();
		expect(chatCalls[2].delivery).toBeUndefined();
		// 3 条 msgId 均已登记，可供 qq_reply 分别引用回复
		expect(bridge.replyTargets.resolve({ msgId: "msg-1" })?.target.msgId).toBe("msg-1");
		expect(bridge.replyTargets.resolve({ msgId: "msg-2" })?.target.msgId).toBe("msg-2");
		expect(bridge.replyTargets.resolve({ msgId: "msg-3" })?.target.msgId).toBe("msg-3");
	});

	it("已通过 qq_reply 主动回复后，run_end 不重复发兜底文本；失败时仍报错误", async () => {
		const bridge = new QqBotBridge({
			host: {
				chat: vi.fn(async () => ({
					conversationId: "c-group-1",
					runId: "pr-1",
					sessionId: "/tmp/sessions/qq-group.jsonl",
				})),
			},
			getConfig: () => CFG,
		});
		const reply = vi.fn(async (_target: any, _text: string) => {});
		bridge.replyMessage = reply;

		const t1 = { eventType: "GROUP_AT_MESSAGE_CREATE", groupOpenid: "g1", msgId: "msg-1" };
		await bridge.driveAuthor("user-a", "你好", t1);
		bridge.replyTargets.markReplied("group:g1");

		await bridge.sendDeliveryItem({
			channel: "qq",
			target: t1,
			key: "conv:pr-1:result",
			payload: {
				kind: "result",
				conversationId: "c-group-1",
				runId: "pr-1",
				source: "plugin",
				stage: "final",
				text: "兜底全文",
				stopReason: "stop",
				at: Date.now(),
			},
		});
		expect(reply).not.toHaveBeenCalled();

		// 下一轮失败时仍照实报失败
		await bridge.driveAuthor("user-a", "再来", { ...t1, msgId: "msg-2" });
		bridge.replyTargets.markReplied("group:g1");
		await bridge.sendDeliveryItem({
			channel: "qq",
			target: { ...t1, msgId: "msg-2" },
			key: "conv:pr-1:result",
			payload: {
				kind: "result",
				conversationId: "c-group-1",
				runId: "pr-1",
				source: "plugin",
				stage: "final",
				text: "",
				stopReason: "error",
				errorMessage: "upstream timeout",
				at: Date.now(),
			},
		});
		expect(reply).toHaveBeenCalledTimes(1);
		expect(String(reply.mock.calls[0]?.[1])).toContain("upstream timeout");
	});
});
