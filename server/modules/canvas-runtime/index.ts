/**
 * 画布运行态：编排器、广播器、触发器存储 / 执行器 / 轮询器。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。实例由本模块创建并返回，
 * 组合根只负责注入 wss、工作目录与引擎解析。
 */
import { WebSocket, type WebSocketServer } from "ws";
import type { EngineId, ServerMessage } from "../../../shared/protocol.js";
import { setCanvasBroadcaster, setCanvasRuntime } from "../../canvas/canvas-agent-tool.js";
import type { CanvasEventBroadcaster, CanvasOrchestrator } from "../../canvas/canvas-orchestrator.js";
import { CanvasOrchestrator as CanvasOrchestratorClass } from "../../canvas/canvas-orchestrator.js";
import { CanvasTriggerPoller } from "../../canvas/canvas-trigger-poller.js";
import { CanvasTriggerStore } from "../../canvas/canvas-trigger-store.js";
import { CanvasTriggerRunner } from "../../canvas/canvas-triggers.js";
import type { EngineService } from "../../engine-service.js";

export interface CanvasRuntimeDeps {
	wss: WebSocketServer;
	cwd: string;
	dataDir: string;
	ensureEngine: (engine: EngineId) => EngineService;
	maxBackpressureBytes: number;
}

export function createCanvasRuntime(deps: CanvasRuntimeDeps): {
	canvasOrchestrator: CanvasOrchestrator;
	broadcastCanvas: CanvasEventBroadcaster;
	canvasTriggerStore: CanvasTriggerStore;
	canvasTriggerRunnerInstance: CanvasTriggerRunner;
	canvasTriggerPoller: CanvasTriggerPoller;
} {
	const { wss, cwd, dataDir, ensureEngine, maxBackpressureBytes } = deps;

	const canvasOrchestrator = new CanvasOrchestratorClass(cwd, dataDir, (eng) => ensureEngine(eng));
	setCanvasRuntime(canvasOrchestrator);
	const broadcastCanvas: CanvasEventBroadcaster = (msg) => {
		const payload = JSON.stringify(msg);
		for (const client of wss.clients) {
			if (client.readyState !== WebSocket.OPEN) continue;
			if (client.bufferedAmount > maxBackpressureBytes) continue;
			try {
				client.send(payload);
			} catch {}
		}
	};
	setCanvasBroadcaster((msg) => broadcastCanvas(msg as never));
	canvasOrchestrator.setBroadcaster((msg: ServerMessage) => {
		const payload = JSON.stringify(msg);
		for (const client of wss.clients) {
			if (client.readyState !== WebSocket.OPEN) continue;
			if (client.bufferedAmount > maxBackpressureBytes) continue;
			try {
				client.send(payload);
			} catch {}
		}
	});
	const canvasTriggerStore = new CanvasTriggerStore(dataDir);
	const canvasTriggerRunnerInstance = new CanvasTriggerRunner(dataDir, canvasOrchestrator, canvasTriggerStore);
	const canvasTriggerPoller = new CanvasTriggerPoller(canvasTriggerStore, canvasTriggerRunnerInstance);
	return {
		canvasOrchestrator,
		broadcastCanvas,
		canvasTriggerStore,
		canvasTriggerRunnerInstance,
		canvasTriggerPoller,
	};
}
