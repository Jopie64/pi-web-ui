/**
 * 桥等价性：同一批会话，**旧两帧**喂 `buildProjectTreeModel` 与 **`session_rows` 经桥**喂同一个模型，
 * 渲染出来的会话集合必须相等（且每条会话只出一行）。
 *
 * 这是 P1b-2 flag 路径的自动验收：flag 只换数据源，模型与行组件不动，所以两侧行集合必须一样。
 */
import { describe, expect, it } from "vitest";
import { sessionKeyOf } from "../../../../shared/session";
import type { ConversationSummary, ProjectSummary, SessionRow, SessionSummary } from "../../types";
import { normalizeSessionPathKey } from "../../use-chat";
import { buildProjectTreeModel, buildRunningAll, type ProjectTreeEntry } from "./project-tree";
import { bridgeSessionRows } from "./session-rows-bridge";

const PROJECT = "/proj/alpha";

interface Fixture {
	/** 会话 id（pi 的转录 uuid / 通用引擎的对话 id） */
	id: string;
	/** pi 的驻留句柄（对话 id）；通用引擎没有（= id） */
	handleId?: string;
	title: string;
	persisted: boolean;
	resident: boolean;
	/** 一次性子代理（不落盘 + 有父） */
	subagent?: boolean;
	parentId?: string;
	parentHandleId?: string;
	editedAt: number;
	pinned?: boolean;
}

const FIXTURE: Fixture[] = [
	{ id: "u-open-disk", handleId: "c-1", title: "修登录", persisted: true, resident: true, editedAt: 900 },
	{ id: "u-disk-only", handleId: undefined, title: "旧会话", persisted: true, resident: false, editedAt: 400 },
	{ id: "u-draft", handleId: "c-2", title: "新对话", persisted: false, resident: true, editedAt: 300 },
	{
		id: "u-ephemeral-sub",
		handleId: "c-3",
		title: "子代理",
		persisted: false,
		resident: true,
		subagent: true,
		parentId: "u-open-disk",
		parentHandleId: "c-1",
		editedAt: 350,
	},
	{
		id: "u-persisted-sub",
		handleId: "c-4",
		title: "子代理 2",
		persisted: true,
		resident: true,
		parentId: "u-open-disk",
		parentHandleId: "c-1",
		editedAt: 360,
	},
];

const addressOf = (id: string) => `/sessions/2026-12-20_${id}.jsonl`;

/** 旧侧：两条帧（`conversations` + `sessions`）会给出的东西。 */
function oldFrames(fixture: Fixture[]): { conversations: ConversationSummary[]; sessions: SessionSummary[] } {
	const conversations: ConversationSummary[] = [];
	const sessions: SessionSummary[] = [];
	for (const s of fixture) {
		if (s.resident) {
			// 旧模型：落盘且已进历史行的对话交给历史行代表（rowKind=history）；
			// 只有子代理 / 不落盘的才自占一行（`subagentChild` / `isSubagent`）。
			const rowKind: "open" | "history" = s.subagent ? "open" : s.persisted ? "history" : "open";
			conversations.push({
				id: s.handleId ?? s.id,
				title: s.title,
				cwd: PROJECT,
				messageCount: 1,
				isStreaming: false,
				isSubagent: Boolean(s.subagent),
				sessionId: s.id,
				...(s.persisted ? { sessionFile: addressOf(s.id) } : { isEphemeral: true }),
				...(s.parentHandleId ? { parentId: s.parentHandleId } : {}),
				...(s.persisted && s.parentHandleId ? { subagentChild: true } : {}),
				...(s.pinned ? { pinned: true } : {}),
				editedAt: s.editedAt,
				rowKind,
			});
		}
		if (s.persisted) {
			sessions.push({
				path: addressOf(s.id),
				sessionId: s.id,
				name: s.title,
				displayName: s.title,
				firstMessage: s.title,
				messageCount: 1,
				modified: s.editedAt,
				editedAt: s.editedAt,
				cwd: PROJECT,
				...(s.pinned ? { pinned: true } : {}),
				...(s.parentId ? { subagentParentSessionId: s.parentId, subagentDepth: 1 } : {}),
			});
		}
	}
	return { conversations, sessions };
}

function rowsOf(fixture: Fixture[]): SessionRow[] {
	return fixture.map((s) => ({
		key: sessionKeyOf("pi", s.id),
		project: PROJECT,
		title: s.title,
		displayName: s.title,
		firstMessage: s.title,
		messageCount: 1,
		modified: s.editedAt,
		editedAt: s.editedAt,
		pinned: Boolean(s.pinned),
		persisted: s.persisted,
		resident: s.resident,
		activity: {},
		...(s.persisted ? { address: addressOf(s.id) } : {}),
		...(s.handleId ? { handleId: s.handleId } : {}),
		...(s.parentId ? { lineage: { parent: sessionKeyOf("pi", s.parentId), depth: 1, childCount: 0 } } : {}),
	}));
}

const PROJECT_SUMMARY: ProjectSummary = { path: PROJECT, lastUsed: 1 };

function modelOf(conversations: ConversationSummary[], sessions: SessionSummary[]): ProjectTreeEntry[] {
	return buildProjectTreeModel({
		effectiveProjects: [PROJECT_SUMMARY],
		currentCwd: PROJECT,
		runningAll: buildRunningAll(conversations, []),
		expandedProjects: new Set([normalizeSessionPathKey(PROJECT)]),
		projectSessions: { [normalizeSessionPathKey(PROJECT)]: sessions },
		sessions,
		loadingProjects: new Set(),
		activeConversationId: "",
		collapsedSubagents: new Set(),
		checkUnread: () => false,
		projectVisibleCounts: {},
		ready: true,
	});
}

/** 渲染出来的会话身份集合（打开行认 sessionId，历史行认 sessionId）。 */
function renderedIdentities(entries: ProjectTreeEntry[]): string[] {
	const out: string[] = [];
	for (const entry of entries) {
		for (const block of entry.orderedBlocks) {
			if (block.kind === "conversation") {
				for (const row of block.rows) out.push(String(row.c.sessionId ?? row.c.id));
			} else {
				out.push(String((block.target as SessionSummary).sessionId ?? block.target.path));
			}
		}
	}
	return out;
}

describe("session_rows 桥 vs 旧两帧：侧栏模型等价", () => {
	const old = oldFrames(FIXTURE);
	const bridged = bridgeSessionRows({ [PROJECT]: rowsOf(FIXTURE) }, normalizeSessionPathKey);

	it("两侧渲染的会话集合相等，且每条会话只出一行", () => {
		const oldIds = renderedIdentities(modelOf(old.conversations, old.sessions));
		const newIds = renderedIdentities(modelOf(bridged.conversations, bridged.projectSessions[PROJECT]));
		expect(new Set(newIds)).toEqual(new Set(oldIds));
		expect(newIds).toHaveLength(new Set(newIds).size);
		expect(oldIds).toHaveLength(new Set(oldIds).size);
	});

	it("每条会话都在（含只落盘的、草稿、一次性子代理、持久子代理）", () => {
		const newIds = renderedIdentities(modelOf(bridged.conversations, bridged.projectSessions[PROJECT]));
		expect(newIds.sort()).toEqual(FIXTURE.map((s) => s.id).sort());
	});

	it("新侧：子会话挂在父（驻留）行下（depth>0），不再掉成顶层行", () => {
		const entries = modelOf(bridged.conversations, bridged.projectSessions[PROJECT]);
		const parentBlock = entries[0].orderedBlocks.find((b) => b.kind === "conversation" && b.target.id === "c-1");
		expect(parentBlock).toBeDefined();
		const children =
			parentBlock && parentBlock.kind === "conversation" ? parentBlock.rows.filter((r) => r.depth > 0) : [];
		expect(children.map((r) => r.c.sessionId).sort()).toEqual(["u-ephemeral-sub", "u-persisted-sub"]);
	});

	it("桥把驻留会话交给打开行、其余交给历史行（一条会话只落一族）", () => {
		const residentIds = new Set(FIXTURE.filter((s) => s.resident).map((s) => String(s.handleId ?? s.id)));
		expect(bridged.conversations.map((c) => c.id).sort()).toEqual([...residentIds].sort());
		expect(bridged.projectSessions[PROJECT].map((s) => s.sessionId).sort()).toEqual(
			FIXTURE.filter((s) => !s.resident)
				.map((s) => s.id)
				.sort(),
		);
	});
});
