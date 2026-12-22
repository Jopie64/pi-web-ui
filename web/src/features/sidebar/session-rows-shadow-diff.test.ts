import { describe, expect, it } from "vitest";
import type { ConversationSummary, SessionSummary } from "../../types";
import type { ProjectTreeEntry } from "./project-tree";
import { diffSessionRowModels, renderedIdentitiesOf } from "./session-rows-shadow-diff";

function convRow(id: string, sessionId?: string): { c: ConversationSummary } {
	return {
		c: {
			id,
			title: id,
			cwd: "/proj/alpha",
			messageCount: 1,
			isStreaming: false,
			isSubagent: false,
			...(sessionId ? { sessionId } : {}),
		},
	};
}

function histRow(path: string, sessionId?: string): SessionSummary {
	return {
		path,
		firstMessage: path,
		messageCount: 1,
		modified: 1,
		...(sessionId ? { sessionId } : {}),
	};
}

function entry(over: {
	pNorm?: string;
	open?: string[];
	history?: string[];
	actuallyRunningCount?: number;
	unreadCount?: number;
}): ProjectTreeEntry {
	return {
		serverHasMore: false,
		p: { path: over.pNorm ?? "/proj/alpha", lastUsed: 1 },
		pNorm: over.pNorm ?? "/proj/alpha",
		active: true,
		isCollapsed: false,
		isLoadingSessions: false,
		pRunningRows: [],
		idleSessions: [],
		orderedBlocks: [
			...(over.open ?? []).map((id) => ({
				kind: "conversation" as const,
				target: convRow(id, id).c,
				rows: [convRow(id, id)] as never,
				key: 1,
			})),
			...(over.history ?? []).map((id) => ({
				kind: "session" as const,
				target: histRow(id, id),
				key: 2,
			})),
		],
		maxVisible: 200,
		hasMore: false,
		actuallyRunningCount: over.actuallyRunningCount ?? 0,
		unreadCount: over.unreadCount ?? 0,
	} as unknown as ProjectTreeEntry;
}

describe("session-rows-shadow-diff（flag 期间的客户端影子比对）", () => {
	it("两侧一致 → 空数组", () => {
		const a = [entry({ open: ["c-1"], history: ["u-2"] })];
		const b = [entry({ open: ["c-1"], history: ["u-2"] })];
		expect(diffSessionRowModels(a, b)).toEqual([]);
	});

	it("新路径少一行 → 报「少了」", () => {
		const a = [entry({ open: ["c-1"], history: ["u-2"] })];
		const b = [entry({ open: ["c-1"] })];
		const diffs = diffSessionRowModels(a, b);
		expect(diffs.join("\n")).toContain("少了 1 行");
		expect(diffs.join("\n")).toContain("u-2");
	});

	it("新路径多一行 → 报「多了」", () => {
		const a = [entry({ open: ["c-1"] })];
		const b = [entry({ open: ["c-1"], history: ["u-9"] })];
		expect(diffSessionRowModels(a, b).join("\n")).toContain("多了 1 行");
	});

	it("某一侧自己有重复行 → 报「重复行」", () => {
		const a = [entry({ open: ["c-1", "c-1"] })];
		const b = [entry({ open: ["c-1"] })];
		expect(diffSessionRowModels(a, b).join("\n")).toContain("旧路径自身有重复行");
	});

	it("项目头计数不一致 → 分别报在跑 / 未读", () => {
		const a = [entry({ open: ["c-1"], actuallyRunningCount: 2, unreadCount: 1 })];
		const b = [entry({ open: ["c-1"], actuallyRunningCount: 1, unreadCount: 3 })];
		const diffs = diffSessionRowModels(a, b).join("\n");
		expect(diffs).toContain("在跑计数 旧=2 新=1");
		expect(diffs).toContain("未读计数 旧=1 新=3");
	});

	it("只有一侧有某个项目 → 报出来", () => {
		const a = [entry({ pNorm: "/proj/alpha" }), entry({ pNorm: "/proj/beta" })];
		const b = [entry({ pNorm: "/proj/alpha" })];
		expect(diffSessionRowModels(a, b).join("\n")).toContain("/proj/beta");
	});

	it("同一行字段不同（pinned / 子代理数）→ 报「字段不同」", () => {
		const a = [entry({ open: ["c-1"], history: ["u-2"] })];
		const b = [entry({ open: ["c-1"], history: ["u-2"] })];
		// 改新侧打开行的 pinned
		b[0].orderedBlocks[0].kind === "conversation" &&
			((b[0].orderedBlocks[0] as { rows: { c: { pinned?: boolean } }[] }).rows[0].c.pinned = true);
		expect(diffSessionRowModels(a, b).join("\n")).toContain("行 c-1 字段不同");
	});

	it("历史行的子代理数不同 → 报「字段不同」", () => {
		const a = [entry({ history: ["u-2"] })];
		const b = [entry({ history: ["u-2"] })];
		(b[0].orderedBlocks[0].target as { subagentTotalCount?: number }).subagentTotalCount = 3;
		const diffs = diffSessionRowModels(a, b).join("\n");
		expect(diffs).toContain("行 u-2 字段不同");
		expect(diffs).toContain("subagents=3");
	});

	it("renderedIdentitiesOf：打开行与历史行都认 sessionId（缺省退回主键）", () => {
		const e = entry({ open: ["c-1"], history: ["u-2"] });
		expect(renderedIdentitiesOf(e)).toEqual(["c-1", "u-2"]);
	});
});
