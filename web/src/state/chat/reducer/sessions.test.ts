import { describe, expect, it } from "vitest";
import { sessionKeyOf } from "../../../../../shared/session";
import type { SessionRow } from "../../../types";
import { reduceSessions } from "./sessions";
import type { ChatState } from "../types";

function stateOf(partial: Partial<ChatState> = {}): ChatState {
	return { sessions: [], conversations: [], ...partial } as unknown as ChatState;
}

function row(id: string): SessionRow {
	return {
		key: sessionKeyOf("codex", id),
		project: "/proj/alpha",
		title: id,
		displayName: id,
		firstMessage: id,
		messageCount: 1,
		modified: 1,
		pinned: false,
		persisted: true,
		resident: false,
		activity: {},
	};
}

describe("reduceSessions · session_rows（一条会话一行）", () => {
	it("按项目归一化键存行列表", () => {
		const next = reduceSessions(stateOf(), {
			type: "session_rows",
			project: "/Proj/Alpha/",
			rows: [row("a"), row("b")],
		})!;
		expect(Object.keys(next.sessionRows ?? {})).toHaveLength(1);
		const [key] = Object.keys(next.sessionRows ?? {});
		expect(key.toLowerCase()).toContain("proj/alpha");
		expect(next.sessionRows![key].map((r) => r.key.id)).toEqual(["a", "b"]);
	});

	it("新项目帧不覆盖别的项目", () => {
		const first = reduceSessions(stateOf(), { type: "session_rows", project: "/proj/a", rows: [row("a")] })!;
		const second = reduceSessions(first, { type: "session_rows", project: "/proj/b", rows: [row("b")] })!;
		expect(Object.keys(second.sessionRows ?? {})).toHaveLength(2);
	});

	it("同一项目的新帧整片替换旧帧", () => {
		const first = reduceSessions(stateOf(), { type: "session_rows", project: "/proj/a", rows: [row("old")] })!;
		const second = reduceSessions(first, { type: "session_rows", project: "/proj/a", rows: [row("new")] })!;
		const key = Object.keys(second.sessionRows ?? {})[0];
		expect(second.sessionRows![key].map((r) => r.key.id)).toEqual(["new"]);
	});
});
