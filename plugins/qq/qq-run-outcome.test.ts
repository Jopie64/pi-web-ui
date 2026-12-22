/**
 * QQ 插件的「回什么」与「记住了什么」两条回归：
 * 1. 失败轮（模型 403 之类）不能回成「✅ 任务已完成（无文本输出）」——通用投递信封带结局后照实报失败；
 * 2. `/model default`、`/thinking default` 的清除必须落盘（以前只删内存，重启就回来）。
 */
import { describe, expect, it, vi } from "vitest";
import { QqBotBridge } from "./index.mjs";

const CFG = { allowAllSenders: true, appId: "app-1", useSandbox: false };
const TARGET = { eventType: "C2C_MESSAGE_CREATE", userOpenid: "peer-1" };

function makeBridge() {
	const chat = vi.fn(async (req: any) => ({
		conversationId: "c-1",
		clientId: `plugin:qq:${req.accountId}`,
		sessionId: "/tmp/sessions/qq.jsonl",
		runId: "pr-1",
	}));
	const bridge = new QqBotBridge({ host: { chat }, getConfig: () => CFG });
	const reply = vi.fn(async (_target: any, _text: string) => {});
	bridge.replyMessage = reply;
	return { bridge, chat, reply };
}

function envelope(overrides: Record<string, unknown> = {}) {
	return {
		channel: "qq",
		target: TARGET,
		key: "conv:pr-1:result",
		payload: {
			kind: "result",
			conversationId: "c-1",
			runId: "pr-1",
			source: "plugin",
			stage: "final",
			text: "",
			stopReason: "stop",
			at: Date.now(),
			...overrides,
		},
	};
}

describe("QQ 通用投递结局", () => {
	it("失败轮回复失败原因，绝不回「任务已完成」", async () => {
		const { bridge, reply } = makeBridge();
		await bridge.driveAuthor("peer-1", "你好", TARGET);
		expect((await bridge.lastDispatch)?.runId).toBe("pr-1");
		expect(bridge.pendingRuns.size).toBe(1);

		await bridge.sendDeliveryItem(
			envelope({
				stopReason: "error",
				errorMessage: "403: model is not one of the models ticked",
			}),
		);

		const texts = reply.mock.calls.map((call: any[]) => String(call[1]));
		const final = texts.at(-1) ?? "";
		expect(final).toContain("任务执行失败");
		expect(final).toContain("403: model is not one of the models ticked");
		expect(final).not.toContain("任务已完成");
		expect(bridge.pendingRuns.size).toBe(0);
	});

	it("正常但无正文才回「任务已完成（无文本输出）」", async () => {
		const { bridge, reply } = makeBridge();
		await bridge.driveAuthor("peer-1", "你好", TARGET);
		await bridge.sendDeliveryItem(envelope({ stopReason: "stop" }));
		expect(String(reply.mock.calls.at(-1)?.[1])).toBe("✅ 任务已完成（无文本输出）。");
	});

	it("中止轮回「任务已停止」", async () => {
		const { bridge, reply } = makeBridge();
		await bridge.driveAuthor("peer-1", "你好", TARGET);
		await bridge.sendDeliveryItem(envelope({ stopReason: "aborted" }));
		expect(String(reply.mock.calls.at(-1)?.[1])).toBe("⏹️ 任务已停止。");
	});

	it("起轮时把渠道目标与过程策略交给宿主投递编排层", async () => {
		const { bridge, chat } = makeBridge();
		await bridge.driveAuthor("peer-1", "你好", TARGET);
		const req = chat.mock.calls[0]?.[0];
		expect(req?.delivery).toMatchObject({
			channel: "qq",
			target: { userOpenid: "peer-1" },
			followSession: true,
			progress: { mode: "milestones" },
		});
		expect(req?.delivery?.progress?.heartbeatMs).toBeGreaterThanOrEqual(15000);
	});
});

describe("QQ 被动回复 msg_seq 与过程消息", () => {
	it("同一 msg_id 下工具进度不外发，心跳与最终答复共用递增 msg_seq（终稿不被 QQ 去重丢弃）", async () => {
		const sent: any[] = [];
		const bridge = new QqBotBridge({
			host: {
				chat: vi.fn(async () => ({ conversationId: "c-1", runId: "pr-1" })),
				delivery: {
					send: vi.fn(async (req: any) => {
						sent.push(req);
						return { status: "sent" };
					}),
				},
			},
			getConfig: () => ({ allowAllSenders: true, appId: "app-1", useSandbox: false, replyMode: "text" }),
		});
		const target = { eventType: "GROUP_MESSAGE_CREATE", groupOpenid: "group-1", msgId: "msg-1" };
		const payloadBase = { conversationId: "c-1", runId: "pr-1", source: "plugin", at: Date.now() };

		// 工具阶段进度：QQ 不支持编辑消息，不再发「正在使用工具」免得刷屏也不吃 msg_seq。
		await bridge.sendDeliveryItem({
			channel: "qq",
			target: { ...target },
			key: "progress:tool:1",
			payload: { ...payloadBase, kind: "progress", stage: "tool", text: "🔧 正在使用工具：grep、bash" },
		});
		expect(sent).toHaveLength(0);

		await bridge.sendDeliveryItem({
			channel: "qq",
			target: { ...target },
			key: "progress:heartbeat",
			payload: { ...payloadBase, kind: "progress", stage: "heartbeat", text: "⏳ 任务仍在执行中…" },
		});
		await bridge.sendDeliveryItem({
			channel: "qq",
			target: { ...target },
			key: "result",
			payload: { ...payloadBase, kind: "result", stage: "final", text: "这是最终答复", stopReason: "stop" },
		});

		expect(sent.map((r) => r.payload.msg_seq)).toEqual([1, 2]);
		expect(sent.map((r) => r.payload.msg_id)).toEqual(["msg-1", "msg-1"]);
		expect(sent[1].payload.content).toContain("这是最终答复");
	});

	it("同一 msg_id 的结果分多块发送时 msg_seq 严格递增", async () => {
		const sent: any[] = [];
		const bridge = new QqBotBridge({
			host: {
				chat: vi.fn(async () => ({ conversationId: "c-1", runId: "pr-1" })),
				delivery: {
					send: vi.fn(async (req: any) => {
						sent.push(req);
						return { status: "sent" };
					}),
				},
			},
			getConfig: () => ({ allowAllSenders: true, appId: "app-1", useSandbox: false, replyMode: "text" }),
		});
		const target = { eventType: "C2C_MESSAGE_CREATE", userOpenid: "u1", msgId: "msg-2" };
		const longText = "段落\n\n".repeat(900) + "最后一句";
		await bridge.sendDeliveryItem({
			channel: "qq",
			target: { ...target },
			key: "result",
			payload: {
				kind: "result",
				conversationId: "c-1",
				runId: "pr-1",
				source: "plugin",
				stage: "final",
				text: longText,
				stopReason: "stop",
				at: Date.now(),
			},
		});
		expect(sent.length).toBeGreaterThan(1);
		expect(sent.map((r) => r.payload.msg_seq)).toEqual([...sent.keys()].map((i) => i + 1));
	});
});

describe("QQ /new 立刻建会话", () => {
	it("调用宿主 newChat 并记住新 sessionId / 活跃会话，不等下一条消息懒创建", async () => {
		const newChat = vi.fn(async (req: any) => ({
			conversationId: "c-new",
			clientId: `plugin:qq:${req.accountId}`,
			sessionId: "/tmp/sessions/qq-new.jsonl",
		}));
		const bridge = new QqBotBridge({ host: { chat: vi.fn(), newChat }, getConfig: () => CFG });
		const reply = vi.fn(async (_target: any, _text: string) => {});
		bridge.replyMessage = reply;

		await bridge.handleSlashCommand("/new", { authorId: "peer-1", replyTarget: TARGET, cfg: CFG });

		expect(newChat).toHaveBeenCalledTimes(1);
		expect(newChat.mock.calls[0][0]).toMatchObject({ title: "QQ 私聊 peer-1" });
		expect(newChat.mock.calls[0][0].accountId).toMatch(/^qq_/);
		expect(bridge.convSessionFor("dm:peer-1", CFG)).toBe("/tmp/sessions/qq-new.jsonl");
		expect(bridge.userActiveConvs.get("peer-1")).toBe("c-new");
		expect(reply).toHaveBeenCalledWith(TARGET, expect.stringContaining("已新开一条会话"));
	});
});

describe("QQ 模型/思考档的记忆", () => {
	it("/model default 与 /thinking default 清掉后要落盘", async () => {
		const { bridge } = makeBridge();
		bridge.userModels.set("peer-1", "magpie/auto/flint-40b-free");
		bridge.userThinkingLevels.set("peer-1", "max");
		const save = vi.spyOn(bridge, "scheduleSavePeers");

		await bridge.handleSlashCommand("/model default", { authorId: "peer-1", replyTarget: TARGET, cfg: CFG });
		expect(bridge.userModels.has("peer-1")).toBe(false);
		expect(save).toHaveBeenCalledTimes(1);

		await bridge.handleSlashCommand("/thinking default", { authorId: "peer-1", replyTarget: TARGET, cfg: CFG });
		expect(bridge.userThinkingLevels.has("peer-1")).toBe(false);
		expect(save).toHaveBeenCalledTimes(2);
	});
});
