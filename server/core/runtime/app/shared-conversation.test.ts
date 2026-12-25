/**
 * 多端共享会话（写锁 / 附着 / 轻量控制权交接）守卫：
 * - 对话所有权不迁移：附着观众后 conv 仍在宿主 runtime 的注册表里、meta.clientId 不变；
 * - 宿主任一状态发布都会刷新附着观众（共享对话不必是宿主活动对话），且每个观众按自己的 rev 收帧；
 * - 可写观众的发送 / 中止 / 改模型等路由回宿主对话（输入控制权归真正发起的端点）；
 * - `handoff` 抢占当前轮但不动对话所有权（过户已退化为控制权交接）。
 */
import { describe, expect, it, vi } from "vitest";
import { SharedViewerRegistry } from "./shared-conversation.js";
import { dispatchSharedConversationMessage } from "./shared-conversation-dispatch.js";

function makeHarness(options: { readOnly?: boolean; phase?: "idle" | "running" } = {}) {
	let messages = [{ id: "m-1", role: "user", content: [{ type: "text", text: "hello" }] }];
	const abort = vi.fn(async () => {});
	const whenIdle = vi.fn(async () => {});
	const submitPromptToConversation = vi.fn(async () => {});
	const setModel = vi.fn(async () => {});
	const setThinking = vi.fn();
	const conv: any = {
		id: "c-1",
		meta: { id: "c-1", clientId: "plugin:qq:acct", title: "QQ 群", cwd: "/w", sessionFile: "/tmp/s.jsonl" },
		phase: options.phase ?? "idle",
		controller: null as { holder: string } | null,
		claimControl(holder: string) {
			this.controller = { holder };
		},
	};
	const handlers = {
		submitPromptToConversation,
		setModel,
		setThinking,
		flushSnapshot: vi.fn(),
	};
	const ownerRuntime: any = {
		clientId: "plugin:qq:acct",
		registry: {
			get: (id: string) => (id === conv.id ? conv : undefined),
			list: () => [conv],
		},
		snapshotStateFor: (id: string) =>
			id !== conv.id
				? undefined
				: {
						clientId: "plugin:qq:acct",
						cwd: "/w",
						conversationId: conv.id,
						rev: 0,
						messages,
						isStreaming: conv.phase === "running",
						model: null,
						thinkingLevel: "off",
					},
		handlers: () => handlers,
		options: {
			sessions: {
				get: (id: string) => (id === conv.id ? { session: { abort } } : undefined),
			},
		},
		publisher: { request: vi.fn(), flush: vi.fn() },
		turns: { whenIdle },
		removeQueuedFor: vi.fn(async () => {}),
	};
	const runtimes = new Map<string, any>([[ownerRuntime.clientId, ownerRuntime]]);
	const viewerFrames: any[] = [];
	const secondFrames: any[] = [];
	const registry = new SharedViewerRegistry();
	const openViewer = (viewerId = "browser-1", frames = viewerFrames, readOnly = options.readOnly ?? false) =>
		registry.open(
			viewerId,
			ownerRuntime.clientId,
			conv.id,
			(msg) => {
				frames.push(msg);
				return true;
			},
			runtimes,
			{ readOnly },
		);
	return {
		conv,
		ownerRuntime,
		runtimes,
		registry,
		viewerFrames,
		secondFrames,
		openViewer,
		handlers,
		abort,
		whenIdle,
		setMessages: (next: typeof messages) => {
			messages = next;
		},
	};
}

describe("SharedViewerRegistry：多端共享会话", () => {
	it("附着是可写视图而不是迁移：对话留在宿主 runtime，元数据不变", () => {
		const h = makeHarness();
		expect(h.openViewer()).toBe(true);
		const first = h.viewerFrames[0];
		expect(first.type).toBe("snapshot");
		expect(first.state.conversationId).toBe("c-1");
		expect(first.state.sharedConversation).toMatchObject({
			owner: "plugin:qq:acct",
			conversationId: "c-1",
			readOnly: false,
		});
		expect(h.conv.meta.clientId).toBe("plugin:qq:acct");
		expect(h.ownerRuntime.registry.get("c-1")).toBe(h.conv);
		expect(h.runtimes.has("plugin:qq:acct")).toBe(true);
	});

	it("宿主状态变化时所有观众各自按自己的 rev 收到更新（不要求共享对话是宿主活动对话）", () => {
		const h = makeHarness();
		h.openViewer("browser-1", h.viewerFrames);
		h.openViewer("browser-2", h.secondFrames);
		h.viewerFrames.length = 0;
		h.secondFrames.length = 0;

		h.setMessages([
			{ id: "m-1", role: "user", content: [{ type: "text", text: "hello" }] },
			{ id: "m-2", role: "assistant", content: [{ type: "text", text: "world" }] },
		]);
		h.registry.refreshOwner("plugin:qq:acct", h.runtimes);
		for (const frames of [h.viewerFrames, h.secondFrames]) {
			expect(frames.length).toBeGreaterThan(0);
			const last = frames.at(-1);
			expect(last.type).toBe("snapshot_delta");
			expect(last.conversationId).toBe("c-1");
			expect(last.appended.map((m: any) => m.id)).toEqual(["m-2"]);
			expect(last.rev).toBeGreaterThan(1);
		}
	});

	it("控制权交接：可写升级 + 抢占当前轮，对话所有权不动", async () => {
		const h = makeHarness({ phase: "running" });
		h.openViewer("browser-1", h.viewerFrames, true);
		h.viewerFrames.length = 0;
		h.conv.controller = { holder: "plugin:qq:acct" };
		const ok = await h.registry.handoff("browser-1", "plugin:qq:acct", "c-1", h.runtimes, { preempt: true });
		expect(ok).toBe(true);
		expect(h.abort).toHaveBeenCalledTimes(1);
		expect(h.whenIdle).toHaveBeenCalledWith("c-1");
		expect(h.registry.entry("browser-1")?.readOnly).toBe(false);
		expect(h.conv.meta.clientId).toBe("plugin:qq:acct");
		expect(h.viewerFrames.at(-1)?.state.sharedConversation.readOnly).toBe(false);
	});
});

describe("dispatchSharedConversationMessage：观众输入路由回宿主对话", () => {
	it("prompt 走目标对话的提交口：不切宿主活动对话，输入控制权归观众，queue 原样透传", () => {
		const h = makeHarness();
		h.openViewer("browser-1");
		const handled = dispatchSharedConversationMessage(
			{ sharedViewers: h.registry, runtimes: h.runtimes },
			"browser-1",
			{ type: "prompt", text: "继续聊", queue: true, clientId: "p-1", targetConversationId: "c-1" },
		);
		expect(handled).toBe(true);
		expect(h.handlers.submitPromptToConversation).toHaveBeenCalledWith("c-1", {
			text: "继续聊",
			queue: true,
			clientId: "p-1",
			controllerId: "browser-1",
		});
	});

	it("只读观众发送被拒绝并收到提示，不触发宿主提交", () => {
		const h = makeHarness({ readOnly: true });
		h.openViewer("browser-1", h.viewerFrames, true);
		h.viewerFrames.length = 0;
		dispatchSharedConversationMessage({ sharedViewers: h.registry, runtimes: h.runtimes }, "browser-1", {
			type: "prompt",
			text: "nope",
		});
		expect(h.handlers.submitPromptToConversation).not.toHaveBeenCalled();
		expect(h.viewerFrames.at(-1)).toMatchObject({ type: "notice", level: "warning" });
	});

	it("共享视图里的斜杠命令同样交给持有方会话执行（过户只作表面提示）", () => {
		const h = makeHarness();
		h.openViewer("browser-1");
		h.viewerFrames.length = 0;
		dispatchSharedConversationMessage({ sharedViewers: h.registry, runtimes: h.runtimes }, "browser-1", {
			type: "prompt",
			text: "/help",
		});
		expect(h.handlers.submitPromptToConversation).toHaveBeenCalledTimes(1);
		expect(h.viewerFrames.some((frame) => frame.type === "notice")).toBe(false);
	});

	it("set_model / set_thinking 改成目标对话级（不写宿主项目记忆）", () => {
		const h = makeHarness();
		h.openViewer("browser-1");
		dispatchSharedConversationMessage({ sharedViewers: h.registry, runtimes: h.runtimes }, "browser-1", {
			type: "set_model",
			modelId: "openai/gpt-5",
		});
		dispatchSharedConversationMessage({ sharedViewers: h.registry, runtimes: h.runtimes }, "browser-1", {
			type: "set_thinking",
			level: "high",
		});
		expect(h.handlers.setModel).toHaveBeenCalledWith("openai/gpt-5", {
			conversationId: "c-1",
			remember: false,
		});
		expect(h.handlers.setThinking).toHaveBeenCalledWith("high", "c-1");
	});

	it("abort 直接中止宿主对话的活跃会话；queue_remove 走目标对话队列", () => {
		const h = makeHarness({ phase: "running" });
		h.openViewer("browser-1");
		dispatchSharedConversationMessage({ sharedViewers: h.registry, runtimes: h.runtimes }, "browser-1", {
			type: "abort",
		});
		dispatchSharedConversationMessage({ sharedViewers: h.registry, runtimes: h.runtimes }, "browser-1", {
			type: "queue_remove",
			kind: "followUp",
			text: "排队消息",
			id: "q-1",
		});
		expect(h.abort).toHaveBeenCalledTimes(1);
		expect(h.ownerRuntime.removeQueuedFor).toHaveBeenCalledWith("c-1", "followUp", "排队消息", undefined, "q-1");
	});
});

describe("Conversation 输入控制权租约", () => {
	it("beginTurn 后 claimControl 生效，endTurn 自动释放（同一时刻只有一个输入控制端）", async () => {
		const { Conversation } = await import("../kernel/conversation/conversation.js");
		const conv = new Conversation({
			id: "c-1",
			clientId: "plugin:qq:acct",
			cwd: "/w",
			kind: "user",
			createdAt: 1,
		});
		conv.beginTurn(100);
		conv.claimControl("browser-1", 101);
		expect(conv.controller).toEqual({ holder: "browser-1", since: 101 });
		conv.claimControl("plugin:qq:acct", 102);
		expect(conv.controller?.holder).toBe("plugin:qq:acct");
		conv.endTurn(200);
		expect(conv.controller).toBeNull();
	});
});
