/**
 * 调度器运行态与推送辅助：SchedulerStore（含执行器接线）、客户端推送单例、
 * 调度任务 / 通知 / 提示三类广播。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。调度器的启动仍由
 * background-boot 的 boot 阶段统一拉起。
 */
import type { WebSocketServer } from "ws";
import type { EngineId } from "../../../shared/protocol.js";
import { validateScheduledCanvas } from "../../canvas/canvas-scheduled-task.js";
import type { CanvasOrchestrator } from "../../canvas/canvas-orchestrator.js";
import type { EngineHolder } from "../../engine-owner-route.js";
import type { EngineService } from "../../engine-service.js";
import type { NotificationService, NotificationSnapshot } from "../../notifications.js";
import { createSchedulerExecutor, type SchedulerWakeEngine } from "../../scheduler-executor.js";
import { SchedulerStore } from "../../scheduler-tasks.js";
import { createClientPush } from "../client-push/index.js";

export interface SchedulerRuntimeDeps {
	wss: WebSocketServer;
	dataDir: string;
	maxBackpressureBytes: number;
	ensureEngine: (engine: EngineId) => EngineService;
	engineHolders: () => EngineHolder[];
	canvas: CanvasOrchestrator;
	getPiServiceInstance: () => EngineService | null;
	notificationService: NotificationService;
	/** 固化进运行记录 / 通知中心的文案语言；缺省中文。 */
	lang?: () => string;
}

export function createSchedulerRuntime(deps: SchedulerRuntimeDeps): {
	scheduler: SchedulerStore;
	clientPush: ReturnType<typeof createClientPush>;
	pushSchedulerTasks: () => void;
	pushNotifications: (snap: NotificationSnapshot) => void;
	pushNoticeToAll: (level: "info" | "warning" | "error", text: string, textEn: string) => void;
} {
	const {
		wss,
		dataDir,
		maxBackpressureBytes,
		ensureEngine,
		engineHolders,
		canvas,
		getPiServiceInstance,
		notificationService,
		lang,
	} = deps;

	const scheduler = new SchedulerStore(dataDir, {
		validateTask: (task) => validateScheduledCanvas(dataDir, task),
		// 接线（路由 / 回执 / 通知）单源在 `scheduler-executor.ts`：引导文件里不再内联一份四层回落。
		executor: createSchedulerExecutor({
			dataDir,
			canvas,
			store: () => scheduler,
			engines: () => engineHolders(),
			ensureEngine: (engine) =>
				ensureEngine(engine as Parameters<typeof ensureEngine>[0]) as unknown as SchedulerWakeEngine,
			notice: (level, text, textEn) => pushNoticeToAll(level, text, textEn ?? text),
			publish: (notification) => {
				notificationService.push(notification);
			},
			...(lang ? { lang } : {}),
		}),
		...(lang ? { lang } : {}),
		onChange: () => pushSchedulerTasks(),
		notify: (level, text, textEn) => pushNoticeToAll(level, text, textEn ?? text),
		onTaskRemoved: (taskId) => {
			const svc = getPiServiceInstance() as unknown as { releaseSchedulerClient?: (id: string) => void } | null;
			try {
				svc?.releaseSchedulerClient?.(taskId);
			} catch {}
		},
	});
	const clientPush = createClientPush({ clients: () => wss.clients, maxBytes: maxBackpressureBytes });
	function pushSchedulerTasks(): void {
		try {
			clientPush.schedulerTasks(scheduler.list());
		} catch {}
	}
	function pushNotifications(snap: NotificationSnapshot): void {
		clientPush.notifications(snap);
	}
	notificationService.subscribe(pushNotifications);

	function pushNoticeToAll(level: "info" | "warning" | "error", text: string, textEn: string): void {
		clientPush.notice(level, text, textEn);
	}

	return { scheduler, clientPush, pushSchedulerTasks, pushNotifications, pushNoticeToAll };
}
