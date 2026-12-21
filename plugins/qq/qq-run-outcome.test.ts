/**
 * QQ 插件的「回什么」与「记住了什么」两条回归：
 * 1. 失败轮（模型 403 之类）不能回成「✅ 任务已完成（无文本输出）」——`run_end` 带结局后照实报失败；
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

describe("QQ run_end 结局", () => {
	it("失败轮回复失败原因，绝不回「任务已完成」", async () => {
		const { bridge, reply } = makeBridge();
		await bridge.driveAuthor("peer-1", "你好", TARGET);
		const identity = await bridge.lastDispatch;
		expect(identity?.runId).toBe("pr-1");

		await bridge.handleRunEvent({
			type: "run_end",
			conversationId: "c-1",
			clientId: "plugin:qq:qq-x",
			sessionId: "/tmp/sessions/qq.jsonl",
			runId: "pr-1",
			at: Date.now(),
			stopReason: "error",
			errorMessage: "403: model is not one of the models ticked",
			isError: true,
		});

		const texts = reply.mock.calls.map((call: any[]) => String(call[1]));
		const final = texts.at(-1) ?? "";
		expect(final).toContain("任务执行失败");
		expect(final).toContain("403: model is not one of the models ticked");
		expect(final).not.toContain("任务已完成");
	});

	it("正常但无正文才回「任务已完成（无文本输出）」", async () => {
		const { bridge, reply } = makeBridge();
		await bridge.driveAuthor("peer-1", "你好", TARGET);
		await bridge.handleRunEvent({
			type: "run_end",
			conversationId: "c-1",
			clientId: "plugin:qq:qq-x",
			sessionId: "/tmp/sessions/qq.jsonl",
			runId: "pr-1",
			at: Date.now(),
			stopReason: "stop",
		});
		expect(String(reply.mock.calls.at(-1)?.[1])).toBe("✅ 任务已完成（无文本输出）。");
	});

	it("中止轮回「任务已停止」", async () => {
		const { bridge, reply } = makeBridge();
		await bridge.driveAuthor("peer-1", "你好", TARGET);
		await bridge.handleRunEvent({
			type: "run_end",
			conversationId: "c-1",
			clientId: "plugin:qq:qq-x",
			sessionId: "/tmp/sessions/qq.jsonl",
			runId: "pr-1",
			at: Date.now(),
			stopReason: "aborted",
		});
		expect(String(reply.mock.calls.at(-1)?.[1])).toBe("⏹️ 任务已停止。");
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
