import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Express } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountHttpPluginsRoutes } from "./index.js";

type Handler = (req: FakeReq, res: FakeRes, next?: () => void) => void;

interface FakeReq {
	method: string;
	path: string;
	query: Record<string, unknown>;
	params: Record<string, string>;
	headers: Record<string, string | undefined>;
	socket: { remoteAddress: string };
}

interface FakeRes {
	statusCode: number;
	headers: Map<string, unknown>;
	ended?: string;
	sentFile?: string;
	setHeader(k: string, v: unknown): void;
	status(code: number): FakeRes;
	json(body: unknown): FakeRes;
	end(body?: string): void;
	sendFile(path: string, opts?: unknown, cb?: (err: unknown) => void): void;
}

function req(over: Partial<FakeReq> = {}): FakeReq {
	return {
		method: "GET",
		path: "/",
		query: {},
		params: {},
		headers: {},
		socket: { remoteAddress: "127.0.0.1" },
		...over,
	};
}

function res(): FakeRes {
	const headers = new Map<string, unknown>();
	const r: FakeRes = {
		statusCode: 200,
		headers,
		setHeader: (k, v) => headers.set(k.toLowerCase(), v),
		status(code) {
			r.statusCode = code;
			return r;
		},
		json() {
			return r;
		},
		end(body) {
			r.ended = body;
		},
		sendFile(path, _opts, cb) {
			r.sentFile = path;
			cb?.(undefined);
		},
	};
	return r;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function setup(over: Record<string, unknown> = {}) {
	const routes = new Map<string, Handler[]>();
	const record =
		(method: string) =>
		(pathOrHandler: string | string[] | Handler, ...handlers: Handler[]) => {
			if (typeof pathOrHandler === "function") {
				routes.set(`${method} /`, [pathOrHandler]);
				return;
			}
			for (const p of Array.isArray(pathOrHandler) ? pathOrHandler : [pathOrHandler])
				routes.set(`${method} ${p}`, handlers);
		};
	const app = { get: record("GET"), all: record("ALL"), use: record("USE") } as unknown as Express;
	const pluginMgr = {
		handleHttp: vi.fn(),
		findProxy: vi.fn(() => undefined as unknown),
		isDomBundleBlocked: vi.fn(() => false),
	};
	const proxyHttp = vi.fn();
	const pluginsDir = tempDir("keel-plugins-");
	const pluginSharedDir = tempDir("keel-shared-");
	mountHttpPluginsRoutes({
		app,
		pluginsDir,
		pluginSharedDir,
		getPluginMgr: () => pluginMgr as never,
		proxyHttp,
		getWorkspace: (clientId: string) => (clientId === "known" ? { cwd: "/w", workspaceRoots: ["/w"] } : undefined),
		splatParam: (r) => String(r.params.splat ?? ""),
		...over,
	});
	const route = (key: string) => {
		const handlers = routes.get(key);
		if (!handlers) throw new Error(`route not mounted: ${key}`);
		return handlers[handlers.length - 1];
	};
	return { route, routes, pluginMgr, proxyHttp, pluginsDir, pluginSharedDir };
}

describe("http-plugins", () => {
	it("插件 API：未知 clientId → 400；已知 → 交给 PluginManager 并带工作区", () => {
		const { route, pluginMgr } = setup();
		const bad = res();
		route("ALL /plugins-api/:id/*splat")(req({ params: { id: "demo", splat: "x" }, query: { clientId: "nope" } }), bad);
		expect(bad.statusCode).toBe(400);
		expect(pluginMgr.handleHttp).not.toHaveBeenCalled();

		const ok = res();
		route("ALL /plugins-api/:id/*splat")(
			req({ method: "POST", params: { id: "demo", splat: "api/x" }, query: { clientId: "known" } }),
			ok,
		);
		expect(pluginMgr.handleHttp).toHaveBeenCalledWith("demo", "POST", "api/x", expect.anything(), ok, {
			cwd: "/w",
			roots: ["/w"],
		});
	});

	it("代理中间件：命中交给 proxyHttp，未命中放行", () => {
		const { route, pluginMgr, proxyHttp } = setup();
		const hit = { target: "http://127.0.0.1:1" };
		pluginMgr.findProxy.mockReturnValueOnce(hit);
		const r = res();
		route("USE /")(req({ path: "/proxied" }), r, () => {});
		expect(proxyHttp).toHaveBeenCalledWith(hit, expect.anything(), r);

		const next = vi.fn();
		route("USE /")(req({ path: "/other" }), res(), next);
		expect(next).toHaveBeenCalled();
	});

	it("插件前端文件：未授权 DOM 访问 → 403，缺失 → 404，存在 → no-cache 分发", () => {
		const { route, pluginMgr, pluginsDir } = setup();
		pluginMgr.isDomBundleBlocked.mockReturnValueOnce(true);
		const blocked = res();
		route("GET /plugins/:id/client/*splat")(req({ params: { id: "demo", splat: "a.js" } }), blocked);
		expect(blocked.statusCode).toBe(403);

		const missing = res();
		route("GET /plugins/:id/client/*splat")(req({ params: { id: "demo", splat: "../escape.js" } }), missing);
		expect(missing.statusCode).toBe(404);

		mkdirSync(join(pluginsDir, "demo", "client"), { recursive: true });
		writeFileSync(join(pluginsDir, "demo", "client", "a.js"), "export {}");
		const ok = res();
		route("GET /plugins/:id/client/*splat")(req({ params: { id: "demo", splat: "a.js" } }), ok);
		expect(ok.headers.get("content-type")).toContain("text/javascript");
		expect(ok.headers.get("cache-control")).toBe("no-cache");
		expect(ok.sentFile).toBe(join(pluginsDir, "demo", "client", "a.js"));
	});

	it("共享 SDK 文件：缺失 → 404，存在 → 分发", () => {
		const { route, pluginSharedDir } = setup();
		const missing = res();
		route("GET /plugins-shared/*splat")(req({ params: { splat: "x.mjs" } }), missing);
		expect(missing.statusCode).toBe(404);

		writeFileSync(join(pluginSharedDir, "x.mjs"), "export {}");
		const ok = res();
		route("GET /plugins-shared/*splat")(req({ params: { splat: "x.mjs" } }), ok);
		expect(ok.sentFile).toBe(join(pluginSharedDir, "x.mjs"));
	});
});
