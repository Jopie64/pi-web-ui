import { describe, expect, it, vi } from "vitest";
import { createPromptEntry } from "./prompt-entry.js";

function makeEntry() {
	const conv: any = { id: "c-1", meta: { id: "c-1", cwd: "/w", readOnly: false } };
	const feedTurn = vi.fn(async () => {});
	const entry = createPromptEntry({
		clientId: "browser-1",
		currentCwd: () => "/w",
		registry: {
			activeConv: () => conv,
			get: (id: string) => (id === conv.id ? conv : undefined),
		} as any,
		isDisposed: () => false,
		transport: { send: vi.fn(), isClosed: () => false },
		publisher: { request: vi.fn(), flush: vi.fn() } as any,
		pushConversations: vi.fn(),
		feedTurn,
		createConversation: () => conv,
		workspace: () => ({}) as any,
		setModel: async () => {},
		setThinking: () => {},
		setPlanMode: async () => {},
		planModeOf: () => false,
		refreshSessions: async () => {},
		clientSettings: () => ({}) as any,
		getLang: () => "zh",
	});
	return { entry, conv, feedTurn };
}

describe("prompt-entry 目标对话与输入控制权", () => {
	it("submitTo 直接向目标对话喂轮（不切宿主活动对话），controllerId = 观众端点", async () => {
		const { entry, conv, feedTurn } = makeEntry();
		await entry.submitTo(conv, "继续聊", undefined, true, {
			clientId: "p-1",
			controllerId: "browser-1",
		});
		expect(feedTurn).toHaveBeenCalledTimes(1);
		const [input, queue, target] = feedTurn.mock.calls[0] as any[];
		expect(target).toBe(conv);
		expect(queue).toBe(true);
		expect(input).toMatchObject({ text: "继续聊", clientId: "p-1", controllerId: "browser-1" });
	});

	it("本地 submit 默认把 runtime 自身当作 controllerId；只读对话拒绝 submitTo", async () => {
		const { entry, conv, feedTurn } = makeEntry();
		await entry.submit("hello");
		expect((feedTurn.mock.calls[0] as any[])[0]).toMatchObject({ controllerId: "browser-1" });

		conv.meta.readOnly = true;
		await expect(entry.submitTo(conv, "nope")).rejects.toThrow(/只读/);
		expect(feedTurn).toHaveBeenCalledTimes(1);
	});
});

describe("prompt-entry 新建对话的空白复用", () => {
	function makeChatEntry(initial: any) {
		let active: any = initial;
		const created: any[] = [];
		const pushConversations = vi.fn();
		const publisher = { request: vi.fn(), flush: vi.fn() } as any;
		const entry = createPromptEntry({
			clientId: "browser-1",
			currentCwd: () => "/w",
			registry: {
				activeConv: () => active,
				get: (id: string) => (id === active?.id ? active : undefined),
			} as any,
			isDisposed: () => false,
			transport: { send: vi.fn(), isClosed: () => false },
			publisher,
			pushConversations,
			feedTurn: vi.fn(async () => {}),
			createConversation: (init?: any) => {
				const conv: any = {
					id: `c-${created.length + 2}`,
					meta: { id: `c-${created.length + 2}`, cwd: "/w", kind: init?.kind ?? "user" },
					ephemeral: Boolean(init?.ephemeral),
				};
				created.push(conv);
				active = conv;
				return conv;
			},
			workspace: () => ({}) as any,
			setModel: async () => {},
			setThinking: () => {},
			setPlanMode: async () => {},
			planModeOf: () => false,
			refreshSessions: async () => {},
			clientSettings: () => ({}) as any,
			getLang: () => "zh",
		});
		return { entry, getActive: () => active, created, pushConversations, publisher };
	}

	it("普通新建不复用当前临时空白对话（否则开启后仍是临时对话）", () => {
		const ctx = makeChatEntry({ id: "c-ephemeral", meta: { id: "c-ephemeral", kind: "user" }, ephemeral: true });
		const conv = ctx.entry.startNewChat();
		expect(conv?.id).toBe("c-2");
		expect(conv?.ephemeral).toBe(false);
		expect(ctx.created).toHaveLength(1);
	});

	it("普通空白对话可以复用；临时新建不复用普通空白", () => {
		const ctx = makeChatEntry({ id: "c-blank", meta: { id: "c-blank", kind: "user" }, ephemeral: false });
		expect(ctx.entry.startNewChat()?.id).toBe("c-blank");
		expect(ctx.created).toHaveLength(0);
		const ephemeral = ctx.entry.startNewChat(undefined, false, undefined, true);
		expect(ephemeral?.id).toBe("c-2");
		expect(ephemeral?.ephemeral).toBe(true);
	});
});
