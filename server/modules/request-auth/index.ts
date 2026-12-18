/**
 * 请求鉴权：cookie 会话或口令（Bearer / x-pi-token / `?token=`）。
 *
 * 口令失败计数的唯一接入点（issue #969）：HTTP 中间件与 WS 升级都经过 verifyRequestAuth，
 * 所以限速挂在「比对口令/会话」这个动作上，而不是某条路由上。
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { decodeCookieToken } from "../../auth-cookie.js";
import type { AuthSessionStore } from "../../auth-session.js";
import { authBlocked, noteAuthFailure, resetAuth } from "../../auth-throttle.js";

export type AuthRequest = { headers: IncomingMessage["headers"]; url?: string; socket?: { remoteAddress?: string } };

export type RequestAuthResult =
	{ ok: true; kind: "session"; sid: string } | { ok: true; kind: "token" } | { ok: false };

export interface RequestAuth {
	queryToken(req: { url?: string }): string;
	requestMasterTokens(req: { headers: IncomingMessage["headers"]; url?: string }): string[];
	sameSecret(candidate: string): boolean;
	verifyRequestAuth(req: AuthRequest): RequestAuthResult;
	tokenOk(req: AuthRequest): boolean;
	cookieToken(req: { headers: IncomingMessage["headers"] }): string;
}

export function createRequestAuth(deps: { authToken: string; sessions: AuthSessionStore }): RequestAuth {
	const { authToken, sessions } = deps;

	function queryToken(req: { url?: string }): string {
		try {
			const q = new URL(req.url ?? "/", "http://localhost").searchParams.get("token");
			return q ? q.trim() : "";
		} catch {
			return "";
		}
	}

	function requestMasterTokens(req: { headers: IncomingMessage["headers"]; url?: string }): string[] {
		const out: string[] = [];
		const auth = req.headers.authorization;
		if (typeof auth === "string" && auth.startsWith("Bearer ")) out.push(auth.slice(7).trim());
		const header = req.headers["x-pi-token"];
		if (typeof header === "string") out.push(header.trim());
		const q = queryToken(req);
		if (q) out.push(q);
		return out.filter(Boolean);
	}

	function sameSecret(candidate: string): boolean {
		const a = createHash("sha256").update(candidate).digest();
		const b = createHash("sha256").update(authToken).digest();
		return timingSafeEqual(a, b);
	}

	function verifyRequestAuth(req: AuthRequest): RequestAuthResult {
		const address = req.socket?.remoteAddress;
		if (authBlocked(address)) return { ok: false };
		const sid = cookieToken(req);
		if (sid && sessions.verify(sid)) {
			resetAuth(address);
			return { ok: true, kind: "session", sid };
		}
		if (requestMasterTokens(req).some(sameSecret)) {
			resetAuth(address);
			return { ok: true, kind: "token" };
		}
		noteAuthFailure(address);
		return { ok: false };
	}

	function tokenOk(req: AuthRequest): boolean {
		return verifyRequestAuth(req).ok;
	}

	function cookieToken(req: { headers: IncomingMessage["headers"] }): string {
		const cookie = req.headers.cookie;
		if (typeof cookie !== "string") return "";
		for (const part of cookie.split(";")) {
			const [k, ...rest] = part.trim().split("=");
			if (k === "pi_web_token") return decodeCookieToken(rest.join("=").trim());
		}
		return "";
	}

	return { queryToken, requestMasterTokens, sameSecret, verifyRequestAuth, tokenOk, cookieToken };
}
