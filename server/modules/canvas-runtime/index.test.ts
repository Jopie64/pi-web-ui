import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { createCanvasRuntime } from "./index.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "keel-canvas-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

describe("canvas-runtime", () => {
	it("创建运行态实例，并只向未积压的打开连接广播", () => {
		const dir = tempDir();
		const sent: string[] = [];
		const clients = new Set([
			{ readyState: WebSocket.OPEN, bufferedAmount: 0, send: (s: string) => sent.push(s) },
			{ readyState: WebSocket.OPEN, bufferedAmount: 10, send: () => {} },
			{ readyState: WebSocket.CLOSED, bufferedAmount: 0, send: () => {} },
		]);
		const runtime = createCanvasRuntime({
			wss: { clients } as never,
			cwd: dir,
			dataDir: dir,
			ensureEngine: () => ({}) as never,
			maxBackpressureBytes: 5,
		});
		expect(runtime.canvasOrchestrator).toBeDefined();
		expect(runtime.canvasTriggerPoller).toBeDefined();
		runtime.broadcastCanvas({ type: "canvas_event" } as never);
		expect(sent).toHaveLength(1);
	});
});
