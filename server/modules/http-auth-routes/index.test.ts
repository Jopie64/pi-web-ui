import type { Express } from "express";
import { describe, expect, it, vi } from "vitest";
import { AUTH_LOGIN_PATH, loginFailureLocation } from "../../auth-login.js";
import { mountHttpAuthRoutes } from "./index.js";

type Handler = (req: FakeReq, res: FakeRes) => void;

interface FakeReq {
	body?: unknown;
	headers: Record<string, string | undefined>;
	socket: { remoteAddress: string };
	secure?: boolean;
}

interface FakeRes {
	statusCode: number;
	body: unknown;
	redirectLocation?: string;
	redirectCode?: number;
	headers: Map<string, unknown>;
	setHeader(k: string, v: unknown): void;
	status(code: number): FakeRes;
	json(body: unknown): FakeRes;
	redirect(code: number, location: string): void;
	end(): void;
}

function req(over: Partial<FakeReq> = {}): FakeReq {
	return { headers: {}, socket: { remoteAddress: "127.0.0.1" }, ...over };
}

function res(): FakeRes {
	const headers = new Map<string, unknown>();
	const r: FakeRes = {
		statusCode: 200,
		body: undefined,
		headers,
		setHeader: (k, v) => headers.set(k.toLowerCase(), v),
		status(code) {
			r.statusCode = code;
			return r;
		},
		json(body) {
			r.body = body;
			return r;
		},
		redirect(code, location) {
			r.redirectCode = code;
			r.redirectLocation = location;
		},
		end() {},
	};
	return r;
}

function setup(over: Record<string, unknown> = {}) {
	const routes = new Map<string, Handler[]>();
	const record =
		(method: string) =>
		(path: string, ...handlers: Handler[]) => {
			routes.set(`${method} ${path}`, handlers);
		};
	const app = { get: record("GET"), post: record("POST") } as unknown as Express;
	const authSessions = {
		create: vi.fn(() => ({ sid: "sid-1", session: { id: "id-1", expiresAt: 42 } })),
		peek: vi.fn(() => ({ id: "id-1" })),
		list: vi.fn(() => [{ id: "id-1" }]),
		revoke: vi.fn(() => true),
		revokeAll: vi.fn(() => ["sid-1", "sid-2"]),
		revokeById: vi.fn((id: string) => ({ revoked: true, sid: id === "id-current" ? "sid-1" : "sid-2" })),
	};
	const closeSocketsForSids = vi.fn();
	const deps = {
		app,
		getAuthToken: () => "tok-1",
		setAuthToken: vi.fn(),
		authSessions,
		closeSocketsForSids,
		requestAuth: {
			cookieToken: () => "sid-1",
			requestMasterTokens: () => [],
			sameSecret: (candidate: string) => candidate === "tok-1",
		},
		host: "127.0.0.1",
		port: 1234,
		allowHosts: [],
		allowOrigins: [],
		dataDir: "data",
		...over,
	};
	mountHttpAuthRoutes(deps as never);
	const route = (key: string) => {
		const handlers = routes.get(key);
		if (!handlers) throw new Error(`route not mounted: ${key}`);
		return handlers[handlers.length - 1];
	};
	return { route, routes, deps, authSessions, closeSocketsForSids };
}

describe("http-auth-routes", () => {
	it("setup 与登录表单路由都注册在鉴权门禁之前的位置", () => {
		const { routes } = setup();
		expect(routes.has("GET /setup")).toBe(true);
		expect(routes.has("GET /api/setup/status")).toBe(true);
		expect(routes.has("POST /api/setup/save")).toBe(true);
		expect(routes.get(`POST ${AUTH_LOGIN_PATH}`)?.length).toBe(2); // urlencoded 中间件 + 处理器
	});

	it("/api/setup/status 回显当前口令与监听信息", () => {
		const { route } = setup();
		const r = res();
		route("GET /api/setup/status")(req(), r);
		expect(r.body).toMatchObject({ ok: true, token: "tok-1", tokenSet: true, host: "127.0.0.1", port: 1234 });
	});

	it("登录表单：口令正确 → 建会话、下发 cookie、303 回跳", () => {
		const { route, authSessions } = setup();
		const r = res();
		route(`POST ${AUTH_LOGIN_PATH}`)(req({ body: { token: "tok-1", next: "/chat?x=1" } }), r);
		expect(authSessions.create).toHaveBeenCalledTimes(1);
		expect(String(r.headers.get("set-cookie"))).toContain("pi_web_token=sid-1");
		expect(r.redirectCode).toBe(303);
		expect(r.redirectLocation).toBe("/chat?x=1");
	});

	it("登录表单：口令错误 → 303 回失败页，不建会话", () => {
		const { route, authSessions } = setup();
		const r = res();
		route(`POST ${AUTH_LOGIN_PATH}`)(req({ body: { token: "wrong", next: "/chat" } }), r);
		expect(authSessions.create).not.toHaveBeenCalled();
		expect(r.redirectCode).toBe(303);
		expect(r.redirectLocation).toBe(loginFailureLocation("/chat"));
	});

	it("会话换取：未设口令 → authRequired:false", () => {
		const { route } = setup({ getAuthToken: () => "" });
		const r = res();
		route("POST /__pi/session/exchange")(req(), r);
		expect(r.body).toEqual({ ok: true, authRequired: false });
	});

	it("会话换取：口令正确 → 返回 sid 与 cookie；错误 → 401", () => {
		const { route, authSessions } = setup();
		const ok = res();
		route("POST /__pi/session/exchange")(req({ body: { token: "tok-1" }, socket: { remoteAddress: "10.0.0.1" } }), ok);
		expect(authSessions.create).toHaveBeenCalledTimes(1);
		expect(ok.body).toMatchObject({ ok: true, sid: "sid-1", id: "id-1", expiresAt: 42 });
		expect(String(ok.headers.get("set-cookie"))).toContain("pi_web_token=sid-1");

		const bad = res();
		route("POST /__pi/session/exchange")(req({ body: { token: "nope" }, socket: { remoteAddress: "10.0.0.2" } }), bad);
		expect(bad.statusCode).toBe(401);
		expect(bad.body).toEqual({ ok: false, error: "unauthorized" });
	});

	it("会话列表：有口令时列出会话，并标记当前会话", () => {
		const { route } = setup();
		const r = res();
		route("GET /__pi/session")(req(), r);
		expect(r.body).toMatchObject({ ok: true, authEnabled: true, currentId: "id-1", sessions: [{ id: "id-1" }] });
	});

	it("注销：吊销当前会话、关闭其 socket 并清 cookie", () => {
		const { route, authSessions, closeSocketsForSids } = setup();
		const r = res();
		route("POST /__pi/session/logout")(req(), r);
		expect(authSessions.revoke).toHaveBeenCalledWith("sid-1");
		expect(closeSocketsForSids).toHaveBeenCalledWith(["sid-1"]);
		expect(String(r.headers.get("set-cookie"))).toContain("pi_web_token=");
		expect(r.body).toEqual({ ok: true });
	});

	it("吊销全部：返回数量并清 cookie", () => {
		const { route, closeSocketsForSids } = setup();
		const r = res();
		route("POST /__pi/session/revoke")(req({ body: { all: true } }), r);
		expect(closeSocketsForSids).toHaveBeenCalledWith(["sid-1", "sid-2"]);
		expect(r.body).toEqual({ ok: true, revoked: 2 });
	});

	it("吊销指定会话：只在目标是当前会话时清 cookie", () => {
		const { route, closeSocketsForSids } = setup();
		const other = res();
		route("POST /__pi/session/revoke")(req({ body: { id: "id-2" } }), other);
		expect(closeSocketsForSids).toHaveBeenCalledWith(["sid-2"]);
		expect(other.headers.has("set-cookie")).toBe(false);

		const current = res();
		route("POST /__pi/session/revoke")(req({ body: { id: "id-current" } }), current);
		expect(String(current.headers.get("set-cookie"))).toContain("pi_web_token=");
	});
});
