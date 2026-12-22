import { describe, expect, it } from "vitest";
import { sessionKeyOf } from "../../../../shared/session";
import type { SessionRow, SessionSummary } from "../../types";
import { bridgeSessionRows, conversationFromRow, handleIdOf, sessionSummaryFromRow } from "./session-rows-bridge";

function row(id: string, over: Partial<SessionRow> = {}): SessionRow {
	return {
		key: sessionKeyOf("pi", id),
		project: "/proj/alpha",
		title: `t-${id}`,
		displayName: `d-${id}`,
		firstMessage: `f-${id}`,
		messageCount: 2,
		modified: 1_000,
		pinned: false,
		persisted: true,
		resident: false,
		activity: {},
		...over,
	};
}

const normalize = (p: string) => p.toLowerCase().replace(/\/+$/, "");

describe("session-rows-bridge（flag 后的数据源桥）", () => {
	it("驻留行 → 打开行：id 用 handleId，sessionFile 用 address，身份仍是 key.id", () => {
		const conv = conversationFromRow(
			row("uuid-1", { resident: true, handleId: "c-7", address: "/s/2026-12-20_uuid-1.jsonl", editedAt: 900 }),
		);
		expect(conv.id).toBe("c-7");
		expect(conv.sessionId).toBe("uuid-1");
		expect(conv.sessionFile).toBe("/s/2026-12-20_uuid-1.jsonl");
		expect(conv.editedAt).toBe(900);
		expect(conv.isStreaming).toBe(false);
		expect(conv.isSubagent).toBe(false);
	});

	it("没有 handleId 时 id 退回 key.id（通用引擎：地址就是 key.id）", () => {
		expect(handleIdOf(row("conv-a", { resident: true, key: sessionKeyOf("codex", "conv-a") }))).toBe("conv-a");
	});

	it("非驻留行 → 历史行：path 用 address，血缘与子代理数从 lineage 来", () => {
		const parent = sessionKeyOf("pi", "uuid-parent");
		const s = sessionSummaryFromRow(
			row("uuid-2", {
				address: "/s/2026-12-20_uuid-2.jsonl",
				lineage: { parent, depth: 1, childCount: 3 },
			}),
		);
		expect(s.path).toBe("/s/2026-12-20_uuid-2.jsonl");
		expect(s.sessionId).toBe("uuid-2");
		expect(s.subagentParentSessionId).toBe("uuid-parent");
		expect(s.subagentDepth).toBe(1);
		expect(s.subagentChildCount).toBe(3);
	});

	it("bridgeSessionRows：一条会话只落在一族里（resident → 打开行，其余 → 历史行），按项目归一化键分组", () => {
		const bridged = bridgeSessionRows(
			{
				"/Proj/Alpha/": [row("a", { resident: true, handleId: "c-1" }), row("b")],
				"/proj/beta": [row("c", { project: "/proj/beta" })],
			},
			normalize,
		);
		expect(bridged.conversations.map((c) => c.id)).toEqual(["c-1"]);
		expect(Object.keys(bridged.projectSessions).sort()).toEqual(["/proj/alpha", "/proj/beta"]);
		expect(bridged.projectSessions["/proj/alpha"].map((s) => s.sessionId)).toEqual(["b"]);
		expect(bridged.projectSessions["/proj/beta"].map((s) => s.sessionId)).toEqual(["c"]);
	});

	it("没有 address 时 path 退回 key.id（通用引擎）", () => {
		const s = sessionSummaryFromRow(row("conv-z", { key: sessionKeyOf("codex", "conv-z") }));
		expect(s.path).toBe("conv-z");
	});

	it("父子边落在句柄 id 上：父会话驻留时，子的 parentId 换成父的对话 id（否则挂不上、数不到）", () => {
		const parent = sessionKeyOf("pi", "uuid-parent");
		const bridged = bridgeSessionRows(
			{
				"/proj/alpha": [
					row("uuid-parent", { resident: true, handleId: "c-1" }),
					row("uuid-child", { resident: true, handleId: "c-2", lineage: { parent, depth: 1, childCount: 0 } }),
				],
			},
			normalize,
		);
		const child = bridged.conversations.find((c) => c.id === "c-2")!;
		expect(child.parentId).toBe("c-1");
		expect(child.subagentChild).toBe(true);
	});

	it("原生 CLI 配置透传到历史行（旧组件按它画 CLI 相位）", () => {
		const nativeCli = { preset: "claude" } as unknown as SessionSummary["nativeCli"];
		const s = sessionSummaryFromRow(row("cli-1", { badges: { nativeCli } }));
		expect(s.nativeCli).toEqual(nativeCli);
	});

	it("子代理 / Bot 徽标透传到打开行（agentPreset / error / botId / botName）", () => {
		const conv = conversationFromRow(
			row("sub", {
				resident: true,
				badges: { agentPreset: "reviewer", error: "boom", botId: "bot-1", botName: "小助手", readOnly: true },
			}),
		);
		expect(conv.agentPreset).toBe("reviewer");
		expect(conv.error).toBe("boom");
		expect(conv.botId).toBe("bot-1");
		expect(conv.botName).toBe("小助手");
		expect(conv.readOnly).toBe(true);
	});

	it("CLI 实时相位（badges.nativeCliLive）透传到打开行的 nativeCli", () => {
		const live = { config: { preset: "claude" }, terminalId: "term-1", status: "running" } as never;
		const conv = conversationFromRow(row("cli-live", { resident: true, badges: { nativeCliLive: live } }));
		expect(conv.nativeCli).toEqual(live);
	});

	it("运行态与提问透传到打开行", () => {
		const conv = conversationFromRow(
			row("a", { resident: true, activity: { streaming: true, pending: true, question: "要继续吗？" } }),
		);
		expect(conv.isStreaming).toBe(true);
		expect(conv.completionPending).toBe(true);
		expect(conv.hasQuestion).toBe(true);
		expect(conv.questionTitle).toBe("要继续吗？");
	});
});
