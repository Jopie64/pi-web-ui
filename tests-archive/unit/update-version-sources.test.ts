import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createUpdateChecker } from "../../server/update-service.js";
import type { ServerMessage } from "../../shared/protocol.js";

/**
 * issue #1095：更新面板里「运行时（webui 行）」比的是 **keel 自身版本**，
 * 「组件更新（pi-core 行）与 `piSdk` 拆分提示」比的是 **pi SDK 运行版本**。
 * 两者混用一次就会让 `1.7.0 >= 0.129.0` 恒成立 → 0.x 的后续更新永远不提示。
 */

const APP_VERSION = "0.129.0";
const SDK_VERSION = "1.7.0";
const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function npmFetcher(latest: Record<string, string>) {
	return vi.fn(async (url: string) => {
		const name = decodeURIComponent(url.split("/").pop() ?? "");
		const version = latest[name] ?? "0.0.0";
		return {
			ok: true,
			status: 200,
			json: async () => ({ "dist-tags": { latest: version }, time: { [version]: "2026-12-01T00:00:00.000Z" } }),
		};
	});
}

describe("更新面板的版本源拆分（#1095）", () => {
	it("update_status.current 与 webui 行报 keel 版本，piSdk 报 SDK 版本", async () => {
		const agentDir = makeTempDir("keel-vsrc-agent-");
		const dataDir = makeTempDir("keel-vsrc-data-");
		mkdirSync(join(dataDir, "plugins"), { recursive: true });
		const sent: ServerMessage[] = [];
		const checker = createUpdateChecker({
			agentDir,
			dataDir,
			getAppVersion: () => APP_VERSION,
			getSdkVersion: () => SDK_VERSION,
			getCwd: () => dataDir,
			getLang: () => "zh",
			emit: (m) => void sent.push(m),
			includePiCore: true,
			fetcher: npmFetcher({ "keel-agent": APP_VERSION }),
		});

		await checker.checkUpdate();
		const status = sent.find((m) => m.type === "update_status");
		expect(status).toMatchObject({ current: APP_VERSION, latest: APP_VERSION, upToDate: true });

		sent.length = 0;
		await checker.checkUpdatesAll(true);
		const all = sent.find((m) => m.type === "update_status_all");
		expect(all).toBeDefined();
		if (all?.type !== "update_status_all") return;
		const webui = all.items.find((i) => i.kind === "webui");
		expect(webui).toMatchObject({ name: "keel-agent", current: APP_VERSION, latest: APP_VERSION, upToDate: true });
		// pi-core 行/拆分提示看的是 SDK 版本，缺了它「1.7.0 vs 0.129.0」那类误判就没人拦。
		expect(all.piSdk?.running).toBe(SDK_VERSION);
	});

	it("0.x 有新版本时会提示（回归：SDK 版本冒充 keel 版本导致恒判最新）", async () => {
		const agentDir = makeTempDir("keel-vsrc-agent2-");
		const dataDir = makeTempDir("keel-vsrc-data2-");
		mkdirSync(join(dataDir, "plugins"), { recursive: true });
		const sent: ServerMessage[] = [];
		const checker = createUpdateChecker({
			agentDir,
			dataDir,
			getAppVersion: () => APP_VERSION,
			getSdkVersion: () => SDK_VERSION,
			getCwd: () => dataDir,
			getLang: () => "zh",
			emit: (m) => void sent.push(m),
			includePiCore: true,
			fetcher: npmFetcher({ "keel-agent": "0.130.0" }),
		});

		await checker.checkUpdatesAll(true);
		const all = sent.find((m) => m.type === "update_status_all");
		if (all?.type !== "update_status_all") throw new Error("missing update_status_all");
		const webui = all.items.find((i) => i.kind === "webui");
		expect(webui).toMatchObject({ current: APP_VERSION, latest: "0.130.0", upToDate: false });
	});

	it("includePiCore=false（非 pi 引擎）不需要也不使用 SDK 版本", async () => {
		const agentDir = makeTempDir("keel-vsrc-agent3-");
		const dataDir = makeTempDir("keel-vsrc-data3-");
		mkdirSync(join(dataDir, "plugins"), { recursive: true });
		const sent: ServerMessage[] = [];
		const getSdkVersion = vi.fn(() => SDK_VERSION);
		const checker = createUpdateChecker({
			agentDir,
			dataDir,
			getAppVersion: () => APP_VERSION,
			getSdkVersion,
			getCwd: () => dataDir,
			getLang: () => "zh",
			emit: (m) => void sent.push(m),
			includePiCore: false,
			fetcher: npmFetcher({ "keel-agent": APP_VERSION }),
		});

		await checker.checkUpdatesAll(true);
		const all = sent.find((m) => m.type === "update_status_all");
		if (all?.type !== "update_status_all") throw new Error("missing update_status_all");
		expect(all.piSdk).toBeUndefined();
		expect(all.items.some((i) => i.kind === "pi-core")).toBe(false);
		expect(getSdkVersion).not.toHaveBeenCalled();
	});
});
