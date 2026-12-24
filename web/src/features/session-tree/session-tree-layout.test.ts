import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionTreeEntry } from "../../types";
import {
	buildSessionTreeLayout,
	clampTreeWidth,
	isToolOnlyMessage,
	readTreeWidth,
	saveTreeWidth,
	shortBranchLabel,
	TREE_DEFAULT_WIDTH,
	TREE_MAX_WIDTH,
	TREE_MIN_WIDTH,
	treeBranchColor,
	treeGutterWidth,
} from "./session-tree-layout";

function entry(id: string, extra: Partial<SessionTreeEntry> = {}): SessionTreeEntry {
	return {
		id,
		kind: "message",
		role: "user",
		preview: id,
		active: false,
		hidden: 0,
		abandons: 0,
		fillsEditor: false,
		children: [],
		...extra,
	};
}

function rowIds(layout: ReturnType<typeof buildSessionTreeLayout>): string[] {
	return layout.items.flatMap((item) => (item.type === "row" ? [item.row.node.id] : [`#${item.treeIndex}`]));
}

function stubStorage() {
	const store = new Map<string, string>();
	const localStorage = {
		getItem: (key: string) => store.get(key) ?? null,
		setItem: (key: string, value: string) => void store.set(key, value),
	};
	vi.stubGlobal("localStorage", localStorage);
	vi.stubGlobal("window", { innerWidth: 1280 });
	return store;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("buildSessionTreeLayout（侧支就地展开 + 泳道）", () => {
	it("侧支紧贴分叉点展开，主干在它后面继续；泳道 0/1 与真实层级各算各的", () => {
		const side2 = entry("side2", { role: "assistant" });
		const side = entry("side", { role: "user", children: [side2] });
		const leaf = entry("leaf", { role: "assistant", active: true });
		const trunk = entry("trunk", { role: "assistant", active: true, children: [leaf] });
		const root = entry("root", { role: "user", active: true, children: [trunk, side] });

		const layout = buildSessionTreeLayout([root]);

		expect(rowIds(layout)).toEqual(["root", "side", "side2", "trunk", "leaf"]);
		expect(layout.shown).toBe(5);
		expect(layout.maxLane).toBe(1);
		expect(layout.rows.map((row) => row.lane)).toEqual([0, 1, 1, 0, 0]);
		// 层级仍报真实结构深度：侧支根和主干子节点同为第 2 层，side2 第 3 层
		expect(layout.rows.map((row) => row.level)).toEqual([1, 2, 3, 2, 3]);
		expect(layout.rows.map((row) => row.isBranchRoot)).toEqual([false, true, false, false, false]);
		expect(layout.rows.map((row) => row.branchId)).toEqual([
			"tree:root",
			"branch:side",
			"branch:side",
			"tree:root",
			"tree:root",
		]);
		expect(layout.branches.map((b) => [b.id, b.isRootTree, b.colorIndex, b.count, b.active])).toEqual([
			["tree:root", true, 0, 3, true],
			["branch:side", false, 1, 2, false],
		]);
		expect(layout.edges.map((e) => [e.from, e.to, e.branchId, e.active])).toEqual([
			[0, 1, "branch:side", false],
			[1, 2, "branch:side", false],
			[0, 3, "tree:root", true],
			[3, 4, "tree:root", true],
		]);
	});

	it("内联子项（工具结果 / 状态条目）留在同一泳道与分支，不新建侧支", () => {
		const toolResult = entry("tr", { role: "toolResult" });
		const state = entry("st", { kind: "custom", role: undefined, preview: "模型切换" });
		const assistant = entry("a", { role: "assistant", active: true });
		const root = entry("root", { role: "user", active: true, children: [toolResult, state, assistant] });

		const layout = buildSessionTreeLayout([root]);

		expect(rowIds(layout)).toEqual(["root", "tr", "st", "a"]);
		expect(layout.rows.map((row) => row.lane)).toEqual([0, 0, 0, 0]);
		expect(layout.rows.every((row) => row.branchId === "tree:root" && !row.isBranchRoot)).toBe(true);
		expect(layout.branches).toHaveLength(1);
		expect(layout.branches[0]?.count).toBe(4);
		expect(layout.maxLane).toBe(0);
	});

	it("折叠节点后，它的后代与侧支一起消失；分支计数、泳道跟着缩", () => {
		const side = entry("side", { role: "user", children: [entry("side2", { role: "assistant" })] });
		const trunk = entry("trunk", {
			role: "assistant",
			active: true,
			children: [entry("leaf", { role: "assistant", active: true })],
		});
		const root = entry("root", { role: "user", active: true, children: [trunk, side] });

		const sideCollapsed = buildSessionTreeLayout([root], new Set(["side"]));
		expect(rowIds(sideCollapsed)).toEqual(["root", "side", "trunk", "leaf"]);
		expect(sideCollapsed.branches.map((b) => [b.id, b.count])).toEqual([
			["tree:root", 3],
			["branch:side", 1],
		]);
		expect(sideCollapsed.rows[1]?.collapsed).toBe(true);

		const rootCollapsed = buildSessionTreeLayout([root], new Set(["root"]));
		expect(rowIds(rootCollapsed)).toEqual(["root"]);
		expect(rootCollapsed.maxLane).toBe(0);
		expect(rootCollapsed.edges).toEqual([]);
		expect(rootCollapsed.branches.map((b) => [b.id, b.count, b.active])).toEqual([["tree:root", 1, true]]);
	});

	it("多棵树：第二棵起插 divider，颜色序号接着排，divider 带节点数与活动状态", () => {
		const root1 = entry("r1", { active: true, children: [entry("a1", { role: "assistant", active: true })] });
		const root2 = entry("r2", { children: [entry("b1", { children: [entry("b2")] })] });

		const layout = buildSessionTreeLayout([root1, root2]);

		expect(rowIds(layout)).toEqual(["r1", "a1", "#2", "r2", "b1", "b2"]);
		const divider = layout.items[2];
		if (divider?.type !== "divider") throw new Error("expected divider");
		expect(divider).toMatchObject({ treeIndex: 2, branchId: "tree:r2", count: 3, active: false });
		expect(layout.branches.map((b) => [b.id, b.isRootTree, b.colorIndex, b.count, b.active])).toEqual([
			["tree:r1", true, 0, 2, true],
			["tree:r2", true, 1, 3, false],
		]);
		expect(layout.rows.slice(2).map((row) => row.treeIndex)).toEqual([2, 2, 2]);
		expect(layout.rows.find((row) => row.node.id === "r2")?.level).toBe(1);
		expect(layout.rows.find((row) => row.node.id === "b2")?.level).toBe(3);
	});

	it("没有 active 子节点时，首个非内联子节点当主干，其余非内联子节点仍是侧支", () => {
		const toolResult = entry("tr", { role: "toolResult" });
		const continuation = entry("c", { role: "assistant", children: [entry("c2", { role: "assistant" })] });
		const alt = entry("alt", { role: "user" });
		const root = entry("root", { role: "assistant", children: [toolResult, continuation, alt] });

		const layout = buildSessionTreeLayout([root]);

		expect(rowIds(layout)).toEqual(["root", "tr", "alt", "c", "c2"]);
		expect(layout.rows.map((row) => row.lane)).toEqual([0, 0, 1, 0, 0]);
		expect(layout.rows.find((row) => row.node.id === "alt")?.isBranchRoot).toBe(true);
	});
});

describe("分支工具函数", () => {
	it("颜色循环、gutter 随泳道变宽并封底", () => {
		expect(treeBranchColor(0)).toBe("#a78bfa");
		expect(treeBranchColor(8)).toBe("#a78bfa");
		expect(treeBranchColor(-1)).toBe("#4ade80");
		expect(treeGutterWidth(0)).toBe(46);
		expect(treeGutterWidth(1)).toBe(48);
		expect(treeGutterWidth(3)).toBe(76);
		expect(treeGutterWidth(-2)).toBe(46);
	});

	it("分支短名压单行并截断；空文本回空串", () => {
		expect(shortBranchLabel("  先讲一下\n握手流程  ")).toBe("先讲一下 握手流程");
		expect(shortBranchLabel("短名")).toBe("短名");
		expect(shortBranchLabel("   ")).toBe("");
		expect(shortBranchLabel("一二三四五六", 4)).toBe("一二三四…");
	});

	it("只有无正文且带工具名的 assistant 消息才算工具调用行", () => {
		expect(isToolOnlyMessage(entry("x", { role: "assistant", preview: "", tools: ["bash", "read"] }))).toBe(true);
		expect(isToolOnlyMessage(entry("x", { role: "assistant", preview: "有正文", tools: ["bash"] }))).toBe(false);
		expect(isToolOnlyMessage(entry("x", { role: "user", preview: "", tools: ["bash"] }))).toBe(false);
		expect(isToolOnlyMessage(entry("x", { role: "assistant", preview: "", tools: [] }))).toBe(false);
	});
});

describe("clampTreeWidth", () => {
	it("夹在 [最小, 最大] 之间，且不超过视口（左侧要留遮罩区）", () => {
		expect(clampTreeWidth(100, 1280)).toBe(TREE_MIN_WIDTH);
		expect(clampTreeWidth(600, 1280)).toBe(600);
		expect(clampTreeWidth(2000, 1280)).toBe(TREE_MAX_WIDTH);
		expect(clampTreeWidth(2000, 800)).toBe(704); // 800 - 96
		expect(clampTreeWidth(500, 300)).toBe(TREE_MIN_WIDTH); // 视口很窄也不低于最小值
		expect(clampTreeWidth(520.4, 1280)).toBe(520);
	});
});

describe("抽屉宽度持久化", () => {
	it("没存过 → 默认宽；存过 → 读回并夹取", () => {
		const store = stubStorage();
		expect(readTreeWidth()).toBe(TREE_DEFAULT_WIDTH);
		saveTreeWidth(640);
		expect(store.get("pi-web-ui:session-tree:width")).toBe("640");
		expect(readTreeWidth()).toBe(640);
		store.set("pi-web-ui:session-tree:width", "99999");
		expect(readTreeWidth()).toBe(TREE_MAX_WIDTH);
	});

	it("存储不可用（隐私模式 / 无 localStorage）时不抛，回落默认值", () => {
		vi.stubGlobal("window", { innerWidth: 1280 });
		vi.stubGlobal("localStorage", undefined);
		expect(readTreeWidth()).toBe(TREE_DEFAULT_WIDTH);
		expect(() => saveTreeWidth(600)).not.toThrow();
	});
});
