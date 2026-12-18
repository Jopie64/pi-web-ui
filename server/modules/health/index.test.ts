import { describe, expect, it, vi } from "vitest";
import { mountHealthRoute } from "./index.js";

function setup() {
	const get = vi.fn();
	mountHealthRoute({
		app: { get } as never,
		appVersion: () => "0.1.0-test",
		packageRoot: () => "D:/keel",
		origin: { supervisor: "standalone", name: null } as never,
		kernelBoot: { startedAt: Date.now() - 1000, lockState: "held" },
		getCurrentDefaultEngine: () => "keel",
		getBackgroundExecutors: () =>
			({
				snapshotLive: () => [{ id: "scheduler", kind: "boot", alive: true }],
				unhealthy: () => [],
			}) as never,
	});
	const handler = get.mock.calls[0][1] as (req: unknown, res: { json: ReturnType<typeof vi.fn> }) => void;
	return { get, handler };
}

describe("health", () => {
	it("注册 /api/health 并返回内核、存储、界面与执行者状态", () => {
		const { get, handler } = setup();
		expect(get.mock.calls[0][0]).toBe("/api/health");
		const res = { json: vi.fn() };
		handler({}, res);
		const body = res.json.mock.calls[0][0] as Record<string, unknown>;
		expect(body).toMatchObject({
			ok: true,
			engine: "keel",
			kernel: expect.objectContaining({ lock: "held", version: "0.1.0-test" }),
			unhealthy: [],
		});
		expect(body.storage).toBeDefined();
		expect(body.web).toBeDefined();
		expect(body.executors).toHaveLength(1);
	});
});
