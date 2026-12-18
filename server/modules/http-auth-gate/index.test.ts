import type { Express } from "express";
import { describe, expect, it, vi } from "vitest";
import { mountAuthGate } from "./index.js";

interface FakeReq {
	path: string;
	originalUrl: string;
	headers: Record<string, string | undefined>;
	query: Record<string, string>;
	socket: { remoteAddress: string };
}

function req(over: Partial<FakeReq> = {}): FakeReq {
	return {
		path: "/api/state",
		originalUrl: "/api/state",
		headers: {},
		query: {},
		socket: { remoteAddress: "127.0.0.1" },
		...over,
	};
}

interface FakeRes {
	statusCode: number;
	body: unknown;
	headers: Map<string, unknown>;
	setHeader(k: string, v: unknown): void;
	getHeader(k: string): unknown;
	status(code: number): FakeRes;
	send(body: unknown): FakeRes;
}

function res(): FakeRes {
	const headers = new Map<string, unknown>();
	const r: FakeRes = {
		statusCode: 200,
		body: undefined,
		headers,
		setHeader: (k, v) => headers.set(k.toLowerCase(), v),
		getHeader: (k) => headers.get(k.toLowerCase()),
		status(code) {
			r.statusCode = code;
			return r;
		},
		send(body) {
			r.body = body;
			return r;
		},
	};
	return r;
}

function setup(over: Record<string, unknown> = {}) {
	type Gate = (request: FakeReq, response: FakeRes, next: () => void) => void;
	const mounted: Gate[] = [];
	const app = {
		use: (fn: Gate) => {
			mounted.push(fn);
		},
	} as unknown as Express;
	const deps = {
		authToken: () => "tok-1",
		livePreviewCapability: () => null,
		proxyHttp: vi.fn(),
		verifyRequestAuth: vi.fn(() => ({ ok: true, kind: "token" })),
		cookieToken: () => "",
		isTlsRequest: () => false,
		buildPiWebTokenCookie: (v: string) => `pi_web_token=${v}`,
		TOKEN_COOKIE_MAX_AGE_SECONDS: 60,
		queryToken: () => "",
		authSessions: { create: () => ({ sid: "sid-new" }) },
		clearPiWebTokenCookies: () => "pi_web_token=; Max-Age=0",
		isSelfAuthenticatedWebhook: () => false,
		isLoopbackAddress: () => true,
		listPacks: () => [],
		DATA_DIR: "data",
		readLangCookie: () => "",
		buildLangCookie: (l: string) => `lang=${l}`,
		renderUnauthorizedHtml: (o: { lang: string }) => `HTML:${o.lang}`,
		PORT: 1234,
		AUTH_ERROR_PARAM: "auth_error",
		sanitizeNextPath: (p: string) => p,
		resolvePageLang: ({ query }: { query?: string }) => ({ lang: query ?? "zh", explicit: Boolean(query) }),
		...over,
	};
	mountAuthGate(app, deps as never);
	const gate = mounted[0];
	if (!gate) throw new Error("gate not mounted");
	return { gate, deps };
}

describe("http-auth-gate", () => {
	it("没设口令：全部放行", () => {
		const { gate } = setup({ authToken: () => "" });
		const next = vi.fn();
		gate(req(), res(), next);
		expect(next).toHaveBeenCalledTimes(1);
	});

	it("实时预览能力：交给代理，不进鉴权", () => {
		const proxyHttp = vi.fn();
		const { gate } = setup({ livePreviewCapability: () => ({ port: 9 }), proxyHttp });
		const next = vi.fn();
		const r = res();
		gate(req(), r, next);
		expect(proxyHttp).toHaveBeenCalledTimes(1);
		expect(next).not.toHaveBeenCalled();
	});

	it("已鉴权口令：放行；带 ?token= 或 HTML 请求时下发会话 cookie", () => {
		const { gate } = setup({ queryToken: () => "tok-1" });
		const next = vi.fn();
		const r = res();
		gate(req(), r, next);
		expect(next).toHaveBeenCalledTimes(1);
		expect(r.headers.get("set-cookie")).toBe("pi_web_token=sid-new");
	});

	it("会话 cookie 已有效：刷新 cookie 并放行", () => {
		const { gate } = setup({ verifyRequestAuth: () => ({ ok: true, kind: "session", sid: "sid-1" }) });
		const next = vi.fn();
		const r = res();
		gate(req(), r, next);
		expect(next).toHaveBeenCalledTimes(1);
		expect(r.headers.get("set-cookie")).toBe("pi_web_token=sid-1");
	});

	it("未鉴权且带旧 cookie：先清 cookie，再回 401", () => {
		const { gate } = setup({ verifyRequestAuth: () => ({ ok: false }), cookieToken: () => "stale" });
		const r = res();
		gate(req(), r, vi.fn());
		expect(r.headers.get("set-cookie")).toBe("pi_web_token=; Max-Age=0");
		expect(r.statusCode).toBe(401);
	});

	it("未鉴权的 HTML 请求：401 + 登录页（语言来自 ?lang=）", () => {
		const { gate } = setup({ verifyRequestAuth: () => ({ ok: false }) });
		const r = res();
		gate(req({ headers: { accept: "text/html" }, query: { lang: "en" }, originalUrl: "/chat?lang=en" }), r, vi.fn());
		expect(r.statusCode).toBe(401);
		expect(r.headers.get("content-type")).toBe("text/html; charset=utf-8");
		expect(r.body).toBe("HTML:en");
		expect(String(r.headers.get("set-cookie"))).toContain("lang=en");
	});

	it("未鉴权的非 HTML 请求：纯文本 401", () => {
		const { gate } = setup({ verifyRequestAuth: () => ({ ok: false }) });
		const r = res();
		gate(req(), r, vi.fn());
		expect(r.statusCode).toBe(401);
		expect(String(r.body)).toContain("unauthorized");
	});

	it("/api/health 与自证 webhook 不需要口令", () => {
		const webhook = setup({ verifyRequestAuth: () => ({ ok: false }), isSelfAuthenticatedWebhook: () => true });
		const nextHook = vi.fn();
		webhook.gate(req({ path: "/api/rooms/r1/webhook" }), res(), nextHook);
		expect(nextHook).toHaveBeenCalledTimes(1);

		const health = setup({ verifyRequestAuth: () => ({ ok: false }) });
		const nextHealth = vi.fn();
		health.gate(req({ path: "/api/health" }), res(), nextHealth);
		expect(nextHealth).toHaveBeenCalledTimes(1);
	});
});
