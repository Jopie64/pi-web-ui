import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeviceCenterRuntime } from "./index.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "keel-device-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

describe("device-center-runtime", () => {
	it("创建运行态并在 app 上注册设备路由", async () => {
		const dir = tempDir();
		const app = {
			get: vi.fn(),
			post: vi.fn(),
			put: vi.fn(),
			patch: vi.fn(),
			delete: vi.fn(),
			use: vi.fn(),
			all: vi.fn(),
		};
		const out = await createDeviceCenterRuntime({
			app: app as never,
			getAuthToken: () => "",
			tokenOk: () => true,
			dataDir: dir,
			cwd: dir,
			sharedStateStore: {
				getSettingsSnapshot: () => ({}),
				getSettings: () => ({}),
				getDefaultModel: () => "test/model",
				getRecentProjects: () => [],
			} as never,
			getMcpProjects: () => ({ peekBridge: () => undefined }) as never,
			getGroupRouterModels: () => ({}) as never,
			deviceLanAccess: {} as never,
			allowHosts: [],
			allowOrigins: [],
			port: 0,
		});
		expect(out.deviceDesktop).toBeDefined();
		expect(out.deviceBots).toBeDefined();
		expect(out.deviceBotDrafts).toBeDefined();
		expect(out.deviceCenter).toBeDefined();
		expect(app.get).toHaveBeenCalled();
	});
});
