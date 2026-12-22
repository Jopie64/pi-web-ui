import { describe, expect, it, vi } from "vitest";
import { chatFromPlugin, newChatFromPlugin, subscribePluginSessionEvents } from "./plugin-engine-hooks.js";

function makeConv(id: string, sessionFile?: string) {
	return {
		id,
		meta: {
			title: "",
			sessionFile,
			cwd: "/workspace/default",
			lastActiveAt: Date.now(),
			channel: undefined as string | undefined,
		},
		phase: "idle",
		rename(title: string) {
			this.meta.title = title;
		},
		setSessionFile(file: string) {
			this.meta.sessionFile = file;
		},
	};
}

function makeRuntime(opts?: { initialConvs?: Array<ReturnType<typeof makeConv>>; activeId?: string }) {
	const convs = new Map<string, ReturnType<typeof makeConv>>();
	const byFile = new Map<string, ReturnType<typeof makeConv>>();
	for (const c of opts?.initialConvs ?? []) {
		convs.set(c.id, c);
		if (c.meta.sessionFile) byFile.set(c.meta.sessionFile, c);
	}
	let currentActiveId = opts?.activeId ?? [...convs.keys()][0] ?? "";
	let seq = convs.size;

	const persistSessionTitle = vi.fn();
	const ensure = vi.fn(async (conv: ReturnType<typeof makeConv>) => {
		if (!conv.meta.sessionFile) {
			const file = `/tmp/sessions/${conv.id}.jsonl`;
			conv.setSessionFile(file);
			byFile.set(file, conv);
		}
		return { sessionFile: conv.meta.sessionFile };
	});

	const handlers = {
		switchConversation: vi.fn(async (id: string) => {
			currentActiveId = id;
		}),
		switchSession: vi.fn(async (path: string) => {
			const existing = byFile.get(path) ?? makeConv(`c-${++seq}`, path);
			convs.set(existing.id, existing);
			byFile.set(path, existing);
			currentActiveId = existing.id;
		}),
		setCwd: vi.fn(async () => {
			const blank = makeConv(`c-${++seq}`);
			convs.set(blank.id, blank);
			currentActiveId = blank.id;
		}),
		setModel: vi.fn(async () => {}),
		setThinking: vi.fn(),
		prompt: vi.fn(async () => {}),
		newChat: vi.fn(async (_preset?: string, _ephemeral?: boolean, onReady?: (id: string) => void) => {
			const c = makeConv(`c-${++seq}`);
			convs.set(c.id, c);
			currentActiveId = c.id;
			onReady?.(c.id);
			return true;
		}),
	};

	const runtime = {
		clientId: "plugin:qq:qq-dm-1",
		registry: {
			get: (id: string) => convs.get(id),
			bySessionFile: (file: string) => byFile.get(file),
			activeId: () => currentActiveId,
			activeConv: () => convs.get(currentActiveId),
		},
		createConversation: vi.fn(() => {
			const c = makeConv(`c-${++seq}`);
			convs.set(c.id, c);
			currentActiveId = c.id;
			return c;
		}),
		handlers: () => handlers,
		options: {
			sessions: { ensure },
			persistSessionTitle,
		},
	};

	return { runtime, handlers, ensure, persistSessionTitle };
}

describe("newChatFromPlugin", () => {
	it("立刻建出对话并返回稳定 sessionId，不发送任何 prompt", async () => {
		const old = makeConv("c-old", "/tmp/sessions/old.jsonl");
		const { runtime, handlers, ensure, persistSessionTitle } = makeRuntime({
			initialConvs: [old],
			activeId: "c-old",
		});
		const notifyExternalRunning = vi.fn();
		const engine = {
			runtimes: new Map([[runtime.clientId, runtime]]) as any,
			attach: vi.fn(),
			isQuiesced: () => false,
			notifyExternalRunning,
		};

		const res = await newChatFromPlugin(engine, "qq", {
			accountId: "qq-dm-1",
			title: "QQ 私聊 peer-1",
		});

		expect(res.conversationId).not.toBe("c-old");
		expect(res.sessionId).toBe(`/tmp/sessions/${res.conversationId}.jsonl`);
		expect(ensure).toHaveBeenCalledTimes(1);
		expect(handlers.prompt).not.toHaveBeenCalled();
		expect(handlers.newChat).toHaveBeenCalledTimes(1);
		expect(runtime.registry.activeConv()?.meta.title).toBe("QQ 私聊 peer-1");
		expect(persistSessionTitle).toHaveBeenCalledWith(res.sessionId, "QQ 私聊 peer-1");
		expect(notifyExternalRunning).toHaveBeenCalledWith("plugin:qq:qq-dm-1");
	});
});

describe("chatFromPlugin session persistence & resumption", () => {
	it("首轮新建对话先落盘拿到真实 sessionFile 再返回，不把易逝的 conv.id 当 sessionId", async () => {
		const { runtime, handlers, ensure, persistSessionTitle } = makeRuntime();
		const notifyExternalRunning = vi.fn();
		const engine = {
			runtimes: new Map([[runtime.clientId, runtime]]) as any,
			attach: vi.fn(),
			isQuiesced: () => false,
			notifyExternalRunning,
		};

		const res = await chatFromPlugin(engine, "qq", {
			text: "hello",
			accountId: "qq-dm-1",
			cwd: "/workspace/proj",
			title: "QQ 私聊 peer-1",
		});

		expect(ensure).toHaveBeenCalledTimes(1);
		expect(res.sessionId).toBe("/tmp/sessions/c-1.jsonl");
		// 标题立刻写到对话对象上（避免首条 prompt 把标题自动改成消息预览）并落盘。
		expect(runtime.registry.activeConv()?.meta.title).toBe("QQ 私聊 peer-1");
		expect(persistSessionTitle).toHaveBeenCalledWith("/tmp/sessions/c-1.jsonl", "QQ 私聊 peer-1");
		// 新建会话后立刻推运行列表帧，网页侧栏不必等收尾才出现这行。
		expect(notifyExternalRunning).toHaveBeenCalledWith("plugin:qq:qq-dm-1");
		expect(handlers.prompt).toHaveBeenCalledWith("hello");
	});

	it("新会话首条消息落盘前改名失败：吞掉 rejection 并短退避重试，标题不丢", async () => {
		const { runtime, persistSessionTitle } = makeRuntime();
		persistSessionTitle.mockRejectedValueOnce(new Error("会话记录不存在，已拒绝写入会话名：/tmp/sessions/c-1.jsonl"));
		const engine = {
			runtimes: new Map([[runtime.clientId, runtime]]) as any,
			attach: vi.fn(),
			isQuiesced: () => false,
		};

		const res = await chatFromPlugin(engine, "qq", {
			text: "hello",
			accountId: "qq-dm-1",
			title: "QQ 群 研发群",
		});
		expect(runtime.registry.activeConv()?.meta.title).toBe("QQ 群 研发群");
		await new Promise((resolve) => setTimeout(resolve, 320));
		expect(persistSessionTitle.mock.calls.length).toBeGreaterThanOrEqual(2);
		expect(persistSessionTitle).toHaveBeenLastCalledWith(res.sessionId, "QQ 群 研发群");
	});

	it("渠道对话落盘 keel/channel 并写回对话 meta（历史行 / 浏览器打开后仍认得是哪个渠道）", async () => {
		const { runtime } = makeRuntime();
		const appendCustomEntry = vi.fn();
		(runtime.options as any).sessions.get = (id: string) =>
			id === "c-1" ? { getEntries: () => [], appendCustomEntry } : undefined;
		const engine = {
			runtimes: new Map([[runtime.clientId, runtime]]) as any,
			attach: vi.fn(),
			isQuiesced: () => false,
		};

		await chatFromPlugin(engine, "qq", {
			text: "hello",
			accountId: "qq-dm-1",
			title: "QQ 群 研发群",
		});

		expect(runtime.registry.activeConv()?.meta.channel).toBe("qq");
		expect(appendCustomEntry).toHaveBeenCalledWith("keel/channel", { channel: "qq" });
	});

	it("转录里已有同一渠道标记时不重复追加", async () => {
		const convA = makeConv("c-1", "/tmp/sessions/a.jsonl");
		const { runtime } = makeRuntime({ initialConvs: [convA], activeId: "c-1" });
		const appendCustomEntry = vi.fn();
		(runtime.options as any).sessions.get = () => ({
			getEntries: () => [{ type: "custom", customType: "keel/channel", data: { channel: "qq" } }],
			appendCustomEntry,
		});
		const engine = {
			runtimes: new Map([[runtime.clientId, runtime]]) as any,
			attach: vi.fn(),
			isQuiesced: () => false,
		};

		await chatFromPlugin(engine, "qq", {
			text: "continue",
			accountId: "qq-dm-1",
			sessionId: "/tmp/sessions/a.jsonl",
		});

		expect(convA.meta.channel).toBe("qq");
		expect(appendCustomEntry).not.toHaveBeenCalled();
	});

	it("重启后带 sessionId 与 cwd 续开：switchSession 后不再调 setCwd 顶掉刚续开的会话", async () => {
		const { runtime, handlers } = makeRuntime();
		const engine = {
			runtimes: new Map([[runtime.clientId, runtime]]) as any,
			attach: vi.fn(),
			isQuiesced: () => false,
		};
		const savedSession = "/tmp/sessions/saved-peer-1.jsonl";

		const res = await chatFromPlugin(engine, "qq", {
			text: "continue please",
			accountId: "qq-dm-1",
			sessionId: savedSession,
			cwd: "/workspace/other",
		});

		expect(handlers.switchSession).toHaveBeenCalledWith(savedSession);
		expect(handlers.setCwd).not.toHaveBeenCalled();
		expect(res.sessionId).toBe(savedSession);
		expect(runtime.registry.activeConv()?.meta.sessionFile).toBe(savedSession);
		expect(handlers.prompt).toHaveBeenCalledWith("continue please");
	});

	it("命中同 runtime 内非当前激活的会话时先 switchConversation 再 setModel/prompt", async () => {
		const convA = makeConv("c-1", "/tmp/sessions/a.jsonl");
		const convB = makeConv("c-2", "/tmp/sessions/b.jsonl");
		const { runtime, handlers } = makeRuntime({ initialConvs: [convA, convB], activeId: "c-2" });
		const engine = {
			runtimes: new Map([[runtime.clientId, runtime]]) as any,
			attach: vi.fn(),
			isQuiesced: () => false,
		};

		await chatFromPlugin(engine, "qq", {
			text: "hi A",
			accountId: "qq-dm-1",
			sessionId: "/tmp/sessions/a.jsonl",
			model: "openai/gpt-5",
		});

		expect(handlers.switchConversation).toHaveBeenCalledWith("c-1");
		expect(handlers.switchConversation.mock.invocationCallOrder[0]).toBeLessThan(
			handlers.setModel.mock.invocationCallOrder[0],
		);
		expect(handlers.switchConversation.mock.invocationCallOrder[0]).toBeLessThan(
			handlers.prompt.mock.invocationCallOrder[0],
		);
	});

	it("插件指定的模型只改会话、不写项目记忆（remember:false）", async () => {
		const convA = makeConv("c-1", "/tmp/sessions/a.jsonl");
		const { runtime, handlers } = makeRuntime({ initialConvs: [convA], activeId: "c-1" });
		(runtime.options as any).sessions.get = (id: string) =>
			id === "c-1" ? { session: { model: { provider: "openai", id: "gpt-5" } } } : undefined;
		const engine = {
			runtimes: new Map([[runtime.clientId, runtime]]) as any,
			attach: vi.fn(),
			isQuiesced: () => false,
		};

		await chatFromPlugin(engine, "qq", {
			text: "hi",
			accountId: "qq-dm-1",
			sessionId: "/tmp/sessions/a.jsonl",
			model: "openai/gpt-5",
		});

		expect(handlers.setModel).toHaveBeenCalledWith("openai/gpt-5", { remember: false });
	});

	it("插件指定的模型没真的套上时明确报错，不静默滑回旧模型", async () => {
		const convA = makeConv("c-1", "/tmp/sessions/a.jsonl");
		const { runtime } = makeRuntime({ initialConvs: [convA], activeId: "c-1" });
		// setModel 是 no-op（模型不存在 / 没凭据时 `models.setModel` 会吞掉异常），会话模型没变。
		(runtime.options as any).sessions.get = (id: string) =>
			id === "c-1" ? { session: { model: { provider: "openai", id: "gpt-4" } } } : undefined;
		const engine = {
			runtimes: new Map([[runtime.clientId, runtime]]) as any,
			attach: vi.fn(),
			isQuiesced: () => false,
		};

		await expect(
			chatFromPlugin(engine, "qq", {
				text: "hi",
				accountId: "qq-dm-1",
				sessionId: "/tmp/sessions/a.jsonl",
				model: "openai/gpt-5",
			}),
		).rejects.toThrow(/模型切换失败/);
	});
});

describe("subscribePluginSessionEvents run_end 结局", () => {
	function subscribeWith(messages: unknown[]) {
		let handler: ((event: any) => void) | undefined;
		const session = {
			messages,
			getLastAssistantText: () => "",
			subscribe: (h: (event: any) => void) => {
				handler = h;
				return () => {};
			},
		};
		const events: any[] = [];
		subscribePluginSessionEvents({
			session,
			conv: makeConv("c-1") as any,
			clientId: "plugin:qq:qq-dm-1",
			sessionId: "/tmp/sessions/a.jsonl",
			onChange: () => {},
			onRunEvent: (ev) => events.push(ev),
		});
		return { fire: (event: any) => handler?.(event), events };
	}

	it("失败轮把 stopReason/errorMessage/isError 带在 run_end 上（不再与「正常无正文」同形）", () => {
		const { fire, events } = subscribeWith([
			{ role: "user", content: [{ type: "text", text: "你好" }] },
			{
				role: "assistant",
				content: [],
				stopReason: "error",
				errorMessage: "403: model is not one of the models ticked",
			},
		]);
		fire({ type: "agent_end" });
		const end = events.find((ev) => ev.type === "run_end");
		expect(end).toMatchObject({
			stopReason: "error",
			errorMessage: "403: model is not one of the models ticked",
			isError: true,
		});
		expect(events.some((ev) => ev.type === "message")).toBe(false);
	});

	it("正常结束的 run_end 不带 isError，stopReason 照实带上", () => {
		const { fire, events } = subscribeWith([
			{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" },
		]);
		fire({ type: "agent_end" });
		const end = events.find((ev) => ev.type === "run_end");
		expect(end?.stopReason).toBe("stop");
		expect(end?.isError).toBeUndefined();
	});
});

describe("chatFromPlugin 通用投递绑定", () => {
	it("起轮前把 (pluginId, sessionFile, runId) 与 delivery 配置绑定到宿主投递编排层", async () => {
		const convA = makeConv("c-1", "/tmp/sessions/a.jsonl");
		const { runtime, handlers } = makeRuntime({ initialConvs: [convA], activeId: "c-1" });
		const bindRun = vi.fn();
		const engine = {
			runtimes: new Map([[runtime.clientId, runtime]]) as any,
			attach: vi.fn(),
			isQuiesced: () => false,
			delivery: { bindRun },
		};
		const delivery = {
			channel: "qq",
			target: { userOpenid: "peer-1" },
			followSession: true,
			progress: { mode: "milestones" as const, heartbeatMs: 90_000 },
		};

		const res = await chatFromPlugin(engine, "qq", {
			text: "hello",
			accountId: "qq-dm-1",
			sessionId: "/tmp/sessions/a.jsonl",
			delivery,
		});

		expect(bindRun).toHaveBeenCalledTimes(1);
		expect(bindRun.mock.calls[0][0]).toMatchObject({
			pluginId: "qq",
			conversationId: "c-1",
			sessionFile: "/tmp/sessions/a.jsonl",
			runId: res.runId,
			spec: delivery,
		});
		expect(bindRun.mock.invocationCallOrder[0]).toBeLessThan(handlers.prompt.mock.invocationCallOrder[0]);
	});
});

describe("subscribePluginSessionEvents 身份与投递事件", () => {
	it("会话 id / clientId / sessionFile 变更后事件携带实时身份，并产出 sessionFile / 增量 / run_end 正文", () => {
		let handler: ((event: any) => void) | undefined;
		const conv = makeConv("c-1", "/tmp/sessions/a.jsonl") as any;
		conv.meta.clientId = "plugin:qq:old";
		const session = {
			messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }],
			getLastAssistantText: () => "done",
			subscribe: (h: (event: any) => void) => {
				handler = h;
				return () => {};
			},
		};
		const events: any[] = [];
		subscribePluginSessionEvents({
			session,
			conv,
			clientId: "plugin:qq:old",
			sessionId: "uuid-old",
			onChange: () => {},
			onRunEvent: (ev) => events.push(ev),
		});

		handler?.({ type: "agent_start" });
		expect(events.at(-1)).toMatchObject({
			type: "run_start",
			conversationId: "c-1",
			clientId: "plugin:qq:old",
			sessionId: "/tmp/sessions/a.jsonl",
			sessionFile: "/tmp/sessions/a.jsonl",
		});

		conv.meta.id = "c-2";
		conv.meta.clientId = "plugin:qq:new";
		conv.setSessionFile("/tmp/sessions/b.jsonl");
		handler?.({
			type: "tool_execution_start",
			toolCallId: "t1",
			toolName: "ask_user_question",
			args: { questions: [] },
		});
		expect(events.at(-1)).toMatchObject({
			type: "tool_start",
			conversationId: "c-2",
			clientId: "plugin:qq:new",
			sessionId: "/tmp/sessions/b.jsonl",
			sessionFile: "/tmp/sessions/b.jsonl",
			argsText: JSON.stringify({ questions: [] }),
		});

		handler?.({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hi" } });
		expect(events.at(-1)).toMatchObject({
			type: "message_delta",
			conversationId: "c-2",
			clientId: "plugin:qq:new",
			sessionFile: "/tmp/sessions/b.jsonl",
			delta: "hi",
		});

		handler?.({ type: "agent_end" });
		const end = events.find((ev) => ev.type === "run_end");
		expect(end).toMatchObject({
			conversationId: "c-2",
			clientId: "plugin:qq:new",
			sessionId: "/tmp/sessions/b.jsonl",
			sessionFile: "/tmp/sessions/b.jsonl",
			text: "done",
			stopReason: "stop",
		});
	});
});

describe("chatFromPlugin 输入控制端身份", () => {
	it("宿主提供 submitPrompt 时以插件账号作为 controllerId 提交（即便会话托管在别的端点运行时里）", async () => {
		const convA = makeConv("c-1", "/tmp/sessions/a.jsonl");
		const { runtime } = makeRuntime({ initialConvs: [convA], activeId: "c-1" });
		const submitPrompt = vi.fn(async () => {});
		(runtime.handlers() as any).submitPrompt = submitPrompt;
		const engine = {
			runtimes: new Map([[runtime.clientId, runtime]]) as any,
			attach: vi.fn(),
			isQuiesced: () => false,
		};

		await chatFromPlugin(engine, "qq", {
			text: "hi",
			accountId: "qq-dm-1",
			sessionId: "/tmp/sessions/a.jsonl",
		});

		expect(submitPrompt).toHaveBeenCalledWith({ text: "hi", controllerId: "plugin:qq:qq-dm-1" });
	});

	it("事件身份带上本轮输入控制端（controllerId），与宿主运行时 clientId 解耦", () => {
		let handler: ((event: any) => void) | undefined;
		const conv = makeConv("c-1", "/tmp/sessions/a.jsonl") as any;
		conv.meta.clientId = "plugin:qq:old";
		conv.controller = { holder: "browser-1", since: 1 };
		const session = {
			messages: [],
			getLastAssistantText: () => "",
			subscribe: (h: (event: any) => void) => {
				handler = h;
				return () => {};
			},
		};
		const events: any[] = [];
		subscribePluginSessionEvents({
			session,
			conv,
			clientId: "plugin:qq:old",
			sessionId: "/tmp/sessions/a.jsonl",
			onChange: () => {},
			onRunEvent: (ev) => events.push(ev),
		});
		handler?.({ type: "agent_start" });
		expect(events.at(-1)).toMatchObject({
			type: "run_start",
			clientId: "plugin:qq:old",
			controllerId: "browser-1",
		});
	});
});
