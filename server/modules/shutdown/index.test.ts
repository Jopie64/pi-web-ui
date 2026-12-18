import { afterEach, describe, expect, it, vi } from "vitest";

// Windows 上会起一个延迟 taskkill 的子进程：测试里必须桩掉，绝不能真杀测试进程。
const h = vi.hoisted(() => ({
	spawnChild: vi.fn(() => ({ child: { unref: vi.fn(), kill: vi.fn() } })),
}));
vi.mock("../../spawn-child.js", () => ({ spawnChild: h.spawnChild }));

import { installShutdown, type ShutdownResources } from "./index.js";

function fakeResources(order: string[], over: Partial<ShutdownResources> = {}): ShutdownResources {
	const step = (name: string) =>
		vi.fn(async () => {
			order.push(name);
		});
	return {
		deviceCenter: { close: step("deviceCenter") },
		deviceDesktop: {
			close: () => {
				order.push("deviceDesktop");
			},
		},
		headlessBrowser: { close: step("headlessBrowser") },
		stopControl: () => order.push("stopControl"),
		scheduler: {
			stop: () => order.push("scheduler.stop"),
			flush: async (deadline: number) => {
				order.push(`scheduler.flush@${deadline}`);
			},
		},
		canvasTriggerPoller: { stop: () => order.push("canvasTriggerPoller") },
		canvasTriggerStore: { flush: step("canvasTriggerStore") },
		pluginMgr: { dispose: step("pluginMgr") },
		pluginInstaller: { dispose: () => order.push("pluginInstaller") },
		mcpProjects: { dispose: step("mcpProjects") },
		globalLspPool: { shutdownAll: step("globalLspPool") },
		clientTerminals: { disposeAll: () => order.push("clientTerminals") },
		service: { disposeAll: step("service") },
		disposeBackgroundTaskHost: step("bgTaskHost"),
		mobilePush: { dispose: step("mobilePush") },
		wss: { clients: [{ terminate: vi.fn() }], close: vi.fn() },
		httpServer: { closeAllConnections: vi.fn(), close: vi.fn() } as never,
		heartbeatTimer: setInterval(() => {}, 1000),
		...over,
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

function mockExit() {
	return vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
		throw new Error(`exit:${code}`);
	}) as never);
}

describe("shutdown", () => {
	it("按顺序释放资源，flush 拿到带余量的截止时刻，最后 exit(0)", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		const exit = mockExit();
		const order: string[] = [];
		const before = Date.now();
		const shutdown = installShutdown(fakeResources(order));

		await expect(shutdown("SIGTERM")).rejects.toThrow("exit:0");

		const flushAt = order.findIndex((x) => x.startsWith("scheduler.flush@"));
		expect(flushAt).toBeGreaterThan(order.indexOf("scheduler.stop"));
		expect(flushAt).toBeLessThan(order.indexOf("canvasTriggerPoller") + 100);
		const deadline = Number(order[flushAt].split("@")[1]);
		expect(deadline).toBeGreaterThanOrEqual(before + 5000 - 1500 - 50);
		expect(order).toContain("service");
		expect(order).toContain("mobilePush");
		expect(exit).toHaveBeenCalledWith(0);
	});

	it("重复调用幂等：第二次直接强制退出 143", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		const exit = mockExit();
		const shutdown = installShutdown(fakeResources([]));
		await expect(shutdown("SIGTERM")).rejects.toThrow("exit:0");
		await expect(shutdown("SIGTERM")).rejects.toThrow("exit:143");
	});

	it("资源释放抛错：记错误并以 exit(1) 收尾", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const exit = mockExit();
		const order: string[] = [];
		const resources = fakeResources(order, {
			pluginMgr: {
				dispose: async () => {
					throw new Error("dispose boom");
				},
			},
		});
		const shutdown = installShutdown(resources);

		await expect(shutdown("SIGINT")).rejects.toThrow("exit:1");

		expect(exit).toHaveBeenCalledWith(1);
		// 错误之后不再继续释放（当前契约：整体中止，靠强制退出兜底）。
		expect(order).not.toContain("mcpProjects");
	});
});
