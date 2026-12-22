/**
 * 会话行投影的不变量（设计稿 §2 / §4）：
 * **一条会话一行** —— 盘上条目（`SessionIndex`）∪ 内存草稿（`ResidencyRegistry`）按 `SessionKey` 唯一，
 * 驻留只是行上的布尔值，血缘来自 `LineageIndex`。
 */
import { describe, expect, it } from "vitest";
import { sessionKeyOf } from "../shared/session.js";
import { LineageIndex } from "./lineage.js";
import { ResidencyRegistry } from "./residency.js";
import { buildSessionRows } from "./session-frame.js";
import { SessionIndex, type SessionRecord, type SessionSource } from "./session-index.js";

const PROJECT = "/proj/alpha";
const ENGINE = "codex" as const;

function rec(id: string, over: Partial<SessionRecord> = {}): SessionRecord {
	return {
		key: sessionKeyOf(ENGINE, id),
		project: PROJECT,
		title: id,
		messageCount: 1,
		modified: 1_000,
		persisted: true,
		...over,
	};
}

function indexOf(records: SessionRecord[]): SessionIndex {
	const source: SessionSource = { engine: ENGINE, list: () => records };
	return new SessionIndex({ sources: [source] });
}

describe("会话行投影（一条会话一行）", () => {
	it("盘上 + 内存同一条 → 只出一行，且 resident=true", () => {
		const index = indexOf([rec("a"), rec("b")]);
		const residency = new ResidencyRegistry();
		residency.open(sessionKeyOf(ENGINE, "a"));
		const rows = buildSessionRows({ project: PROJECT, index, residency });
		expect(rows.map((r) => r.key.id).sort()).toEqual(["a", "b"]);
		expect(rows.find((r) => r.key.id === "a")!.resident).toBe(true);
		expect(rows.find((r) => r.key.id === "b")!.resident).toBe(false);
	});

	it("内存独有（草稿）→ persisted=false，且与盘上条目同列", () => {
		const index = indexOf([rec("a")]);
		index.upsertDraft(rec("draft", { persisted: false, messageCount: 0 }));
		const rows = buildSessionRows({ project: PROJECT, index, residency: new ResidencyRegistry() });
		expect(rows.map((r) => r.key.id).sort()).toEqual(["a", "draft"]);
		expect(rows.find((r) => r.key.id === "draft")!.persisted).toBe(false);
	});

	it("父子边与 childCount 来自 LineageIndex", () => {
		const parent = sessionKeyOf(ENGINE, "a");
		const child = sessionKeyOf(ENGINE, "b");
		const lineage = new LineageIndex();
		lineage.setEdge(child, parent, 1);
		const rows = buildSessionRows({
			project: PROJECT,
			index: indexOf([rec("a"), rec("b")]),
			residency: new ResidencyRegistry(),
			lineage,
		});
		expect(rows.find((r) => r.key.id === "b")!.lineage).toEqual({ parent, depth: 1, childCount: 0 });
		expect(rows.find((r) => r.key.id === "a")!.lineage).toEqual({ depth: 0, childCount: 1 });
	});

	it("limit：一帧最多带 N 行（与旧 sessions 帧的分页口径一致）", () => {
		const index = indexOf([rec("a", { editedAt: 300 }), rec("b", { editedAt: 200 }), rec("c", { editedAt: 100 })]);
		const rows = buildSessionRows({
			project: PROJECT,
			index,
			residency: new ResidencyRegistry(),
			limit: 2,
		});
		expect(rows.map((r) => r.key.id)).toEqual(["a", "b"]);
	});

	it("同一会话在盘上与草稿里都出现时仍只出一行（草稿覆盖）", () => {
		const index = indexOf([rec("a", { title: "盘上" })]);
		index.upsertDraft(rec("a", { title: "内存里" }));
		const rows = buildSessionRows({ project: PROJECT, index, residency: new ResidencyRegistry() });
		expect(rows).toHaveLength(1);
		expect(rows[0].title).toBe("内存里");
	});
});
