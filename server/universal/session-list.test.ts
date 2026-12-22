import { describe, expect, it } from "vitest";
import type { ServerMessage } from "../../shared/protocol.js";
import { normalizePathKey } from "../client-state.js";
import { refreshUniversalSessions, pushUniversalSessionsForCwd, type SessionListHost } from "./session-list.js";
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
		notifyPluginConversationChanged: () => {},
		refreshUiBridge: () => {},
		notice: () => {},
		send: (m: ServerMessage) => {
			sent.push(m);
		},
		elsewhere: () => [],
		isDefaultTitle: (title?: string) => !title || title === "新对话" || title === "New chat",
	} as unknown as SessionListHost;
	return { host, sent, limits };
}

describe("通用引擎会话列表出口（旧 sessions 帧停发）", () => {
	it("refreshUniversalSessions：只发 conversations + session_rows，分页 hasMore 交给行帧", () => {
		const { host, sent } = hostOf([conv("a", { updatedAt: 300 }), conv("b", { updatedAt: 200 })], 1);
		refreshUniversalSessions(host, "codex");
		expect(sent.map((m) => m.type as string)).not.toContain("sessions");
		expect(sent.some((m) => m.type === "conversations")).toBe(true);
		const rows = sent.find((m) => m.type === "session_rows");
		expect(rows && rows.type === "session_rows" ? rows.hasMore : undefined).toBe(true);
		expect(rows && rows.type === "session_rows" ? rows.rows.map((r) => r.key.id) : []).toEqual(["a"]);
	});

	it("pushUniversalSessionsForCwd：只发目标项目的 session_rows，不再发 sessions 帧", async () => {
		const { host, sent } = hostOf([conv("a")], 1);
		await pushUniversalSessionsForCwd(host, PROJECT, "codex");
		expect(sent.map((m) => m.type as string)).not.toContain("sessions");
		const rows = sent.find((m) => m.type === "session_rows");
		expect(rows && rows.type === "session_rows" ? rows.project : undefined).toBe(PROJECT);
		expect(rows && rows.type === "session_rows" ? rows.hasMore : undefined).toBeUndefined();
	});
});
