import { describe, expect, it, vi } from "vitest";
import type { ServerMessage } from "../../../../../shared/protocol.js";
import type { MessageEditSession, TurnEntry } from "../../contracts/turns.js";
import type { Conversation, ConversationRegistry } from "../../kernel/conversation/index.js";
import { createSessionTreeHandlers, type SessionTreeOptions } from "./tree.js";

const ENTRIES: TurnEntry[] = [
	{ id: "u1", parentId: null, type: "message", message: { role: "user", content: "帮我看看" } },
	{ id: "a1", parentId: "u1", type: "message", message: { role: "assistant", content: "我看一下" } },
	{ id: "u2", parentId: "a1", type: "message", message: { role: "user", content: "加上大小限制" } },
];

interface FakeEditor extends MessageEditSession {
	calls: { branch: string[]; resetLeaf: number; rebuild: number; navigate: Array<{ id: string; opts: unknown }> };
}

function fakeEditor(
	options: {
		navigate?: (
			targetId: string,
			opts?: unknown,
		) => Promise<{ cancelled: boolean; aborted?: boolean; editorText?: string }>;
		noTree?: boolean;
	} = {},
): FakeEditor {
	let leaf: string | null = "u2";
	const calls: FakeEditor["calls"] = { branch: [], resetLeaf: 0, rebuild: 0, navigate: [] };
	const base = {
		calls,
		model: { provider: "p", id: "m" },
		leafId: () => leaf,
		contextEntries: () => ENTRIES,
		branchEntries: () => ENTRIES,
		entry: (id: string) => ENTRIES.find((entry) => entry.id === id),
		branch: (fromId: string) => {
			calls.branch.push(fromId);
			leaf = fromId;
		},
		resetLeaf: () => {
			calls.resetLeaf += 1;
			leaf = null;
		},
		rebuildMessages: () => {
			calls.rebuild += 1;
		},
		sessionToken: () => base,
	};
	const editor: FakeEditor = {
		...(base as unknown as MessageEditSession),
		...(options.noTree
			? {}
			: {
					allEntries: () => ENTRIES,
					navigateTree: async (targetId: string, opts?: unknown) => {
						calls.navigate.push({ id: targetId, opts });
						if (options.navigate) return options.navigate(targetId, opts);
						return { cancelled: false };
					},
				}),
		calls,
	};
	return editor;
}

function harness(editor: FakeEditor | undefined) {
	const conv = { id: "c-1", meta: { id: "c-1", cwd: "/proj" } } as unknown as Conversation;
	const registry = {
		get: (id: string) => (id === conv.id ? conv : undefined),
		activeConv: () => conv,
		activeId: () => conv.id,
	} as unknown as ConversationRegistry<Conversation>;
	const frames: ServerMessage[] = [];
	const notices: Array<{ level: string; text: string }> = [];
	const options: SessionTreeOptions = {
		registry,
		editorOf: () => editor,
		notice: (level, text) => {
			notices.push({ level, text });
		},
		emit: (msg) => {
			frames.push(msg);
		},
		sessionsChanged: vi.fn(),
		flushSnapshot: vi.fn(),
	};
	return { handlers: createSessionTreeHandlers(options), frames, notices, options, conv, registry };
}

describe("getSessionTree", () => {
	it("读树只现算：出 session_tree 帧，不改叶、不 append、不出快照", () => {
		const editor = fakeEditor();
		const { handlers, frames, options } = harness(editor);
		handlers.getSessionTree();
		expect(frames).toHaveLength(1);
		const frame = frames[0];
		expect(frame.type).toBe("session_tree");
		if (frame.type !== "session_tree") return;
		expect(frame.view.supported).toBe(true);
		expect(frame.view.leafId).toBe("u2");
		expect(frame.view.canSummarize).toBe(true);
		expect(frame.view.total).toBe(3);
		expect(frame.view.depth).toBe(3);
		expect(frame.view.roots.map((node) => node.id)).toEqual(["u1"]);
		expect(frame.result).toBeUndefined();
		expect(editor.calls).toEqual({ branch: [], resetLeaf: 0, rebuild: 0, navigate: [] });
		expect(options.flushSnapshot).not.toHaveBeenCalled();
	});

	it("引擎没给条目树：回 supported:false 的空视图（不抛、不报错）", () => {
		const { handlers, frames } = harness(fakeEditor({ noTree: true }));
		handlers.getSessionTree();
		const frame = frames[0];
		if (frame?.type !== "session_tree") throw new Error("expected session_tree");
		expect(frame.view.supported).toBe(false);
		expect(frame.view.canSummarize).toBe(false);
		expect(frame.view.roots).toEqual([]);
	});

	it("找不到会话也回一帧（带请求的 conversationId），界面才不会一直转圈", () => {
		const { handlers, frames } = harness(undefined);
		handlers.getSessionTree("c-missing");
		const frame = frames[0];
		if (frame?.type !== "session_tree") throw new Error("expected session_tree");
		expect(frame.view.conversationId).toBe("c-missing");
		expect(frame.view.supported).toBe(false);
	});
});

describe("navigateSessionTree", () => {
	it("成功：只调 navigateTree（不自己 branch），刷快照 + 会话列表，回执带 editorText", async () => {
		const editor = fakeEditor({ navigate: async () => ({ cancelled: false, editorText: "帮我看看" }) });
		const { handlers, frames, options } = harness(editor);
		await handlers.navigateSessionTree({
			entryId: "u1",
			summarize: true,
			customInstructions: "  只保留改过的文件  ",
			label: "旧方案",
			filter: "all",
		});
		expect(editor.calls.navigate).toEqual([
			{ id: "u1", opts: { summarize: true, customInstructions: "只保留改过的文件", label: "旧方案" } },
		]);
		expect(editor.calls.branch).toEqual([]);
		expect(options.flushSnapshot).toHaveBeenCalledTimes(1);
		expect(options.sessionsChanged).toHaveBeenCalledWith("c-1");
		const frame = frames[0];
		if (frame?.type !== "session_tree") throw new Error("expected session_tree");
		expect(frame.result).toEqual({ ok: true, editorText: "帮我看看" });
		expect(frame.view.filter).toBe("all");
	});

	it("自定义提示词为空串时不传 customInstructions（走 SDK 默认总结提示词）", async () => {
		const editor = fakeEditor();
		const { handlers } = harness(editor);
		await handlers.navigateSessionTree({ entryId: "u1", summarize: true, customInstructions: "   " });
		expect(editor.calls.navigate[0]?.opts).toEqual({ summarize: true });
	});

	it("取消：只提示，不刷快照、不改叶", async () => {
		const editor = fakeEditor({ navigate: async () => ({ cancelled: true }) });
		const { handlers, frames, notices, options } = harness(editor);
		await handlers.navigateSessionTree({ entryId: "u1" });
		expect(options.flushSnapshot).not.toHaveBeenCalled();
		expect(notices.map((n) => n.level)).toEqual(["info"]);
		const frame = frames[0];
		if (frame?.type !== "session_tree") throw new Error("expected session_tree");
		expect(frame.result?.ok).toBe(false);
		expect(editor.calls.branch).toEqual([]);
	});

	it("抛错：叶指针复位到跳转前（与回滚同一份 helper），报错原文，回执 ok:false", async () => {
		const editor = fakeEditor({
			navigate: async () => {
				throw new Error("Wait for the current response to finish");
			},
		});
		const { handlers, frames, notices } = harness(editor);
		await handlers.navigateSessionTree({ entryId: "u1", summarize: true });
		expect(editor.calls.branch).toEqual(["u2"]);
		expect(editor.calls.rebuild).toBe(1);
		expect(notices[0]?.level).toBe("error");
		expect(notices[0]?.text).toContain("Wait for the current response to finish");
		const frame = frames[0];
		if (frame?.type !== "session_tree") throw new Error("expected session_tree");
		expect(frame.result?.ok).toBe(false);
	});

	it("引擎不支持导航：提示 + ok:false，不碰叶指针", async () => {
		const editor = fakeEditor({ noTree: true });
		const { handlers, frames, notices } = harness(editor);
		await handlers.navigateSessionTree({ entryId: "u1" });
		expect(notices[0]?.text).toBe("当前引擎不支持会话树");
		expect(editor.calls).toEqual({ branch: [], resetLeaf: 0, rebuild: 0, navigate: [] });
		const frame = frames[0];
		if (frame?.type !== "session_tree") throw new Error("expected session_tree");
		expect(frame.result?.ok).toBe(false);
		expect(frame.view.supported).toBe(false);
	});

	it("跨 await 会话被换掉：不刷快照、不复位新会话的叶", async () => {
		const editor = fakeEditor({
			navigate: async () => {
				registry.get = () => undefined as unknown as Conversation;
				return { cancelled: false };
			},
		});
		const conv = { id: "c-1", meta: { id: "c-1", cwd: "/proj" } } as unknown as Conversation;
		const registry = {
			get: (_id: string): Conversation | undefined => conv,
			activeConv: () => conv,
			activeId: () => conv.id,
		} as unknown as ConversationRegistry<Conversation>;
		const frames: ServerMessage[] = [];
		const handlers = createSessionTreeHandlers({
			registry,
			editorOf: () => editor,
			notice: () => {},
			emit: (msg) => {
				frames.push(msg);
			},
			sessionsChanged: vi.fn(),
			flushSnapshot: vi.fn(),
		});
		await handlers.navigateSessionTree({ entryId: "u1" });
		expect(editor.calls.branch).toEqual([]);
		const frame = frames[0];
		if (frame?.type !== "session_tree") throw new Error("expected session_tree");
		expect(frame.result?.ok).toBe(false);
	});
});
