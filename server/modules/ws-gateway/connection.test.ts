import { WebSocket, type WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startHeartbeat, trackSocketLiveness } from "./connection.js";
import type { TrackedWebSocket } from "./index.js";

interface FakeWs {
	readyState: number;
	bufferedAmount: number;
	isAlive: boolean;
	missedPings: number;
	latencyMs?: number;
	pingSentAt?: number;
	handlers: Map<string, (...args: unknown[]) => void>;
	ping: ReturnType<typeof vi.fn>;
	send: ReturnType<typeof vi.fn>;
	terminate: ReturnType<typeof vi.fn>;
	on(event: string, fn: (...args: unknown[]) => void): void;
}

function fakeWs(over: Record<string, unknown> = {}): FakeWs {
	const handlers = new Map<string, (...args: unknown[]) => void>();
	const ws = {
		readyState: WebSocket.OPEN,
		bufferedAmount: 0,
		isAlive: true,
		missedPings: 0,
		latencyMs: undefined as number | undefined,
		pingSentAt: undefined as number | undefined,
		handlers,
		on: (event: string, fn: (...args: unknown[]) => void) => handlers.set(event, fn),
		ping: vi.fn(),
		send: vi.fn(),
		terminate: vi.fn(),
		...over,
	} as unknown as FakeWs;
	return ws;
}

function fakeWss(clients: FakeWs[]): WebSocketServer {
	return { clients: new Set(clients) } as unknown as WebSocketServer;
}

afterEach(() => {
	vi.useRealTimers();
});

describe("trackSocketLiveness", () => {
	it("登记连接并记录 pong 后的延迟", () => {
		const ws = fakeWs();
		trackSocketLiveness(ws as unknown as TrackedWebSocket);
		expect(ws.isAlive).toBe(true);
		expect(ws.ping).toHaveBeenCalledTimes(1);
		expect(typeof ws.pingSentAt).toBe("number");

		ws.isAlive = false;
		ws.missedPings = 2;
		ws.pingSentAt = performance.now() - 1000;
		ws.handlers.get("pong")?.();
		expect(ws.isAlive).toBe(true);
		expect(ws.missedPings).toBe(0);
		expect(ws.latencyMs).toBeGreaterThanOrEqual(990);
	});
});

describe("startHeartbeat", () => {
	it("每个周期 ping 并广播 heartbeat，未回 pong 的计数累加", () => {
		vi.useFakeTimers();
		const ws = fakeWs();
		const timer = startHeartbeat(fakeWss([ws]), 1024);
		vi.advanceTimersByTime(2000);
		expect(ws.ping).toHaveBeenCalledTimes(1);
		expect(ws.send).toHaveBeenCalledTimes(1);
		expect(JSON.parse(ws.send.mock.calls[0][0] as string)).toMatchObject({ type: "heartbeat" });
		expect(ws.isAlive).toBe(false);
		clearInterval(timer);
	});

	it("连续 3 次没有 pong 就终止连接", () => {
		vi.useFakeTimers();
		const ws = fakeWs({ isAlive: false, missedPings: 2 });
		const timer = startHeartbeat(fakeWss([ws]), 1024);
		vi.advanceTimersByTime(2000);
		expect(ws.terminate).toHaveBeenCalled();
		clearInterval(timer);
	});

	it("积压超过阈值时不发送，但照常 ping", () => {
		vi.useFakeTimers();
		const ws = fakeWs({ bufferedAmount: 4096 });
		const timer = startHeartbeat(fakeWss([ws]), 1024);
		vi.advanceTimersByTime(2000);
		expect(ws.send).not.toHaveBeenCalled();
		expect(ws.ping).toHaveBeenCalledTimes(1);
		clearInterval(timer);
	});

	it("已关闭的连接直接跳过", () => {
		vi.useFakeTimers();
		const ws = fakeWs({ readyState: WebSocket.CLOSED });
		const timer = startHeartbeat(fakeWss([ws]), 1024);
		vi.advanceTimersByTime(2000);
		expect(ws.ping).not.toHaveBeenCalled();
		expect(ws.send).not.toHaveBeenCalled();
		clearInterval(timer);
	});
});
