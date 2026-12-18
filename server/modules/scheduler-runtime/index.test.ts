import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSchedulerRuntime } from "./index.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "keel-scheduler-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function setup() {
	const sent: Array<Record<string, unknown>> = [];
	const clients = new Set([
		{ readyState: WebSocket.OPEN, bufferedAmount: 0, send: (s: string) => sent.push(JSON.parse(s)) },
		{ readyState: WebSocket.OPEN, bufferedAmount: 10_000, send: () => {} },
		{ readyState: WebSocket.CLOSED, bufferedAmount: 0, send: () => {} },
	]);
	const notificationService = { subscribe: vi.fn(), push: vi.fn() };
	const runtime = createSchedulerRuntime({
		wss: { clients } as never,
		dataDir: tempDir(),
		maxBackpressureBytes: 1024,
		ensureEngine: () => ({}) as never,
		engineHolders: () => [],
		canvas: {} as never,
		getPiServiceInstance: () => null,
		notificationService: notificationService as never,
	});
	return { runtime, sent, notificationService };
}

describe("scheduler-runtime", () => {
	it("pushNoticeToAll 只发给未积压的打开连接", () => {
		const { runtime, sent } = setup();
		runtime.pushNoticeToAll("info", "你好", "Hello");
		expect(sent).toEqual([{ type: "notice", level: "info", text: "你好", textEn: "Hello" }]);
	});

	it("通知订阅在创建时就接到 notificationService 上", () => {
		const { runtime, sent, notificationService } = setup();
		expect(notificationService.subscribe).toHaveBeenCalledTimes(1);
		const onSnap = notificationService.subscribe.mock.calls[0][0] as (snap: unknown) => void;
		onSnap({ items: [{ id: "n1" }], unreadCount: 1 });
		expect(sent.at(-1)).toEqual({ type: "notifications", items: [{ id: "n1" }], unreadCount: 1 });
		expect(runtime.scheduler).toBeDefined();
	});
});
