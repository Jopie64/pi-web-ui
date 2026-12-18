import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectTargets } from "../../server/update-check.js";
import { createUpdateChecker } from "../../server/update-service.js";
import { UniversalSessionStore } from "../../server/universal/session-store.js";
import { UniversalSession } from "../../server/universal/universal-session.js";
import { MockAgentDriver } from "../../server/universal/drivers/mock-driver.js";
import type { ServerMessage } from "../../shared/protocol.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	for (const dir of tempDirs.splice(0)) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	}
});

describe("collectTargets & createUpdateChecker (#1062)", () => {
	it("includePiCore=false 时不包含 pi-core 项，仅检查 keel-agent 与其余目标", () => {
		const agentDir = makeTempDir("keel-uc-agent-");
		const targets = collectTargets(agentDir, "0.128.0", () => "9.9.9", { includePiCore: false });
		expect(targets.map((t) => t.kind)).toEqual(["webui"]);
		expect(targets[0]).toMatchObject({ name: "keel-agent", version: "0.128.0", kind: "webui" });
	});

	it("createUpdateChecker 支持缓存、force 刷新以及 includePiCore=false 省略 piSdk", async () => {
		const agentDir = makeTempDir("keel-usvc-agent-");
		const dataDir = makeTempDir("keel-usvc-data-");
		mkdirSync(join(dataDir, "plugins"), { recursive: true });
		let now = 1_000;
		const sent: ServerMessage[] = [];
		const fetcher = vi.fn(async () => ({
			ok: true,
			status: 200,
			json: async () => ({
				"dist-tags": { latest: "0.999.0" },
				time: { "0.999.0": "2026-12-01T00:00:00.000Z" },
			}),
		}));
		const checker = createUpdateChecker({
			agentDir,
			dataDir,
			getAppVersion: () => "0.128.0",
			getCwd: () => dataDir,
			getLang: () => "zh",
			emit: (m) => void sent.push(m),
			includePiCore: false,
			fetcher,
			now: () => now,
		});

		await checker.checkUpdate();
		expect(sent).toContainEqual({
			type: "update_status",
			current: "0.128.0",
			latest: "0.999.0",
			latestPublishedAt: "2026-12-01T00:00:00.000Z",
			upToDate: false,
		});

		sent.length = 0;
		await checker.checkUpdatesAll(false);
		const first = sent.find((m) => m.type === "update_status_all");
		expect(first).toBeDefined();
		if (first?.type === "update_status_all") {
			expect(first.piSdk).toBeUndefined();
			expect(first.items.some((i) => i.kind === "webui" && i.name === "keel-agent")).toBe(true);
			expect(first.items.some((i) => i.kind === "pi-core")).toBe(false);
		}
		const fetchCallsAfterFirst = fetcher.mock.calls.length;

		// 缓存窗口内再次调用 checkUpdatesAll(false) 复用缓存，不重新 fetch
		now += 10_000;
		sent.length = 0;
		await checker.checkUpdatesAll(false);
		expect(fetcher.mock.calls.length).toBe(fetchCallsAfterFirst);
		expect(sent.some((m) => m.type === "update_status_all")).toBe(true);

		// force=true 重新拉取
		await checker.checkUpdatesAll(true);
		expect(fetcher.mock.calls.length).toBeGreaterThan(fetchCallsAfterFirst);
	});
});

describe("UniversalSession checkUpdate / checkUpdatesAll (#1062)", () => {
	it("--engine claude 触发 checkUpdate 和 checkUpdatesAll 时下发真实版本与非空列表，且不含 pi-core", async () => {
		const root = makeTempDir("keel-univ-upd-");
		const agentDir = join(root, "agent");
		const dataDir = join(root, "data");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(dataDir, "plugins"), { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), "{}", "utf8");

		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => ({
				ok: true,
				status: 200,
				json: async () =>
					url.includes("keel-agent")
						? { "dist-tags": { latest: "0.200.0" }, time: { "0.200.0": "2026-12-01T00:00:00.000Z" } }
						: { "dist-tags": { latest: "1.0.0" } },
			})),
		);

		const sent: ServerMessage[] = [];
		const store = new UniversalSessionStore(dataDir, "claude");
		const session = new UniversalSession({
			clientId: "c1",
			cwd: root,
			dataDir,
			agentDir,
			engine: "claude",
			driver: new MockAgentDriver(root),
			store,
			send: (msg) => void sent.push(msg),
		});

		await session.checkUpdate();
		const status = sent.find((m) => m.type === "update_status");
		expect(status).toBeDefined();
		if (status?.type === "update_status") {
			expect(status.current).toMatch(/^\d+\.\d+\.\d+/);
			expect(status.latest).toBe("0.200.0");
			expect(status.error).toBeUndefined();
		}

		sent.length = 0;
		await session.checkUpdatesAll(true);
		const all = sent.find((m) => m.type === "update_status_all");
		expect(all).toBeDefined();
		if (all?.type === "update_status_all") {
			expect(all.items.some((item) => item.kind === "webui" && item.name === "keel-agent")).toBe(true);
			expect(all.items.some((item) => item.kind === "pi-core")).toBe(false);
			expect(all.piSdk).toBeUndefined();
		}

		session.dispose();
	});
});
