/**
 * 进程收尾：信号处理、强制退出预算与资源释放顺序。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）：资源从参数注入，释放顺序与预算保持原样。
 */
import type { Server as HttpServer } from "node:http";

export interface ShutdownResources {
	deviceCenter: { close(): Promise<void> };
	deviceDesktop: { close(): void };
	headlessBrowser: { close(): Promise<void> };
	stopControl: () => void;
	scheduler: { stop(): void; flush(deadline: number): Promise<void> };
	canvasTriggerPoller: { stop(): void };
	canvasTriggerStore: { flush(): Promise<void> };
	pluginMgr: { dispose(): Promise<void> };
	pluginInstaller: { dispose(): void };
	mcpProjects: { dispose(): Promise<void> };
	globalLspPool: { shutdownAll(): Promise<void> };
	clientTerminals: { disposeAll(): void };
	service: { disposeAll(): Promise<void> };
	disposeBackgroundTaskHost: () => Promise<void>;
	mobilePush: { dispose(): Promise<void> };
	wss: { clients: Iterable<{ terminate(): void }>; close(): void };
	httpServer: HttpServer;
	heartbeatTimer: NodeJS.Timeout;
}

/** 安装信号处理器并返回 shutdown。重复调用是幂等的（模块内 shuttingDown 只认第一次）。 */
export function installShutdown(resources: ShutdownResources): (signal?: "SIGINT" | "SIGTERM") => Promise<void> {
	const SHUTDOWN_FORCE_EXIT_MS = 5000;
	const {
		deviceCenter,
		deviceDesktop,
		headlessBrowser,
		stopControl,
		scheduler,
		canvasTriggerPoller,
		canvasTriggerStore,
		pluginMgr,
		pluginInstaller,
		mcpProjects,
		globalLspPool,
		clientTerminals,
		service,
		disposeBackgroundTaskHost,
		mobilePush,
		wss,
		httpServer,
		heartbeatTimer,
	} = resources;

	/**
	 * 强制退出预算里留给「落盘之后」的收尾（服务 / 插件 / 子进程）：`scheduler.flush()` 的 drain
	 * 只能用剩余时间，不能把整个预算吃掉——那一来 force exit 就会抢在终态记录之前，
	 * 下次启动把一次我们自己中止的运行报成「结果未知」（正是 flush 要避免的那件事）。
	 */
	const SHUTDOWN_TEARDOWN_HEADROOM_MS = 1500;

	let shuttingDown = false;
	async function shutdown(signal: "SIGINT" | "SIGTERM" = "SIGINT"): Promise<void> {
		if (shuttingDown) {
			console.log("\n再次收到中断信号，强制退出…");
			process.exit(signal === "SIGTERM" ? 143 : 130);
		}
		shuttingDown = true;
		console.log("\nshutting down…");
		let disarmKiller: (() => void) | null = null;
		if (process.platform === "win32") {
			try {
				const { spawnChild } = await import("../../spawn-child.js");
				const killer = spawnChild({
					cmd: "cmd.exe",
					args: [
						"/c",
						`timeout /t ${Math.ceil((SHUTDOWN_FORCE_EXIT_MS + 5000) / 1000)} /nobreak >nul && taskkill /F /T /PID ${process.pid}`,
					],
					stdio: "ignore",
				}).child;
				killer.unref();
				disarmKiller = () => {
					try {
						killer.kill();
					} catch {}
				};
			} catch {}
		}
		const forceExitTimer = setTimeout(() => {
			console.error("shutdown 超时仍未完成，强制退出…");
			process.exit(1);
		}, SHUTDOWN_FORCE_EXIT_MS);
		forceExitTimer.unref();
		// 与 forceExitTimer 同一时刻起算：flush 拿到的是「绝对截止时刻 − 后续收尾余量」。
		const drainDeadline = Date.now() + SHUTDOWN_FORCE_EXIT_MS - SHUTDOWN_TEARDOWN_HEADROOM_MS;
		let code = 0;
		try {
			clearInterval(heartbeatTimer);
			await deviceCenter.close();
			await deviceDesktop.close();
			await headlessBrowser.close();
			stopControl();
			scheduler.stop();
			await scheduler.flush(drainDeadline);
			canvasTriggerPoller.stop();
			await canvasTriggerStore.flush();
			await pluginMgr.dispose();
			pluginInstaller.dispose();
			await mcpProjects.dispose();
			await globalLspPool.shutdownAll();
			clientTerminals.disposeAll();
			await service.disposeAll();
			await disposeBackgroundTaskHost();
			await mobilePush.dispose();
			for (const ws of wss.clients) {
				try {
					ws.terminate();
				} catch {}
			}
			wss.close();
			httpServer.closeAllConnections();
			httpServer.close();
		} catch (err) {
			code = 1;
			console.error("shutdown 释放资源时出错:", err);
		} finally {
			clearTimeout(forceExitTimer);
			disarmKiller?.();
			process.exit(code);
		}
	}
	process.on("SIGINT", () => void shutdown("SIGINT"));
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
	process.on("unhandledRejection", (reason: unknown) => {
		console.error("[keel] Unhandled Promise Rejection:", reason);
	});
	process.on("uncaughtException", (err: Error) => {
		console.error("[keel] Uncaught Exception:", err);
	});

	return shutdown;
}
