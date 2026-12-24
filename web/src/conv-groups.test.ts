import { describe, expect, it } from "vitest";
import { sessionKeyOf } from "../../shared/session";
import type { SessionRow } from "../../shared/protocol";
import { buildConversationRows } from "./conv-groups";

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
		resident: true,
		activity: {},
		...over,
	};
}

describe("buildConversationRows（子代理徽标）", () => {
	it("子行不在行集里时按 lineage.childCount 出 hasKids / descendantCount", () => {
		// 父行驻留，子行是未驻留的历史子行（不在 convs 里）——徽标不能消失。
		const parent = row("p", { lineage: { depth: 0, childCount: 3 } });
		const rows = buildConversationRows([parent]);
		expect(rows).toHaveLength(1);
		expect(rows[0].hasKids).toBe(true);
		expect(rows[0].descendantCount).toBe(3);
	});

	it("子行在行集里时取两者较大值（跨引擎子行可能没计入 lineage）", () => {
		const parent = row("p", { lineage: { depth: 0, childCount: 1 } });
		const kid1 = row("k1", {
			resident: false,
			lineage: { parent: sessionKeyOf("pi", "p"), depth: 1, childCount: 0 },
		});
		const kid2 = row("k2", {
			resident: false,
			lineage: { parent: sessionKeyOf("pi", "p"), depth: 1, childCount: 0 },
		});
		const rows = buildConversationRows([parent, kid1, kid2]);
		expect(rows[0].hasKids).toBe(true);
		expect(rows[0].descendantCount).toBe(2);
	});

	it("折叠集合用父行 key.id：折叠后子行被隐藏", () => {
		const parent = row("p", { lineage: { depth: 0, childCount: 1 } });
		const kid = row("k", {
			resident: false,
			lineage: { parent: sessionKeyOf("pi", "p"), depth: 1, childCount: 0 },
		});
		const open = buildConversationRows([parent, kid], new Set());
		expect(open.map((r) => r.c.key.id)).toEqual(["p", "k"]);
		const collapsed = buildConversationRows([parent, kid], new Set(["p"]));
		expect(collapsed.map((r) => r.c.key.id)).toEqual(["p"]);
		expect(collapsed[0].isCollapsed).toBe(true);
	});

	it("没有子行也没有 childCount 时不出徽标", () => {
		const rows = buildConversationRows([row("solo")]);
		expect(rows[0].hasKids).toBe(false);
		expect(rows[0].descendantCount).toBe(0);
	});
});
