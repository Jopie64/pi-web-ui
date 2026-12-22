import { describe, expect, it } from "vitest";
import type { ServerMessage } from "../../shared/protocol.js";
import { normalizePathKey } from "../client-state.js";
import {
	emitUniversalConversations,
	pushUniversalSessionsForCwd,
	refreshUniversalSessions,
	type SessionListHost,
} from "./session-list.js";
import type { UniversalConversation } from "./universal-types.js";

const PROJECT = "/proj/alpha";

function conv(id: string, over: Partial<UniversalConversation> = {}): UniversalConversation {
	return {
		id,
		title: `conv-${id}`,
		updatedAt: 1_000,
		createdAt: 900,
		messages: [],
		...over,
	};
}

function hostOf(convs: UniversalConversation[], limit?: number) {
	const sent: ServerMessage[] = [];
	const limits = new Map<string, number>();
	const calls = { pluginChanged: 0, uiBridgeRefreshed: 0 };
	if (limit !== undefined) limits.set(normalizePathKey(PROJECT), limit);
	const memory = new Map(convs.map((c) => [c.id, c]));
	const host = {
		cwd: () => PROJECT,
		listConversations: () => convs,
		conversations: () => memory,
		listSubagentConversationsAcrossProjects: () => [],
		isStreaming: () => false,
		engineActive: () => false,
		activeConversationId: () => "",
		questions: () => [],
		lang: () => "zh",
		sessionCwdById: () => new Map<string, string>(),
		sessionListLimits: () => limits,
		notifyPluginConversationChanged: () => {
			calls.pluginChanged += 1;
		},
		refreshUiBridge: () => {
			calls.uiBridgeRefreshed += 1;
		},
		notice: () => {},
		send: (m: ServerMessage) => {
			sent.push(m);
		},
		elsewhere: () => [],
		isDefaultTitle: (title?: string) => !title || title === "新对话" || title === "New chat",
	} as unknown as SessionListHost;
	return { host, sent, limits, calls };
}

describe("通用引擎会话列表出口（旧 sessions / conversations 帧停发）", () => {
	it("refreshUniversalSessions：只发 session_rows（不再发 conversations / sessions），分页 hasMore 交给行帧", () => {
		const { host, sent, calls } = hostOf([conv("a", { updatedAt: 300 }), conv("b", { updatedAt: 200 })], 1);
		refreshUniversalSessions(host, "codex");
		const types = sent.map((m) => m.type as string);
		expect(types).not.toContain("sessions");
		expect(types).not.toContain("conversations");
		expect(types).toEqual(["session_rows"]);
		expect(calls.pluginChanged).toBe(1);
		expect(calls.uiBridgeRefreshed).toBe(1);
		const rows = sent.find((m) => m.type === "session_rows");
		expect(rows && rows.type === "session_rows" ? rows.hasMore : undefined).toBe(true);
		expect(rows && rows.type === "session_rows" ? rows.rows.map((r) => r.key.id) : []).toEqual(["a"]);
	});

	it("emitUniversalConversations：不发任何帧，但保留插件通知 / UI 桥刷新与返回值", () => {
		const { host, sent, calls } = hostOf([conv("a"), conv("b")]);
		const list = emitUniversalConversations(host);
		expect(sent).toEqual([]);
		expect(list.map((c) => c.id).sort()).toEqual(["a", "b"]);
		expect(calls.pluginChanged).toBe(1);
		expect(calls.uiBridgeRefreshed).toBe(1);
	});

	it("pushUniversalSessionsForCwd：只发目标项目的 session_rows，不再发 conversations / sessions 帧", async () => {
		const { host, sent } = hostOf([conv("a")], 1);
		await pushUniversalSessionsForCwd(host, PROJECT, "codex");
		const types = sent.map((m) => m.type as string);
		expect(types).not.toContain("sessions");
		expect(types).not.toContain("conversations");
		const rows = sent.find((m) => m.type === "session_rows");
		expect(rows && rows.type === "session_rows" ? rows.project : undefined).toBe(PROJECT);
		expect(rows && rows.type === "session_rows" ? rows.hasMore : undefined).toBeUndefined();
	});

	it("改名 / 钉住后重发 session_rows：新标题与置顶在行帧里可见", () => {
		const target = conv("a");
		const { host, sent } = hostOf([target]);
		target.title = "改名后的会话";
		target.pinned = true;
		refreshUniversalSessions(host, "codex");
		const rows = sent.find((m) => m.type === "session_rows");
		expect(rows && rows.type === "session_rows" ? rows.rows[0]?.title : undefined).toBe("改名后的会话");
		expect(rows && rows.type === "session_rows" ? rows.rows[0]?.pinned : undefined).toBe(true);
	});
});
