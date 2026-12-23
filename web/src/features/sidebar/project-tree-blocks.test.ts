import { describe, expect, it } from "vitest";
import type { SessionRow } from "../../types";
import { sessionKeyOf } from "../../../../shared/session";
import { buildProjectBlocks, filterProjectTreeViews } from "./project-tree";
import type { ConvRowItem } from "../../conv-groups";

const SCOPE = "all:/proj/alpha";

function row(id: string, over: Partial<SessionRow> = {}): SessionRow {
	return {
		key: sessionKeyOf("pi", id),
		project: "/proj/alpha",
		title: id,
		displayName: id,
		firstMessage: id,
		messageCount: 1,
		modified: 1_000,
		pinned: false,
		persisted: true,
		resident: false,
		activity: {},
		...over,
	};
}

function item(r: SessionRow, depth = 0): ConvRowItem {
	return {
		c: r,
		depth,
		hasKids: false,
		isCollapsed: false,
		descendantCount: 0,
		hasStreaming: false,
		hasError: false,
		hasQuestion: false,
	};
}

describe("buildProjectBlocks（一条会话一行）", () => {
	it("同一会话不会出两块（打开行与历史行互斥）", () => {
		const blocks = buildProjectBlocks([item(row("a", { resident: true }))], [row("b")], SCOPE);
		const ids = blocks.map((b) => (b.kind === "conversation" ? b.target.key.id : b.target.key.id));
		expect(ids).toEqual(["a", "b"]);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it("pinned 优先（族内按排序单源）", () => {
		const blocks = buildProjectBlocks(
			[],
			[row("older-pinned", { pinned: true, modified: 100 }), row("newer", { modified: 900 })],
			SCOPE,
		);
		expect(blocks.map((b) => b.target.key.id)).toEqual(["older-pinned", "newer"]);
	});

	it("新空白对话恒置顶（排在置顶与最近历史之前）", () => {
		const blank = row("new-blank", {
			title: "新对话",
			displayName: "新对话",
			firstMessage: "",
			messageCount: 0,
			persisted: false,
			resident: true,
			modified: 0,
		});
		const blocks = buildProjectBlocks(
			[item(blank)],
			[row("pinned-hist", { pinned: true, editedAt: 5_000 }), row("recent-hist", { editedAt: 9_000 })],
			SCOPE,
		);
		expect(blocks.map((b) => b.target.key.id)).toEqual(["new-blank", "pinned-hist", "recent-hist"]);
	});

	it("血缘嵌套：子块挂在父块后面，并按父的 depth 推子行 depth", () => {
		const parent = row("parent", { resident: true });
		const child = row("child", { lineage: { parent: parent.key, depth: 1, childCount: 0 } });
		const blocks = buildProjectBlocks([item(parent), item(child, 0)], [], SCOPE);
		expect(blocks.map((b) => b.target.key.id)).toEqual(["parent", "child"]);
	});

	it("父块折叠时整族隐藏", () => {
		const parent = row("parent", { resident: true });
		const child = row("child", { lineage: { parent: parent.key, depth: 1, childCount: 0 } });
		const blocks = buildProjectBlocks([item(parent), item(child)], [], SCOPE, new Set([parent.key.id]));
		expect(blocks.map((b) => b.target.key.id)).toEqual(["parent"]);
	});

	it("点开 1 条历史对话变成运行行时，总可见条数仍保持 maxVisible 不在底部多冒出第 6 条", () => {
		const running = row("h1", { resident: true, editedAt: 5_000 });
		const idle = ["h2", "h3", "h4", "h5", "h6"].map((id, i) => row(id, { editedAt: 4_000 - i * 100 }));
		const orderedBlocks = buildProjectBlocks([item(running)], idle, SCOPE);
		const views = filterProjectTreeViews({
			projectTreeModel: [
				{
					serverHasMore: false,
					p: { path: "/proj/alpha", name: "alpha" } as any,
					pNorm: "/proj/alpha",
					active: true,
					isCollapsed: false,
					isLoadingSessions: false,
					pRunningRows: [item(running)],
					idleSessions: idle,
					orderedBlocks,
					maxVisible: 5,
					idleQuota: 4,
					hasMore: true,
					actuallyRunningCount: 0,
					unreadCount: 0,
				},
			],
			envFilter: "all",
			filterText: "",
			parseProjectEnv: (_path, name) => ({ isRemote: false, label: name }),
			projectDisplayName: (p) => p.name ?? "",
			renameOverrides: {},
			displayName: (s) => s.displayName,
		});
		expect(views[0]?.orderedBlocks.map((b) => b.target.key.id)).toEqual(["h1", "h2", "h3", "h4", "h5"]);
	});
});
