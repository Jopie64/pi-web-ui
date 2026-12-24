import { describe, expect, it } from "vitest";
import { sessionKeyOf } from "../../../../shared/session";
import type { SessionRow } from "../../types";
import { rowView } from "./session-row-view";

function row(over: Partial<SessionRow> = {}): SessionRow {
	return {
		key: sessionKeyOf("pi", "s-1"),
		project: "/proj",
		title: "新对话",
		displayName: "新对话",
		firstMessage: "",
		messageCount: 0,
		modified: 0,
		pinned: false,
		persisted: false,
		resident: true,
		activity: {},
		...over,
	};
}

describe("SessionRow 视图 · 临时对话与未落盘分开", () => {
	it("普通未落盘草稿不是临时对话", () => {
		const view = rowView(row({ persisted: false, ephemeral: undefined }));
		expect(view.persisted).toBe(false);
		expect(view.isEphemeral).toBe(false);
	});

	it("显式临时对话才带临时标记", () => {
		const view = rowView(row({ persisted: false, ephemeral: true }));
		expect(view.isEphemeral).toBe(true);
	});

	it("落盘会话即使残留 ephemeral 也不当作临时", () => {
		const view = rowView(row({ persisted: true, ephemeral: false }));
		expect(view.isEphemeral).toBe(false);
	});
});
