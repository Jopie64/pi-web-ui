/**
 * 影子一致性（P0 验收，设计稿 §4 / §5）：
 * 同一次状态快照下，**新投影**（`SessionIndex` + `SessionFrame` → 一条会话一行）与
 * **旧投影**（`conversations` 打开行 + `sessions` 历史行，行归属由 `conversationRowKind` 裁定）
 * 覆盖的会话集合必须相等，且两边都不重复。
 *
 * 旧投影按 main 上的 universal 口径镜像：`isSubagent` / `parentId` / `pinned` / `isEphemeral` /
 * `hasQuestion` / `hasHistoryRow`（= 这一页发过它）/ `forceOpen`（有子代理挂在它名下）。
 */
import { describe, expect, it } from "vitest";
import { conversationRowKind } from "../shared/conversation-rows.js";
import { sessionKeyOf } from "../shared/session.js";
import { LineageIndex } from "./lineage.js";
import { ResidencyRegistry } from "./residency.js";
import { buildSessionRows } from "./session-frame.js";
import { SessionIndex, type SessionRecord, type SessionSource } from "./session-index.js";

const PROJECT = "/proj/alpha";
const ENGINE = "codex" as const;

interface FixtureSession {
	id: string;
	title: string;
	/** 盘上有转录 */
	persisted: boolean;
	/** 内存里装着（打开过 / 持有租约） */
	inMemory: boolean;
	/** 一次性子代理（不落盘） */
	subagent?: boolean;
	ephemeral?: boolean;
	parentId?: string;
	modified: number;
	editedAt?: number;
}

const FIXTURE: FixtureSession[] = [
	// 既落盘又在内存：旧模型里由历史行代表（rowKind=history）
	{ id: "a-open-and-disk", title: "修登录", persisted: true, inMemory: true, modified: 500, editedAt: 900 },
	// 只在盘上：历史行
	{ id: "b-disk-only", title: "旧会话", persisted: true, inMemory: false, modified: 400 },
	// 纯内存草稿（空白对话）
	{ id: "c-draft", title: "新对话", persisted: false, inMemory: true, modified: 300 },
	// 一次性子代理（不落盘）：旧模型里自占一行
	{
		id: "d-ephemeral",
		title: "子代理",
		persisted: false,
		inMemory: true,
		subagent: true,
		ephemeral: true,
		parentId: "a-open-and-disk",
		modified: 350,
	},
	// 落盘的持久子代理：旧模型里 isSubagent 让它自占一行
	{
		id: "e-persisted-subagent",
		title: "子代理 2",
		persisted: true,
		inMemory: true,
		subagent: true,
		parentId: "a-open-and-disk",
		modified: 360,
	},
];

/** 旧投影：谁被画成行（会话 id 列表，按旧模型去重）。 */
function oldProjectionIds(fixture: FixtureSession[]): string[] {
	const diskIds = new Set(fixture.filter((s) => s.persisted).map((s) => s.id));
	// main 上 universal 的 forceOpen：listed 里有谁的 subagentParentId 指向它
	const subagentParentIds = new Set(fixture.filter((s) => s.inMemory && s.parentId).map((s) => s.parentId as string));
	const ids: string[] = [];
	const drawn = new Set<string>();
	for (const s of fixture) {
		if (!s.inMemory) continue;
		const rowKind = conversationRowKind({
			isStreaming: false,
			isSubagent: Boolean(s.subagent),
			parentId: s.parentId,
			pinned: false,
			isEphemeral: Boolean(s.ephemeral),
			hasQuestion: false,
			hasHistoryRow: diskIds.has(s.id),
			forceOpen: subagentParentIds.has(s.id),
		});
		if (rowKind !== "open") continue;
		ids.push(s.id);
		drawn.add(s.id);
	}
	// 历史行：盘上有、且没被打开行代表的
	for (const s of fixture) {
		if (!s.persisted) continue;
		if (drawn.has(s.id)) continue;
		ids.push(s.id);
		drawn.add(s.id);
	}
	return ids;
}

/** 新投影：SessionIndex（盘 + 草稿）→ SessionFrame → 行。 */
function newProjectionIds(fixture: FixtureSession[]): string[] {
	const records: SessionRecord[] = fixture
		.filter((s) => s.persisted)
		.map((s) => ({
			key: sessionKeyOf(ENGINE, s.id),
			project: PROJECT,
			title: s.title,
			messageCount: 1,
			modified: s.modified,
			...(s.editedAt !== undefined ? { editedAt: s.editedAt } : {}),
			persisted: true,
		}));
	const source: SessionSource = { engine: ENGINE, list: () => records };
	const index = new SessionIndex({ sources: [source] });
	const residency = new ResidencyRegistry();
	const lineage = new LineageIndex();
	for (const s of fixture) {
		const key = sessionKeyOf(ENGINE, s.id);
		if (s.inMemory) residency.open(key);
		if (!s.persisted && s.inMemory) {
			index.upsertDraft({
				key,
				project: PROJECT,
				title: s.title,
				messageCount: 0,
				modified: s.modified,
				persisted: false,
			});
		}
		if (s.parentId) lineage.setEdge(key, sessionKeyOf(ENGINE, s.parentId), 1);
	}
	return buildSessionRows({ project: PROJECT, index, residency, lineage }).map((r) => r.key.id);
}

describe("影子一致性：新旧投影覆盖同一批会话（一条会话一行）", () => {
	it("新旧两侧的会话集合相等，且各自不重复", () => {
		const oldIds = oldProjectionIds(FIXTURE);
		const newIds = newProjectionIds(FIXTURE);
		expect(new Set(oldIds)).toEqual(new Set(newIds));
		expect(newIds).toHaveLength(new Set(newIds).size);
		expect(oldIds).toHaveLength(new Set(oldIds).size);
	});

	it("每条会话恰好一行：既在盘上又在内存的会话不会变成两行", () => {
		const newIds = newProjectionIds(FIXTURE);
		expect(newIds.filter((id) => id === "a-open-and-disk")).toHaveLength(1);
		expect(newIds.filter((id) => id === "e-persisted-subagent")).toHaveLength(1);
	});

	it("纯内存草稿与一次性子代理也有行（persisted:false）", () => {
		const records: SessionRecord[] = [];
		const index = new SessionIndex({ sources: [{ engine: ENGINE, list: () => records }] });
		const residency = new ResidencyRegistry();
		index.upsertDraft({
			key: sessionKeyOf(ENGINE, "c-draft"),
			project: PROJECT,
			title: "新对话",
			messageCount: 0,
			modified: 1,
			persisted: false,
		});
		residency.open(sessionKeyOf(ENGINE, "c-draft"));
		const rows = buildSessionRows({ project: PROJECT, index, residency });
		expect(rows).toHaveLength(1);
		expect(rows[0].persisted).toBe(false);
		expect(rows[0].resident).toBe(true);
	});
});
