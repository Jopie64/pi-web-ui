/**
 * HTTP 鉴权面：setup 页与保存、口令登录表单、会话换取 / 查看 / 注销 / 吊销。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。鉴权判定在
 * server/modules/request-auth/，请求门禁在 server/modules/http-auth-gate/，
 * 这里只负责这些路由本身的注册。
 */
import express from "express";
import type { Express } from "express";
import type { AuthSessionStore } from "../../auth-session.js";
import {
	buildPiWebTokenCookie,
	clearPiWebTokenCookies,
	isTlsRequest,
	TOKEN_COOKIE_MAX_AGE_SECONDS,
} from "../../auth-cookie.js";
import { AUTH_LOGIN_PATH, loginFailureLocation, sanitizeNextPath } from "../../auth-login.js";
import { authBlocked, noteAuthFailure, resetAuth } from "../../auth-throttle.js";
import { loadServerFileConfig, saveServerFileConfig, tokenWarning } from "../../server-config.js";
import { saveSetupConfig } from "../../setup-config.js";
import { renderSetupHtml } from "../../setup-page.js";
import { setupGate } from "../../setup-gate.js";
import type { RequestAuth } from "../request-auth/index.js";

export interface HttpAuthRoutesDeps {
	app: Express;
	getAuthToken: () => string;
	setAuthToken: (token: string) => void;
	authSessions: AuthSessionStore;
	closeSocketsForSids: (sids: Iterable<string>) => void;
	requestAuth: Pick<RequestAuth, "cookieToken" | "requestMasterTokens" | "sameSecret">;
	host: string;
	port: number;
	allowHosts: string[];
	allowOrigins: string[];
	dataDir: string;
}

export function mountHttpAuthRoutes(deps: HttpAuthRoutesDeps): void {
	const {
		app,
		getAuthToken,
		setAuthToken,
		authSessions,
		closeSocketsForSids,
		requestAuth,
		host,
		port,
		allowHosts,
		allowOrigins,
		dataDir,
	} = deps;
	const { cookieToken, requestMasterTokens, sameSecret } = requestAuth;

	app.get("/setup", setupGate, (_req, res) => {
		res.setHeader("Content-Type", "text/html; charset=utf-8");
		res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
		res.end(renderSetupHtml());
	});

	app.get("/api/setup/status", setupGate, (_req, res) => {
		res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
		const token = getAuthToken();
		res.json({
			ok: true,
			token,
			tokenSet: token.length > 0,
			tokenWarning: token ? tokenWarning(token) : "",
			host,
			port,
			allowHosts: allowHosts.join(","),
			allowOrigins: allowOrigins.join(","),
			configFile: `${dataDir}/server-config.json`,
		});
	});

	app.post("/api/setup/save", setupGate, async (req, res) => {
		const result = await saveSetupConfig(
			req.body,
			loadServerFileConfig(dataDir),
			{ token: getAuthToken(), host, port, allowHosts, allowOrigins },
			(next) => saveServerFileConfig(dataDir, next),
		);
		if (!result.ok) {
			res.status(result.status).json({ ok: false, error: result.error });
			return;
		}
		const prevToken = getAuthToken();
		setAuthToken(result.nextToken);
		if (result.tokenApplied || prevToken !== getAuthToken()) {
			closeSocketsForSids(authSessions.revokeAll());
		}
		if (getAuthToken()) {
			const { sid } = authSessions.create({
				ip: req.socket?.remoteAddress,
				userAgent: req.headers["user-agent"],
			});
			res.setHeader(
				"Set-Cookie",
				buildPiWebTokenCookie(encodeURIComponent(sid), TOKEN_COOKIE_MAX_AGE_SECONDS, isTlsRequest(req)),
			);
		} else if (result.tokenApplied) {
			res.setHeader("Set-Cookie", clearPiWebTokenCookies());
		}
		res.json({
			ok: true,
			tokenApplied: result.tokenApplied,
			restartRequired: result.restartRequired,
			saved: result.saved,
		});
	});

	// 口令登录表单：原生 POST → 303 → GET，浏览器密码管理器才愿意询问「是否保存密码」
	// （JS preventDefault + `?token=` 跳转不满足条件）。安全约束见 server/auth-login.ts。
	// 必须注册在 http-auth-gate 中间件之前。
	app.post(AUTH_LOGIN_PATH, express.urlencoded({ extended: false, limit: "8kb" }), (req, res) => {
		const body = (req.body ?? {}) as Record<string, unknown>;
		const submitted = typeof body.token === "string" ? body.token.trim() : "";
		const next = sanitizeNextPath(body.next);
		const address = req.socket?.remoteAddress;
		// 登录表单不走 `tokenOk()`（它只比 header/cookie/query），所以这里单独问一次同一个判据：
		// 否则“表单登录”就是绕过限速的旁路。
		if (authBlocked(address)) {
			res.redirect(303, loginFailureLocation(next));
			return;
		}
		if (getAuthToken() && submitted && sameSecret(submitted)) {
			resetAuth(address);
			const { sid } = authSessions.create({ ip: address, userAgent: req.headers["user-agent"] });
			res.setHeader(
				"Set-Cookie",
				buildPiWebTokenCookie(encodeURIComponent(sid), TOKEN_COOKIE_MAX_AGE_SECONDS, isTlsRequest(req)),
			);
			res.redirect(303, next);
			return;
		}
		if (getAuthToken() && submitted) noteAuthFailure(address);
		res.redirect(303, loginFailureLocation(next));
	});

	// 移动端 / 原生客户端用主口令换取会话 sid（issue #969 第二层）：
	// 受同一份 `auth-throttle` 限速保护，换取成功后下发 sid 与 HttpOnly cookie。
	app.post("/__pi/session/exchange", (req, res) => {
		if (!getAuthToken()) {
			res.json({ ok: true, authRequired: false });
			return;
		}
		const address = req.socket?.remoteAddress;
		if (authBlocked(address)) {
			res.status(429).json({ ok: false, error: "too_many_attempts" });
			return;
		}
		const body = (req.body ?? {}) as Record<string, unknown>;
		const bodyToken = typeof body.token === "string" ? body.token.trim() : "";
		const candidates = [...requestMasterTokens(req), ...(bodyToken ? [bodyToken] : [])];
		if (candidates.some(sameSecret)) {
			resetAuth(address);
			const { sid, session } = authSessions.create({ ip: address, userAgent: req.headers["user-agent"] });
			res.setHeader(
				"Set-Cookie",
				buildPiWebTokenCookie(encodeURIComponent(sid), TOKEN_COOKIE_MAX_AGE_SECONDS, isTlsRequest(req)),
			);
			res.json({
				ok: true,
				sid,
				id: session.id,
				expiresAt: session.expiresAt,
				maxAge: TOKEN_COOKIE_MAX_AGE_SECONDS,
			});
			return;
		}
		noteAuthFailure(address);
		res.status(401).json({ ok: false, error: "unauthorized" });
	});

	app.get("/__pi/session", (req, res) => {
		const sid = cookieToken(req);
		const current = sid ? authSessions.peek(sid) : undefined;
		res.json({
			ok: true,
			authEnabled: Boolean(getAuthToken()),
			currentId: current?.id ?? null,
			sessions: getAuthToken() ? authSessions.list(sid) : [],
		});
	});

	app.post("/__pi/session/logout", (req, res) => {
		const sid = cookieToken(req);
		if (sid) {
			authSessions.revoke(sid);
			closeSocketsForSids([sid]);
		}
		res.setHeader("Set-Cookie", clearPiWebTokenCookies());
		res.json({ ok: true });
	});

	app.post("/__pi/session/revoke", (req, res) => {
		const body = (req.body ?? {}) as { all?: unknown; id?: unknown };
		const currentSid = cookieToken(req);
		if (body.all === true) {
			const revoked = authSessions.revokeAll();
			closeSocketsForSids(revoked);
			res.setHeader("Set-Cookie", clearPiWebTokenCookies());
			res.json({ ok: true, revoked: revoked.length });
			return;
		}
		const targetId = typeof body.id === "string" ? body.id.trim() : "";
		if (!targetId) {
			if (currentSid) {
				authSessions.revoke(currentSid);
				closeSocketsForSids([currentSid]);
			}
			res.setHeader("Set-Cookie", clearPiWebTokenCookies());
			res.json({ ok: true, revoked: Boolean(currentSid) });
			return;
		}
		const result = authSessions.revokeById(targetId);
		if (result.sid) {
			closeSocketsForSids([result.sid]);
			if (result.sid === currentSid) res.setHeader("Set-Cookie", clearPiWebTokenCookies());
		}
		res.json({ ok: true, revoked: result.revoked });
	});
}
