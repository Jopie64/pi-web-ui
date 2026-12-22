import { describe, expect, it } from "vitest";
import { MultiEngineBroker } from "./multi-engine.js";
import type { DispatchSession, EngineService } from "./engine-service.js";
import type { EngineId, ServerMessage, SessionRow } from "../shared/protocol.js";

function row(engine: EngineId, id: string, over: Partial<SessionRow> = {}): SessionRow {
	return {
		key: { engine, id },
		project: "/repo/app",
		title: id,
		displayName: id,
		firstMessage: id,
		messageCount: 1,
		modified: 1_000,
		pinned: false,
		persisted: true,
		resident: false,
		activity: {},
		...over,
	};
}

function hasLegacySessionsFrame(sent: ServerMessage[]): boolean {
	return (sent as { type: string }[]).some((m) => m.type === "sessions");
}

function setup() {
	const sent: ServerMessage[] = [];
	const sinks = new Map<EngineId, (msg: ServerMessage) => void>();
	const serviceOf = (engine: EngineId): EngineService =>
		({
			attach: async (_clientId: string, sink: (msg: ServerMessage) => void) => {
				sinks.set(engine, sink);
				return { cwd: "/repo/app" } as unknown as DispatchSession;
			},
			detach: () => {},
		}) as unknown as EngineService;
	const broker = new MultiEngineBroker({
		clientId: "client-1",
		initialEngine: "pi",
		allEngines: ["pi", "claude"],
		ensureEngine: serviceOf,
		probeEngine: async () => ({ installed: true }),
		send: (msg) => {
			sent.push(msg);
		},
		sendShared: () => {},
		buildReady: () => ({ type: "heartbeat" }),
		onEngineChanged: () => {},
	});
	return { broker, sent, sinks };
}

describe("MultiEngineBroker · session_rows 推导引擎归属路由", () => {
	it("session_rows 到达后：对话 id / handleId / 地址 / 行 id 都能解析到引擎，且不再发旧 sessions 帧", async () => {
		const { broker, sent, sinks } = setup();
		await broker.ensureAttached("pi");
		await broker.ensureAttached("claude");
		sinks.get("claude")!({
			type: "session_rows",
			project: "/repo/app",
			rows: [
				row("claude", "uconv-1", {
					handleId: "c-42",
					address: "/Users/x/.claude/projects/app/uconv-1.jsonl",
				}),
				row("claude", "uconv-2", { address: "/Users/x/.claude/projects/app/uconv-2.jsonl" }),
			],
		});
		expect(broker.resolveConversationEngine("uconv-1")).toBe("claude");
		expect(broker.resolveConversationEngine("c-42")).toBe("claude");
		expect(broker.resolveSessionEngine("/Users/x/.claude/projects/app/uconv-1.jsonl")).toBe("claude");
		expect(broker.resolveSessionEngine("", "uconv-2")).toBe("claude");
		expect(sent.some((m) => m.type === "session_rows")).toBe(true);
		expect(hasLegacySessionsFrame(sent)).toBe(false);
	});

	it("nativeCli 徽标驱动 CLI 覆盖路由；徽标消失后按范围剔除", async () => {
		const { broker, sent, sinks } = setup();
		await broker.ensureAttached("pi");
		sinks.get("pi")!({
			type: "session_rows",
			project: "/repo/app",
			rows: [
				row("pi", "11111111-1111-4111-8111-111111111111", {
					handleId: "c-9",
					address: "/agent/sessions/proj/cli.jsonl",
					badges: { nativeCliLive: {} as never, nativeCli: {} as never },
				}),
			],
		});
		await broker.routeMessage({ type: "switch_conversation", id: "c-9" });
		expect(broker.isCliOverlayActive()).toBe(true);

		// 同一行徽标消失 → 同范围更新剔除旧条目，下一次切换不再进入 CLI 覆盖
		sinks.get("pi")!({
			type: "session_rows",
			project: "/repo/app",
			rows: [
				row("pi", "11111111-1111-4111-8111-111111111111", {
					handleId: "c-9",
					address: "/agent/sessions/proj/cli.jsonl",
				}),
			],
		});
		await broker.routeMessage({ type: "switch_conversation", id: "c-9" });
		expect(broker.isCliOverlayActive()).toBe(false);

		sinks.get("pi")!({
			type: "session_rows",
			project: "/repo/app",
			rows: [
				row("pi", "22222222-2222-4222-8222-222222222222", {
					handleId: "c-10",
					address: "/agent/sessions/proj/cli-2.jsonl",
					badges: { nativeCli: {} as never },
				}),
			],
		});
		await broker.routeMessage({ type: "switch_session", path: "/agent/sessions/proj/cli-2.jsonl" });
		expect(broker.isCliOverlayActive()).toBe(true);
		expect(hasLegacySessionsFrame(sent)).toBe(false);
	});

	it("引擎切换 / CLI overlay 切换重发 session_rows，activeId 跟随活动引擎与 CLI 覆盖", async () => {
		const { broker, sent, sinks } = setup();
		await broker.ensureAttached("pi");
		await broker.ensureAttached("claude");
		sinks.get("pi")!({
			type: "session_rows",
			project: "/repo/app",
			rows: [row("pi", "p1")],
			activeId: "c-pi",
		});
		sinks.get("claude")!({
			type: "session_rows",
			project: "/repo/app",
			rows: [row("claude", "uconv-1")],
			activeId: "uconv-1",
		});
		sent.length = 0;

		await broker.switchActiveEngine("claude", { skipSnapshot: true });
		const switched = sent.filter((m) => m.type === "session_rows").at(-1);
		expect(switched && switched.type === "session_rows" ? switched.project : undefined).toBe("/repo/app");
		expect(switched && switched.type === "session_rows" ? switched.activeId : undefined).toBe("uconv-1");
		expect(switched && switched.type === "session_rows" ? switched.rows.map((r) => r.key.id).sort() : []).toEqual([
			"p1",
			"uconv-1",
		]);
		expect((sent as { type: string }[]).some((m) => m.type === "conversations")).toBe(false);

		// CLI 覆盖期 activeId 归 pi
		sent.length = 0;
		await broker.routeMessage({ type: "new_cli_chat", config: { preset: "claude" } as never });
		const overlay = sent.filter((m) => m.type === "session_rows").at(-1);
		expect(overlay && overlay.type === "session_rows" ? overlay.activeId : undefined).toBe("c-pi");
	});
});
