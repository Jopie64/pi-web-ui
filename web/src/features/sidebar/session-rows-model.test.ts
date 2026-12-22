import { describe, expect, it } from "vitest";
import type { SessionRow } from "../../types";
import { sessionKeyOf } from "../../../../shared/session";
import { buildSessionRowItems, sessionRowFamily } from "./session-rows-model";

function row(id: string, over: Partial<SessionRow> & { resident?: boolean } = {}): SessionRow {
	const key = sessionKeyOf("codex", id);
	return {
		key,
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

const SCOPE = "all:/proj/alpha";

describe("session-rows-model（一条会话一行）", () => {
	it("族优先：驻留中的行排在历史行之上，哪怕历史行编辑时间更新", () => {
		const items = buildSessionRowItems(
			[row("history-new", { editedAt: 9_000 }), row("open-old", { resident: true, editedAt: 100 })],
			SCOPE,
		);
		expect(items.map((i) => i.row.key.id)).toEqual(["open-old", "history-new"]);
		expect(items.map((i) => i.family)).toEqual([0, 1]);
	});

	it("族内仍按 pinned → editedAt 排", () => {
		const items = buildSessionRowItems(
			[row("a", { editedAt: 500 }), row("b", { editedAt: 900 }), row("pinned", { editedAt: 100, pinned: true })],
			SCOPE,
		);
		expect(items.map((i) => i.row.key.id)).toEqual(["pinned", "b", "a"]);
	});

	it("血缘嵌套：子行紧跟在父行后面，depth 递增，childCount 来自 lineage", () => {
		const parentKey = sessionKeyOf("codex", "parent");
		const items = buildSessionRowItems(
			[
				row("parent", { lineage: { depth: 0, childCount: 2 }, resident: true }),
				row("child-b", { editedAt: 200, lineage: { parent: parentKey, depth: 1, childCount: 0 } }),
				row("child-a", { editedAt: 900, lineage: { parent: parentKey, depth: 1, childCount: 0 } }),
			],
			SCOPE,
		);
		expect(items.map((i) => [i.row.key.id, i.depth])).toEqual([
			["parent", 0],
			["child-a", 1],
			["child-b", 1],
		]);
		expect(items[0].childCount).toBe(2);
	});

	it("折叠：父行仍在，子行不展开", () => {
		const parentKey = sessionKeyOf("codex", "parent");
		const rows = [
			row("parent", { lineage: { depth: 0, childCount: 1 } }),
			row("child", { lineage: { parent: parentKey, depth: 1, childCount: 0 } }),
		];
		const collapsed = new Set(["codex:parent"]);
		const items = buildSessionRowItems(rows, SCOPE, { collapsed });
		expect(items.map((i) => i.row.key.id)).toEqual(["parent"]);
		expect(items[0].childCount).toBe(1);
	});

	it("父行不在这批里 → 子行当根行，不丢行", () => {
		const missingParent = sessionKeyOf("codex", "elsewhere");
		const items = buildSessionRowItems(
			[row("orphan", { lineage: { parent: missingParent, depth: 1, childCount: 0 } })],
			SCOPE,
		);
		expect(items.map((i) => [i.row.key.id, i.depth])).toEqual([["orphan", 0]]);
	});

	it("每条会话只出一行（同 key 重复输入也只留一行）", () => {
		const items = buildSessionRowItems([row("dup"), row("dup", { resident: true })], SCOPE);
		expect(items).toHaveLength(1);
	});

	it("sessionRowFamily：驻留中 = 0，其余 = 1", () => {
		expect(sessionRowFamily(row("a", { resident: true }))).toBe(0);
		expect(sessionRowFamily(row("b"))).toBe(1);
	});
});
