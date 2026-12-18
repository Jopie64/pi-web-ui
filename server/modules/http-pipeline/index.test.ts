import { describe, expect, it, vi } from "vitest";
import { isSuperagentWebhook, mountHttpPipeline } from "./index.js";

function res() {
	return { status: vi.fn().mockReturnThis(), end: vi.fn(), json: vi.fn() };
}

function setup(hasAuthToken = true) {
	const middlewares: Array<(req: unknown, res: unknown, next: () => void) => void> = [];
	const app = { use: (h: (req: unknown, res: unknown, next: () => void) => void) => middlewares.push(h) };
	mountHttpPipeline({
		app: app as never,
		mobileOriginOptions: { tokenConfigured: () => true, authorize: () => true } as never,
		hasAuthToken: () => hasAuthToken,
		deviceLanAccess: { handleRequest: () => false },
		allowHosts: ["localhost"],
	});
	return { middlewares };
}

describe("isSuperagentWebhook", () => {
	it("只认 POST 的两个 webhook 路径", () => {
		expect(isSuperagentWebhook({ method: "POST", url: "/api/superagent/webhooks/github" })).toBe(true);
		expect(isSuperagentWebhook({ method: "POST", url: "/api/superagent/webhooks/feishu?x=1" })).toBe(true);
		expect(isSuperagentWebhook({ method: "GET", url: "/api/superagent/webhooks/github" })).toBe(false);
		expect(isSuperagentWebhook({ method: "POST", url: "/api/superagent/webhooks/other" })).toBe(false);
	});
});

describe("mountHttpPipeline", () => {
	it("host 不在白名单 → 403；允许 → 放行", () => {
		const { middlewares } = setup(false);
		const hostGuard = middlewares[0];

		const blocked = res();
		const nextBlocked = vi.fn();
		hostGuard({ headers: { host: "evil.example.com" } }, blocked, nextBlocked);
		expect(blocked.status).toHaveBeenCalledWith(403);
		expect(blocked.end).toHaveBeenCalledWith("host not allowed");
		expect(nextBlocked).not.toHaveBeenCalled();

		const allowed = res();
		const nextAllowed = vi.fn();
		hostGuard({ headers: { host: "localhost:3000" } }, allowed, nextAllowed);
		expect(nextAllowed).toHaveBeenCalled();
	});

	it("设备 LAN 中间件不接管时放行", () => {
		const { middlewares } = setup();
		const deviceLan = middlewares[1];
		const next = vi.fn();
		deviceLan({ headers: {} }, res(), next);
		expect(next).toHaveBeenCalled();
	});
});
