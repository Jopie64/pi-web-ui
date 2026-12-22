import { describe, expect, it } from "vitest";
import { sessionKeyOf } from "../shared/session.js";
import { SessionIndex, type SessionRecord, type SessionSource } from "./session-index.js";

const PROJECT = "/proj/alpha";

function rec(id: string, over: Partial<SessionRecord> = {}): SessionRecord {
	return {
		key: sessionKeyOf("codex", id),
		project: PROJECT,
		title: id,
		messageCount: 1,
		modified: 1_000,
		persisted: true,
		...over,
	};
}

function countingSource(records: SessionRecord[], fingerprint?: () => string | undefined) {
	const state = { calls: 0 };
	const source: SessionSource = {
		engine: "codex",
		...(fingerprint ? { fingerprint: () => fingerprint() } : {}),
		list: () => {
			state.calls++;
			return records;
		},
	};
	return { source, state };
}

describe("SessionIndex（会话目录单源）", () => {
	it("list 合并盘上条目与内存草稿，按 SessionKey 唯一", () => {
		const { source } = countingSource([rec("a"), rec("b")]);
		const index = new SessionIndex({ sources: [source] });
		index.upsertDraft(rec("draft", { persisted: false }));
		expect(index.list(PROJECT).map((r) => r.key.id)).toEqual(["a", "b", "draft"]);
	});

	it("草稿覆盖同 key 的盘上条目（内存里那条更新）", () => {
		const { source } = countingSource([rec("a", { title: "盘上标题", persisted: true })]);
		const index = new SessionIndex({ sources: [source] });
		index.upsertDraft(rec("a", { title: "内存标题" }));
		const rows = index.list(PROJECT);
		expect(rows).toHaveLength(1);
		expect(rows[0].title).toBe("内存标题");
		expect(rows[0].persisted).toBe(false);
	});

	it("排序：用户创作时间降序（缺省回落最近活动），同刻按 key 稳定", () => {
		const { source } = countingSource([
			rec("old", { modified: 100 }),
			rec("edited", { modified: 100, editedAt: 900 }),
			rec("new", { modified: 500 }),
			rec("tie-b", { modified: 300 }),
			rec("tie-a", { modified: 300 }),
		]);
		const index = new SessionIndex({ sources: [source] });
		expect(index.list(PROJECT).map((r) => r.key.id)).toEqual(["edited", "new", "tie-a", "tie-b", "old"]);
	});

	it("目录指纹不变就不重新扫（mtime 未变时解析 0 份）", () => {
		let fp = "mtime-1";
		const { source, state } = countingSource([rec("a")], () => fp);
		const index = new SessionIndex({ sources: [source] });
		index.list(PROJECT);
		index.list(PROJECT);
		index.list(PROJECT);
		expect(state.calls).toBe(1);
		fp = "mtime-2";
		index.list(PROJECT);
		expect(state.calls).toBe(2);
	});

	it("invalidate 强制重扫", () => {
		const { source, state } = countingSource([rec("a")], () => "mtime-1");
		const index = new SessionIndex({ sources: [source] });
		index.list(PROJECT);
		index.invalidate(PROJECT);
		index.list(PROJECT);
		expect(state.calls).toBe(2);
	});

	it("任一 source 没有指纹 → 每次都重扫（宁可多扫，不吃陈旧目录）", () => {
		const { source, state } = countingSource([rec("a")]);
		const index = new SessionIndex({ sources: [source] });
		index.list(PROJECT);
		index.list(PROJECT);
		expect(state.calls).toBe(2);
	});

	it("多个 source 合并且各自标 engine", () => {
		const codex = countingSource([rec("shared-id")]);
		const piRecords: SessionRecord[] = [rec("shared-id", { key: sessionKeyOf("pi", "shared-id") })];
		const pi = countingSource(piRecords);
		const index = new SessionIndex({ sources: [codex.source, pi.source] });
		const rows = index.list(PROJECT);
		// 同 id 不同引擎是两条会话（SessionKey 带 engine）
		expect(rows.map((r) => `${r.key.engine}:${r.key.id}`).sort()).toEqual(["codex:shared-id", "pi:shared-id"]);
	});

	it("one()：草稿优先；给了 project 就查目录；不给则查已扫过的缓存", () => {
		const { source } = countingSource([rec("a")], () => "mtime-1");
		const index = new SessionIndex({ sources: [source] });
		expect(index.one(sessionKeyOf("codex", "a"), PROJECT)?.key.id).toBe("a");
		expect(index.one(sessionKeyOf("codex", "a"))?.key.id).toBe("a");
		index.upsertDraft(rec("d"));
		expect(index.one(sessionKeyOf("codex", "d"))?.persisted).toBe(false);
		expect(index.one(sessionKeyOf("codex", "missing"))).toBeUndefined();
	});

	it("one()：没给 project 也没扫过目录 → 查不到（只认草稿与缓存）", () => {
		const { source } = countingSource([rec("a")]);
		const index = new SessionIndex({ sources: [source] });
		expect(index.one(sessionKeyOf("codex", "a"))).toBeUndefined();
		expect(index.one(sessionKeyOf("codex", "a"), PROJECT)?.key.id).toBe("a");
	});

	it("dropDraft 摘掉草稿", () => {
		const { source } = countingSource([]);
		const index = new SessionIndex({ sources: [source] });
		index.upsertDraft(rec("d"));
		expect(index.dropDraft(sessionKeyOf("codex", "d"))).toBe(true);
		expect(index.list(PROJECT)).toEqual([]);
	});

	it("lineage()：目录条目的 parent 是血缘唯一写入源，childCount 反查算好", () => {
		const parentKey = sessionKeyOf("codex", "parent");
		const childKey = sessionKeyOf("codex", "child");
		const { source } = countingSource([rec("parent"), rec("child", { parent: parentKey, depth: 1 })]);
		const index = new SessionIndex({ sources: [source] });
		index.list(PROJECT);
		index.upsertDraft(rec("draft-child", { persisted: false, parent: parentKey, depth: 1 }));

		const lineage = index.lineage();
		expect(lineage.parentOf(childKey)?.id).toBe("parent");
		expect(lineage.parentOf(parentKey)).toBeUndefined();
		expect(lineage.childCount(parentKey)).toBe(2);
		expect(lineage.depthOf(childKey)).toBe(1);
	});
});
