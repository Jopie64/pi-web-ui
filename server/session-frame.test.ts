import { describe, expect, it } from "vitest";
import type { ServerMessage } from "../shared/protocol.js";
import { sessionKeyOf } from "../shared/session.js";
import { LineageIndex } from "./lineage.js";
import { ResidencyRegistry } from "./residency.js";
import { buildSessionRows, emitSessionFrame } from "./session-frame.js";
import { SessionIndex, type SessionRecord, type SessionSource } from "./session-index.js";

const PROJECT = "/proj/alpha";
const A = sessionKeyOf("codex", "conv-a");
const B = sessionKeyOf("codex", "conv-b");

function rec(id: string, over: Partial<SessionRecord> = {}): SessionRecord {
	return {
		key: sessionKeyOf("codex", id),
		project: PROJECT,
		title: id,
		messageCount: 3,
		modified: 1_000,
		persisted: true,
		...over,
	};
}

function indexOf(records: SessionRecord[]): SessionIndex {
	const source: SessionSource = { engine: "codex", list: () => records };
	return new SessionIndex({ sources: [source] });
}

describe("SessionFrame（合成 SessionRow）", () => {
	it("resident 来自 ResidencyRegistry；lineage 来自 LineageIndex", () => {
		const index = indexOf([rec("conv-a"), rec("conv-b", { parent: A, depth: 1 })]);
		const residency = new ResidencyRegistry();
		residency.open(A);
		const lineage = new LineageIndex();
		lineage.setEdge(B, A, 1);

		const rows = buildSessionRows({ project: PROJECT, index, residency, lineage });
		const a = rows.find((r) => r.key.id === "conv-a")!;
		const b = rows.find((r) => r.key.id === "conv-b")!;
		expect(a.resident).toBe(true);
		expect(b.resident).toBe(false);
		expect(a.lineage).toEqual({ depth: 0, childCount: 1 });
		expect(b.lineage).toEqual({ parent: A, depth: 1, childCount: 0 });
	});

	it("没有父子关系时不出 lineage 字段", () => {
		const rows = buildSessionRows({
			project: PROJECT,
			index: indexOf([rec("conv-a")]),
			residency: new ResidencyRegistry(),
			lineage: new LineageIndex(),
		});
		expect(rows[0].lineage).toBeUndefined();
	});

	it("activity 由引擎回调给；缺省是空对象", () => {
		const rows = buildSessionRows({
			project: PROJECT,
			index: indexOf([rec("conv-a"), rec("conv-b")]),
			residency: new ResidencyRegistry(),
			activity: (key) => (key.id === "conv-a" ? { streaming: true } : undefined),
		});
		expect(rows.find((r) => r.key.id === "conv-a")!.activity).toEqual({ streaming: true });
		expect(rows.find((r) => r.key.id === "conv-b")!.activity).toEqual({});
	});

	it("displayName 缺省回落 title；空白 title 用默认名", () => {
		const rows = buildSessionRows({
			project: PROJECT,
			index: indexOf([rec("conv-a", { title: "修登录" }), rec("conv-b", { title: "  " })]),
			residency: new ResidencyRegistry(),
		});
		expect(rows.find((r) => r.key.id === "conv-a")!.displayName).toBe("修登录");
		expect(rows.find((r) => r.key.id === "conv-b")!.displayName).toBe("新对话");
	});

	it("草稿行（persisted:false）也在行列表里，且按 key 唯一", () => {
		const index = indexOf([rec("conv-a")]);
		index.upsertDraft(rec("conv-a", { title: "内存里那条" }));
		index.upsertDraft(rec("draft-1", { persisted: false, messageCount: 0 }));
		const rows = buildSessionRows({ project: PROJECT, index, residency: new ResidencyRegistry() });
		expect(rows.map((r) => r.key.id)).toEqual(["conv-a", "draft-1"]);
		expect(rows[0].title).toBe("内存里那条");
		expect(rows[0].persisted).toBe(false);
		expect(rows[1].persisted).toBe(false);
	});

	it("emitSessionFrame 发 session_rows", () => {
		const sent: ServerMessage[] = [];
		emitSessionFrame(
			{ send: (m) => sent.push(m) },
			{ project: PROJECT, index: indexOf([rec("conv-a")]), residency: new ResidencyRegistry() },
		);
		expect(sent).toHaveLength(1);
		const frame = sent[0];
		expect(frame.type).toBe("session_rows");
		if (frame.type !== "session_rows") throw new Error("unreachable");
		expect(frame.project).toBe(PROJECT);
		expect(frame.rows).toHaveLength(1);
	});
});

describe("SessionFrame · hasMore", () => {
	it("emitSessionFrame 把 hasMore 带进 session_rows 帧（缺省不带）", () => {
		const sent: ServerMessage[] = [];
		const index = indexOf([rec("conv-a")]);
		emitSessionFrame(
			{ send: (m) => sent.push(m) },
			{ project: PROJECT, index, residency: new ResidencyRegistry(), hasMore: true },
		);
		emitSessionFrame({ send: (m) => sent.push(m) }, { project: PROJECT, index, residency: new ResidencyRegistry() });
		const frames = sent.filter((m) => m.type === "session_rows");
		expect(frames[0]?.hasMore).toBe(true);
		expect(frames[1] && "hasMore" in frames[1] ? frames[1].hasMore : undefined).toBeUndefined();
	});
});
