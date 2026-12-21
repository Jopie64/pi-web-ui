import { describe, expect, it } from "vitest";
import { attachHistorySubagentCounts } from "../../web/src/features/sidebar/project-tree.js";

/**
 * 历史父行只带转录路径（没有 sessionId/id 字段）时，跨引擎子对话的 parentId 是父会话 uuid：
 * 必须从 `<ts>_<uuid>.jsonl` 里取出 uuid 参与匹配，才能计入父行徽标。
 */
describe("attachHistorySubagentCounts", () => {
	it("跨引擎子对话按路径里的会话 uuid 计入历史父行", () => {
		const parentUuid = "01a282d9-7eb7-762a-9390-7c34a3c13e57";
		const rows = [{ c: { id: "subconv-1", parentId: parentUuid, isSubagent: true }, depth: 0 }] as never[];
		const sessions = [{ path: `C:/x/2026-12-17T15-13-10-000Z_${parentUuid}.jsonl`, subagentChildCount: 26 }] as never[];
		const out = attachHistorySubagentCounts(rows, sessions, new Set());
		expect(out[0]?.subagentTotalCount).toBe(27);
	});

	it("父行已有 sessionId 字段时照旧计数，不重复算", () => {
		const parentUuid = "01a282d9-7eb7-762a-9390-7c34a3c13e57";
		const rows = [{ c: { id: "subconv-1", parentId: parentUuid, isSubagent: true }, depth: 0 }] as never[];
		const sessions = [
			{ path: `C:/x/2026-12-17T15-13-10-000Z_${parentUuid}.jsonl`, id: parentUuid, subagentChildCount: 26 },
		] as never[];
		const out = attachHistorySubagentCounts(rows, sessions, new Set());
		expect(out[0]?.subagentTotalCount).toBe(27);
	});
});
