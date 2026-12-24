import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import type { ServerMessage, SessionTreeEntry, SessionTreeView } from "../../../../../shared/protocol.js";
import { createSessionEditor, type EditSessionHost } from "../../adapters/sdk/session-edits.js";
import type { Conversation, ConversationRegistry } from "../../kernel/conversation/index.js";
import { createSessionTreeHandlers } from "./tree.js";

function userMessage(text: string) {
	return { role: "user" as const, content: text, timestamp: Date.now() };
}

/**
 * 用真 SDK 的 `SessionManager` 造一份带分支 + 压缩 + 标签 + 自定义条目的转录，
 * 钉住「适配器 → 模型 → 域」这一整条读路径（叶链：u1 → u2 → c1 → u3；a1 是被放弃的分支）。
 */
function transcript() {
	const manager = SessionManager.inMemory("/proj");
	const u1 = manager.appendMessage(userMessage("第一条") as never);
	const a1 = manager.appendMessage(userMessage("岔路回复") as never);
	manager.branch(u1); // 回到岔路点，长第二条分支
	const u2 = manager.appendMessage(userMessage("走另一条路") as never);
	const c1 = manager.appendCompaction("上下文已压缩", u2, 1200);
	const u3 = manager.appendMessage(userMessage("压缩之后") as never);
	const custom = manager.appendCustomEntry("keel/reask", {});
	manager.appendLabelChange(u1, "起点");
	manager.appendLabelChange(u1, "旧标签");
	return { manager, ids: { u1, a1, u2, c1, u3, custom } };
}

function harness() {
	const { manager, ids } = transcript();
	const host = {
		isStreaming: false,
		sessionFile: undefined,
		sessionManager: manager,
		abort: () => {},
		clearQueue: () => ({ steering: [], followUp: [] }),
		reload: async () => {},
		refreshContext: () => {},
		sendCustomMessage: async () => {},
		messages: [],
	} as unknown as EditSessionHost;
	const editor = createSessionEditor(host);
	const conv = { id: "c-1", meta: { id: "c-1", cwd: "/proj" } } as unknown as Conversation;
	const registry = {
		get: (id: string) => (id === conv.id ? conv : undefined),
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
		flushSnapshot: () => {},
	});
	return { handlers, frames, manager, ids };
}

function flatten(nodes: readonly SessionTreeEntry[]): SessionTreeEntry[] {
	return nodes.flatMap((node) => [node, ...flatten(node.children)]);
}

function viewOf(frames: readonly ServerMessage[]): SessionTreeView {
	const frame = frames.find((msg) => msg.type === "session_tree");
	if (!frame || frame.type !== "session_tree") throw new Error("expected session_tree frame");
	return frame.view;
}

describe("会话树 · 真 SDK 条目", () => {
	it("读树：压缩条目与分支都在，压缩之前的节点仍在树上，活动路径跟着叶走", () => {
		const { handlers, frames, ids } = harness();
		handlers.getSessionTree("c-1", "default");
		const view = viewOf(frames);
		expect(view.supported).toBe(true);
		// 叶指针停在 label 元数据条目上时，「当前节点」往上找到第一个真节点
		expect(view.leafId).toBe(ids.custom);
		const all = flatten(view.roots);
		// 压缩条目是节点，压缩之前的 u2 仍在树上（issue #1231 的「跳到压缩之前」）
		expect(all.find((n) => n.id === ids.c1)?.kind).toBe("compaction");
		expect(all.find((n) => n.id === ids.c1)?.preview).toBe("上下文已压缩");
		expect(all.find((n) => n.id === ids.u2)?.active).toBe(true);
		expect(all.find((n) => n.id === ids.u3)?.active).toBe(true);
		// 被放弃的那条分支也还在树上，但不在活动路径
		expect(all.find((n) => n.id === ids.a1)?.active).toBe(false);
		// 标签取最后一次
		expect(all.find((n) => n.id === ids.u1)?.label).toBe("旧标签");
		// 预览来自消息正文
		expect(all.find((n) => n.id === ids.u1)?.preview).toBe("第一条");
		// 总数不含 label 元数据条目（u1 / a1 / u2 / c1 / u3 / custom = 6）
		expect(view.total).toBe(6);
		expect(view.depth).toBe(5); // u1 → u2 → c1 → u3 → custom（不含 label 元数据）
	});

	it("过滤：没有 display 的自定义条目默认隐藏（计入 hidden），「全部」才看得见", () => {
		const { handlers, frames, ids } = harness();
		handlers.getSessionTree("c-1", "default");
		const visible = flatten(viewOf(frames).roots);
		expect(visible.some((n) => n.id === ids.custom)).toBe(false);
		expect(visible.find((n) => n.id === ids.u3)?.hidden).toBe(1);
		frames.length = 0;
		handlers.getSessionTree("c-1", "all");
		const all = flatten(viewOf(frames).roots);
		expect(all.some((n) => n.id === ids.custom)).toBe(true);
		// label 条目自己永远不成节点（值是贴在目标上的）
		expect(all.filter((n) => n.kind === "other")).toHaveLength(0);
	});

	it("仅提问：压缩条目被折叠，只剩 user 消息", () => {
		const { handlers, frames } = harness();
		handlers.getSessionTree("c-1", "user");
		const users = flatten(viewOf(frames).roots);
		expect(users.every((n) => n.kind === "message" && n.role === "user")).toBe(true);
		expect(users.some((n) => n.kind === "compaction")).toBe(false);
	});
});
