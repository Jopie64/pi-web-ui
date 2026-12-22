import { describe, expect, it } from "vitest";
import { sessionKeyOf } from "../../../../shared/session";
import type { SessionRow, SessionRowsFrame } from "../../types";
import { sessionRowsHasMoreByProject, splitSessionRows } from "./session-rows-split";

function row(engine: "pi" | "codex", id: string, over: Partial<SessionRow> = {}): SessionRow {
	return {
		key: sessionKeyOf(engine, id),
		project: "/proj/a",
		title: id,
		displayName: id,
		firstMessage: id,
		messageCount: 1,
		modified: 1,
		pinned: false,
		persisted: true,
		resident: false,
		activity: {},
		...over,
	};
}

const norm = (path: string) => path.toLowerCase().replace(/\/+$/, "");

describe("splitSessionRows（会话行帧 → 运行行 / 历史行）", () => {
	it("按 resident 分族，一条会话只落一族一个项目（跨项目重复 key 只认自己的 project）", () => {
		const frames: Record<string, SessionRowsFrame> = {
			"/proj/a": {
				rows: [
					row("pi", "live", { resident: true, project: "/proj/a" }),
					row("codex", "hist", { project: "/proj/a" }),
					row("codex", "other", { project: "/proj/b" }),
				],
			},
			"/proj/b": { rows: [row("codex", "other", { project: "/proj/b" })] },
		};
		const split = splitSessionRows(frames, norm);
		expect(split.running.map((r) => r.key.id)).toEqual(["live"]);
		expect(split.idle[norm("/proj/a")]?.map((r) => r.key.id)).toEqual(["hist"]);
		expect(split.idle[norm("/proj/b")]?.map((r) => r.key.id)).toEqual(["other"]);
	});
});

describe("sessionRowsHasMoreByProject（分页下界只认行帧）", () => {
	it("只收 hasMore=true 的项目，键按项目归一化", () => {
		const frames: Record<string, SessionRowsFrame> = {
			"/proj/a/": { rows: [], hasMore: true },
			"/proj/b": { rows: [] },
		};
		expect(sessionRowsHasMoreByProject(frames, norm)).toEqual({ [norm("/proj/a/")]: true });
		expect(sessionRowsHasMoreByProject(undefined, norm)).toEqual({});
	});
});
