import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppSend } from "../../app-globals";
import type { ClientMessage, ServerMessage, SessionTreeEntry, SessionTreeView } from "../../types";
import {
	closeSessionTree,
	getSessionTreeState,
	jumpSessionTree,
	openSessionTree,
	receiveSessionTree,
	resetSessionTree,
	selectSessionTreeNode,
	setSessionTreeFilter,
	setSessionTreeInstructions,
	setSessionTreeLabel,
	setSessionTreeSummarize,
} from "./session-tree-store";

type SessionTreeFrame = Extract<ServerMessage, { type: "session_tree" }>;

const sent: ClientMessage[] = [];

beforeEach(() => {
	sent.length = 0;
	setAppSend((msg) => {
		sent.push(msg);
		return true;
	});
	resetSessionTree();
	setSessionTreeFilter("default");
});

afterEach(() => {
	setAppSend(null);
	vi.unstubAllGlobals();
});

function node(id: string, extra: Partial<SessionTreeEntry> = {}): SessionTreeEntry {
	return {
		id,
		kind: "message",
		role: "user",
		preview: id,
		active: true,
		hidden: 0,
		fillsEditor: true,
		abandons: 1,
		children: [],
		...extra,
	};
}

function view(overrides: Partial<SessionTreeView> = {}): SessionTreeView {
	return {
		conversationId: "c-1",
		leafId: "u2",
		supported: true,
		canSummarize: true,
		total: 2,
		depth: 2,
		filter: "default",
		roots: [node("u1", { children: [node("u2", { role: "assistant", fillsEditor: false, abandons: 0 })] })],
		...overrides,
	};
}

function frame(overrides: Partial<SessionTreeFrame> = {}): SessionTreeFrame {
	return { type: "session_tree", view: view(), ...overrides };
}

describe("session-tree store", () => {
	it("open 发 get_session_tree；收帧后默认选中当前叶", () => {
		openSessionTree("c-1");
		expect(sent).toEqual([{ type: "get_session_tree", conversationId: "c-1", filter: "default" }]);
		expect(getSessionTreeState().open).toBe(true);
		expect(getSessionTreeState().loading).toBe(true);
		receiveSessionTree(frame());
		expect(getSessionTreeState().loading).toBe(false);
		expect(getSessionTreeState().selected).toBe("u2");
	});

	it("换过滤会重新读树；选中项还在就保留，没了回落当前叶", () => {
		openSessionTree("c-1");
		receiveSessionTree(frame());
		selectSessionTreeNode("u1");
		expect(getSessionTreeState().selected).toBe("u1");
		setSessionTreeFilter("all");
		expect(sent.at(-1)).toEqual({ type: "get_session_tree", conversationId: "c-1", filter: "all" });
		receiveSessionTree(frame({ view: view({ filter: "all" }) }));
		expect(getSessionTreeState().selected).toBe("u1");
		// 仅提问视图里没有 u1 时回落当前叶
		setSessionTreeFilter("user");
		receiveSessionTree(
			frame({
				view: view({
					filter: "user",
					roots: [node("u9", { children: [] })],
					leafId: "u9",
				}),
			}),
		);
		expect(getSessionTreeState().selected).toBe("u9");
	});

	it("jump 发 navigate（带 summarize / label / filter），busy 期间不重复发", () => {
		openSessionTree("c-1");
		receiveSessionTree(frame());
		selectSessionTreeNode("u1");
		setSessionTreeSummarize(true);
		setSessionTreeLabel("  旧方案  ");
		jumpSessionTree();
		jumpSessionTree();
		expect(sent.filter((m) => m.type === "navigate_session_tree")).toEqual([
			{
				type: "navigate_session_tree",
				entryId: "u1",
				conversationId: "c-1",
				summarize: true,
				label: "旧方案",
				filter: "default",
			},
		]);
		expect(getSessionTreeState().busy).toBe(true);
	});

	it("自定义总结提示词只随 summarize 发出；未勾选时不带 customInstructions", () => {
		openSessionTree("c-1");
		receiveSessionTree(frame());
		selectSessionTreeNode("u1");
		setSessionTreeInstructions("  只保留改过的文件  ");
		jumpSessionTree();
		const first = sent.at(-1);
		if (first?.type !== "navigate_session_tree") throw new Error("expected navigate_session_tree");
		expect(first.customInstructions).toBeUndefined();
		receiveSessionTree(frame({ result: { ok: false } }));
		setSessionTreeSummarize(true);
		jumpSessionTree();
		const second = sent.at(-1);
		if (second?.type !== "navigate_session_tree") throw new Error("expected navigate_session_tree");
		expect(second.customInstructions).toBe("只保留改过的文件");
	});

	it("跳转成功：关面板、清草稿、回填编辑器（pi-web:fill）", () => {
		const dispatchEvent = vi.fn();
		vi.stubGlobal("window", { dispatchEvent });
		openSessionTree("c-1");
		receiveSessionTree(frame());
		selectSessionTreeNode("u1");
		jumpSessionTree();
		receiveSessionTree(frame({ result: { ok: true, editorText: "帮我看看" } }));
		const state = getSessionTreeState();
		expect(state.busy).toBe(false);
		expect(state.open).toBe(false);
		expect(state.summarize).toBe(false);
		expect(state.label).toBe("");
		expect(dispatchEvent).toHaveBeenCalledTimes(1);
		const event = dispatchEvent.mock.calls[0]?.[0] as CustomEvent<string>;
		expect(event.type).toBe("pi-web:fill");
		expect(event.detail).toBe("帮我看看");
	});

	it("跳转失败：面板保持打开，busy 复位，不回填", () => {
		const dispatchEvent = vi.fn();
		vi.stubGlobal("window", { dispatchEvent });
		openSessionTree("c-1");
		receiveSessionTree(frame());
		selectSessionTreeNode("u1");
		jumpSessionTree();
		receiveSessionTree(frame({ result: { ok: false } }));
		expect(getSessionTreeState().open).toBe(true);
		expect(getSessionTreeState().busy).toBe(false);
		expect(dispatchEvent).not.toHaveBeenCalled();
	});

	it("关闭面板后到达的迟到回执不产生副作用", () => {
		const dispatchEvent = vi.fn();
		vi.stubGlobal("window", { dispatchEvent });
		openSessionTree("c-1");
		receiveSessionTree(frame());
		selectSessionTreeNode("u1");
		jumpSessionTree();
		closeSessionTree();
		receiveSessionTree(frame({ result: { ok: true, editorText: "帮我看看" } }));
		expect(dispatchEvent).not.toHaveBeenCalled();
	});

	it("别的会话的帧不认领（切走之后的陈旧回复）", () => {
		openSessionTree("c-1");
		receiveSessionTree(frame({ view: view({ conversationId: "c-2" }) }));
		expect(getSessionTreeState().view).toBeNull();
		expect(getSessionTreeState().loading).toBe(true);
	});

	it("reset 清空视图与面板（切对话 / 切引擎）", () => {
		openSessionTree("c-1");
		receiveSessionTree(frame());
		resetSessionTree();
		const state = getSessionTreeState();
		expect(state.open).toBe(false);
		expect(state.view).toBeNull();
		expect(state.selected).toBeNull();
		expect(state.busy).toBe(false);
	});

	it("入口单源：重复 open 不产生第二份状态（只是再读一次树）", () => {
		openSessionTree("c-1");
		openSessionTree("c-1");
		expect(sent.filter((m) => m.type === "get_session_tree")).toHaveLength(2);
		receiveSessionTree(frame());
		expect(getSessionTreeState().open).toBe(true);
	});
});
