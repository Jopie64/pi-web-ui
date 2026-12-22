import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ConversationDeliveryRouter,
	type ConversationDeliveryRequest,
	normalizeConversationDeliverySpec,
} from "./conversation-delivery.js";

function makeRouter() {
	const sent: Array<{ pluginId: string; req: ConversationDeliveryRequest }> = [];
	const router = new ConversationDeliveryRouter({
		sink: {
			hasChannel: () => true,
			send: (pluginId, req) => {
				sent.push({ pluginId, req });
			},
		},
		now: () => Date.now(),
		log: () => {},
	});
	return { router, sent };
}

const SESSION = "/tmp/sessions/qq-peer.jsonl";

function bind(router: ConversationDeliveryRouter, spec: Record<string, unknown> = {}) {
	router.bindRun({
		pluginId: "qq",
		conversationId: "c-1",
		sessionFile: SESSION,
		clientId: "plugin:qq:acct",
		runId: "pr-1",
		spec: {
			channel: "qq",
			target: { userOpenid: "peer-1" },
			progress: { mode: "milestones", heartbeatMs: 1000, minIntervalMs: 500 },
			...spec,
		},
	});
}

function start(router: ConversationDeliveryRouter, overrides: Record<string, unknown> = {}) {
	router.handleRunEvent({
		type: "run_start",
		conversationId: "c-1",
		sessionFile: SESSION,
		sessionId: SESSION,
		clientId: "plugin:qq:acct",
		at: Date.now(),
		...overrides,
	});
}

function end(router: ConversationDeliveryRouter, overrides: Record<string, unknown> = {}) {
	router.handleRunEvent({
		type: "run_end",
		conversationId: "c-1",
		sessionFile: SESSION,
		sessionId: SESSION,
		clientId: "plugin:qq:acct",
		at: Date.now(),
		stopReason: "stop",
		text: "",
		...overrides,
	});
}

describe("ConversationDeliveryRouter", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(1_000_000);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("milestones：长耗时心跳只发一次，result 清洗内部标记并按 conv:<runId>:result 幂等", () => {
		const { router, sent } = makeRouter();
		bind(router);
		start(router);

		vi.advanceTimersByTime(1000);
		expect(sent).toHaveLength(1);
		expect(sent[0].pluginId).toBe("qq");
		expect(sent[0].req.key).toBe("conv:pr-1:progress:heartbeat");
		expect(sent[0].req.payload).toMatchObject({ kind: "progress", stage: "heartbeat", source: "plugin" });

		vi.advanceTimersByTime(5000);
		expect(sent).toHaveLength(1);

		end(router, { text: "完成 [[rename:新标题]]" });
		const result = sent.at(-1)!;
		expect(result.req.key).toBe("conv:pr-1:result");
		expect(result.req.payload).toMatchObject({
			kind: "result",
			stage: "final",
			text: "完成",
			stopReason: "stop",
			source: "plugin",
			runId: "pr-1",
			conversationId: "c-1",
			sessionFile: SESSION,
		});
		// 重复 run_end 不重复投递
		end(router, { text: "重复" });
		expect(sent.filter((item) => item.req.payload.kind === "result")).toHaveLength(1);
	});

	it("streaming：按 minIntervalMs 节流推送增量正文（尾包补齐）", () => {
		const { router, sent } = makeRouter();
		bind(router, { progress: { mode: "streaming", minIntervalMs: 1000 } });
		start(router);

		router.handleRunEvent({
			type: "message_delta",
			conversationId: "c-1",
			sessionFile: SESSION,
			sessionId: SESSION,
			delta: "a",
			at: Date.now(),
		});
		expect(sent).toHaveLength(1);
		expect(sent[0].req.payload).toMatchObject({ kind: "progress", stage: "delta", text: "a" });

		vi.advanceTimersByTime(200);
		router.handleRunEvent({
			type: "message_delta",
			conversationId: "c-1",
			sessionFile: SESSION,
			sessionId: SESSION,
			delta: "b",
			at: Date.now(),
		});
		expect(sent).toHaveLength(1);

		vi.advanceTimersByTime(800);
		expect(sent).toHaveLength(2);
		expect(sent[1].req.payload).toMatchObject({ kind: "progress", stage: "delta", text: "ab" });
	});

	it("result 结局：error 携带 errorMessage，aborted 保留中止", () => {
		const error = makeRouter();
		bind(error.router);
		start(error.router);
		end(error.router, { stopReason: "error", errorMessage: "403 forbidden", text: "" });
		expect(error.sent.at(-1)?.req.payload).toMatchObject({
			kind: "result",
			stopReason: "error",
			errorMessage: "403 forbidden",
			text: "",
		});

		const aborted = makeRouter();
		bind(aborted.router);
		start(aborted.router);
		end(aborted.router, { stopReason: "aborted", text: "" });
		expect(aborted.sent.at(-1)?.req.payload).toMatchObject({
			kind: "result",
			stopReason: "aborted",
			text: "",
		});
	});

	it("followSession：同一 sessionFile 上其他端（Web）发起的轮次也投递（source=external）", () => {
		const { router, sent } = makeRouter();
		bind(router, { followSession: true });
		start(router);
		end(router, { text: "插件首轮" });
		sent.length = 0;
		router.handleRunEvent({
			type: "run_start",
			conversationId: "c-web",
			sessionFile: SESSION,
			sessionId: SESSION,
			clientId: "browser-1",
			at: Date.now(),
		});
		router.handleRunEvent({
			type: "run_end",
			conversationId: "c-web",
			sessionFile: SESSION,
			sessionId: SESSION,
			clientId: "browser-1",
			at: Date.now(),
			stopReason: "stop",
			text: "来自网页端",
		});
		expect(sent).toHaveLength(1);
		expect(sent[0].req.payload).toMatchObject({
			kind: "result",
			source: "external",
			conversationId: "c-web",
			sessionFile: SESSION,
			text: "来自网页端",
		});
		expect(sent[0].req.key).toMatch(/^conv:ext-.*:result$/);
	});

	it("共享会话：浏览器发起的轮次（controllerId=浏览器）不被插件 pending 绑定误认，走 followSession 外部投递", () => {
		const { router, sent } = makeRouter();
		bind(router, { followSession: true });
		// 宿主 runtime 仍是 plugin:qq 的 clientId，但本轮真正发起端是浏览器。
		start(router, { clientId: "plugin:qq:acct", controllerId: "browser-1" });
		end(router, { clientId: "plugin:qq:acct", controllerId: "browser-1", text: "网页发起" });
		expect(sent).toHaveLength(1);
		expect(sent[0].req.payload).toMatchObject({ kind: "result", source: "external", text: "网页发起" });
		expect(sent[0].req.key).toMatch(/^conv:ext-.*:result$/);
	});

	it("interaction：ask_user_question 结构化提取问题/选项并去重", () => {
		const { router, sent } = makeRouter();
		bind(router);
		start(router);
		const argsText = JSON.stringify({
			questions: [
				{
					header: "部署",
					question: "要部署到哪套环境？",
					options: [{ label: "staging" }, { label: "prod", recommended: true }],
				},
			],
		});
		router.handleRunEvent({
			type: "tool_start",
			conversationId: "c-1",
			sessionFile: SESSION,
			sessionId: SESSION,
			toolCallId: "call-1",
			toolName: "ask_user_question",
			argsText,
			at: Date.now(),
		});
		router.handleRunEvent({
			type: "tool_start",
			conversationId: "c-1",
			sessionFile: SESSION,
			sessionId: SESSION,
			toolCallId: "call-1",
			toolName: "ask_user_question",
			argsText,
			at: Date.now(),
		});
		expect(sent).toHaveLength(1);
		expect(sent[0].req.payload).toMatchObject({
			kind: "interaction",
			stage: "question",
			toolName: "ask_user_question",
		});
		expect(sent[0].req.payload.text).toContain("要部署到哪套环境？");
		expect(sent[0].req.payload.text).toContain("prod (推荐)");
	});

	it("milestones：工具阶段按 minIntervalMs 节流合并", () => {
		const { router, sent } = makeRouter();
		bind(router);
		start(router);
		const base = {
			type: "tool_start" as const,
			conversationId: "c-1",
			sessionFile: SESSION,
			sessionId: SESSION,
			at: Date.now(),
		};
		router.handleRunEvent({ ...base, toolCallId: "t1", toolName: "bash" });
		router.handleRunEvent({ ...base, toolCallId: "t2", toolName: "read" });
		expect(sent).toHaveLength(0);
		vi.advanceTimersByTime(500);
		expect(sent).toHaveLength(1);
		expect(sent[0].req.payload).toMatchObject({ kind: "progress", stage: "tool" });
		expect(sent[0].req.payload.text).toContain("bash");
		expect(sent[0].req.payload.text).toContain("read");
	});

	it("universal 引擎：引擎轮次 id 命中同一轮，结果投递仍只发一次且不被 clientId 变化影响", () => {
		const { router, sent } = makeRouter();
		bind(router);
		start(router, { runId: "ur-1", clientId: "plugin:other-account" });
		router.handleRunEvent({
			type: "message_delta",
			conversationId: "c-1",
			sessionFile: SESSION,
			sessionId: SESSION,
			runId: "ur-1",
			delta: "增量",
			at: Date.now(),
		});
		router.handleRunEvent({
			type: "run_end",
			conversationId: "c-1",
			sessionFile: SESSION,
			sessionId: SESSION,
			runId: "ur-1",
			stopReason: "stop",
			text: "最终结果",
			at: Date.now(),
		});
		const results = sent.filter((item) => item.req.payload.kind === "result");
		expect(results).toHaveLength(1);
		expect(results[0].req.payload).toMatchObject({ text: "最终结果", runId: "pr-1", stopReason: "stop" });
	});

	it("normalizeConversationDeliverySpec 拒绝空 channel / 缺失 target 并收窄非法进度配置", () => {
		expect(normalizeConversationDeliverySpec({ channel: "", target: {} })).toBeUndefined();
		expect(normalizeConversationDeliverySpec({ channel: "qq" })).toBeUndefined();
		expect(
			normalizeConversationDeliverySpec({
				channel: "qq",
				target: { id: 1 },
				progress: { mode: "bogus", heartbeatMs: -1 },
			}),
		).toEqual({ channel: "qq", target: { id: 1 } });
	});
});
