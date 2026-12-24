import { describe, expect, it, vi } from "vitest";
import { createSessionEditor, type EditSessionHost } from "./session-edits.js";

const ENTRIES = [
	{
		type: "message",
		id: "u1",
		parentId: null,
		timestamp: "2026-12-24T06:02:00.000Z",
		message: { role: "user", content: "帮我看看" },
	},
	{
		type: "compaction",
		id: "c1",
		parentId: "u1",
		timestamp: "2026-12-24T06:30:00.000Z",
		summary: "上下文已压缩",
		firstKeptEntryId: "u1",
		tokensBefore: 1000,
	},
	{
		type: "branch_summary",
		id: "s1",
		parentId: "c1",
		timestamp: "2026-12-24T06:31:00.000Z",
		fromId: "u1",
		summary: "分支总结",
	},
	{
		type: "label",
		id: "l1",
		parentId: "s1",
		timestamp: "2026-12-24T06:32:00.000Z",
		targetId: "u1",
		label: "重要",
	},
	{
		type: "custom_message",
		id: "m1",
		parentId: "l1",
		timestamp: "2026-12-24T06:33:00.000Z",
		customType: "keel/note",
		content: "扩展注入",
		display: true,
	},
];

function hostOf(overrides: Partial<EditSessionHost> = {}) {
	const navigateTree = vi.fn(async () => ({ cancelled: false, editorText: "帮我看看" }));
	const manager = {
		buildContextEntries: () => [ENTRIES[0]],
		getBranch: () => ENTRIES,
		getEntry: (id: string) => ENTRIES.find((entry) => entry.id === id),
		getLeafId: () => "m1",
		buildSessionProjection: () => ({ entries: [] }),
		getEntries: () => ENTRIES,
		branch: vi.fn(),
		resetLeaf: vi.fn(),
		appendCustomEntry: vi.fn(),
		appendContextEdit: vi.fn(),
		setSessionFile: vi.fn(),
	};
	const host = {
		isStreaming: false,
		sessionFile: "/tmp/s.jsonl",
		sessionManager: manager,
		abort: vi.fn(),
		clearQueue: vi.fn(),
		reload: vi.fn(),
		refreshContext: vi.fn(),
		sendCustomMessage: vi.fn(),
		navigateTree,
		messages: [],
		...overrides,
	};
	return { host: host as unknown as EditSessionHost, navigateTree, manager };
}

describe("createSessionEditor · 会话树窄面", () => {
	it("allEntries 读原始条目（含压缩 / 分支总结 / 标签 / 自定义消息）并带出树要的字段", () => {
		const { host } = hostOf();
		const entries = createSessionEditor(host).allEntries?.() ?? [];
		expect(entries.map((entry) => entry.id)).toEqual(["u1", "c1", "s1", "l1", "m1"]);
		expect(entries[1]).toMatchObject({ type: "compaction", summary: "上下文已压缩" });
		expect(entries[2]).toMatchObject({ type: "branch_summary", summary: "分支总结" });
		expect(entries[3]).toMatchObject({ type: "label", targetId: "u1", label: "重要" });
		expect(entries[4]).toMatchObject({ type: "custom_message", content: "扩展注入", display: true });
		expect(entries[0]?.timestamp).toBe(Date.parse("2026-12-24T06:02:00.000Z"));
	});

	it("allEntries 走 getEntries（不是压缩感知的 buildContextEntries）", () => {
		const { host } = hostOf();
		const editor = createSessionEditor(host);
		expect(editor.contextEntries()).toHaveLength(1);
		expect(editor.allEntries?.()).toHaveLength(5);
	});

	it("navigateTree 直通 SDK：选项原样传，结果收窄成 TurnNavigateResult", async () => {
		const { host, navigateTree } = hostOf();
		const result = await createSessionEditor(host).navigateTree?.("u1", { summarize: true, label: "旧方案" });
		expect(navigateTree).toHaveBeenCalledWith("u1", { summarize: true, label: "旧方案" });
		expect(result).toEqual({ cancelled: false, editorText: "帮我看看" });
	});

	it("customInstructions 原样传给 SDK 的 navigateTree", async () => {
		const { host, navigateTree } = hostOf();
		await createSessionEditor(host).navigateTree?.("u1", {
			summarize: true,
			customInstructions: "只保留改过的文件",
		});
		expect(navigateTree).toHaveBeenCalledWith("u1", {
			summarize: true,
			customInstructions: "只保留改过的文件",
		});
	});

	it("navigateTree 没带选项时也不多传字段（避免把 undefined 写进 SDK 的默认值）", async () => {
		const { host, navigateTree } = hostOf();
		await createSessionEditor(host).navigateTree?.("u1");
		expect(navigateTree).toHaveBeenCalledWith("u1", {});
	});

	it("宿主没接 navigateTree：调用就抛，不假装成功", async () => {
		const { host } = hostOf({ navigateTree: undefined });
		await expect(createSessionEditor(host).navigateTree?.("u1")).rejects.toThrow("not available");
	});
});
