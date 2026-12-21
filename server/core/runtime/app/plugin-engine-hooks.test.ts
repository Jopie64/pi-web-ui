import { describe, expect, it, vi } from "vitest";
import { chatFromPlugin, subscribePluginSessionEvents } from "./plugin-engine-hooks.js";

function makeConv(id: string, sessionFile?: string) {
	return {
		id,
		meta: {
			title: "",
			sessionFile,
			cwd: "/workspace/default",
			lastActiveAt: Date.now(),
		},
		phase: "idle",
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

describe("chatFromPlugin session persistence & resumption", () => {
	it("首轮新建对话先落盘拿到真实 sessionFile 再返回，不把易逝的 conv.id 当 sessionId", async () => {
		const { runtime, handlers, ensure, persistSessionTitle } = makeRuntime();
		const engine = {
			runtimes: new Map([[runtime.clientId, runtime]]) as any,
			attach: vi.fn(),
			isQuiesced: () => false,
		};

		const res = await chatFromPlugin(engine, "qq", {
			text: "hello",
			accountId: "qq-dm-1",
			cwd: "/workspace/proj",
			title: "QQ 私聊 peer-1",
		});

		expect(ensure).toHaveBeenCalledTimes(1);
		expect(res.sessionId).toBe("/tmp/sessions/c-1.jsonl");
		expect(persistSessionTitle).toHaveBeenCalledWith("/tmp/sessions/c-1.jsonl", "QQ 私聊 peer-1");
		expect(handlers.prompt).toHaveBeenCalledWith("hello");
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
