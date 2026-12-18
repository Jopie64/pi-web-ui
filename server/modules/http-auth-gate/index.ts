/**
 * HTTP 鉴权门：口令 / cookie 会话校验、登录页、401 回执与 webhook 放行。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。安全边界的全量规则仍以
 * server/auth-throttle.ts 与 docs/archive/architecture-core.md 为准。
 */
import type { Express, Request, Response } from "express";
import type { AuthSessionStore } from "../../auth-session.js";
import type { TlsProbe } from "../../auth-cookie.js";
import type { ProxyHit } from "../../http-proxy.js";
import type { LocalePackStatus } from "../../locales.js";
import type { UnauthorizedPageOptions } from "../../unauthorized-page.js";
import type { RequestAuth } from "../request-auth/index.js";

/** 装配面：有状态实例与请求判据全部来自组合根。 */
export interface HttpAuthGateDeps {
	authToken: () => string;
	livePreviewCapability: (req: { method: string; path: string }) => ProxyHit | undefined;
	proxyHttp: (hit: ProxyHit, req: Request, res: Response) => void;
	verifyRequestAuth: RequestAuth["verifyRequestAuth"];
	cookieToken: RequestAuth["cookieToken"];
	isTlsRequest: (req: TlsProbe) => boolean;
	buildPiWebTokenCookie: (encodedValue: string, maxAge: number, secure: boolean) => string;
	TOKEN_COOKIE_MAX_AGE_SECONDS: number;
	queryToken: RequestAuth["queryToken"];
	authSessions: AuthSessionStore;
	clearPiWebTokenCookies: () => [string, string];
	isSelfAuthenticatedWebhook: (req: Request) => boolean;
	isLoopbackAddress: (remoteAddress: string | undefined) => boolean;
	listPacks: (dataDir: string) => LocalePackStatus[];
	DATA_DIR: string;
	readLangCookie: (header: string | null | undefined) => string | null;
	buildLangCookie: (lang: string) => string;
	renderUnauthorizedHtml: (options: UnauthorizedPageOptions) => string;
	PORT: number;
	AUTH_ERROR_PARAM: string;
	sanitizeNextPath: (raw: unknown) => string;
	resolvePageLang: (input: {
		query?: unknown;
		cookie?: string | null;
		acceptLanguage?: string | null;
		available?: readonly string[];
	}) => { lang: string; explicit: boolean };
}

export function mountAuthGate(app: Express, deps: HttpAuthGateDeps): void {
	const {
		authToken,
		livePreviewCapability,
		proxyHttp,
		verifyRequestAuth,
		cookieToken,
		isTlsRequest,
		buildPiWebTokenCookie,
		TOKEN_COOKIE_MAX_AGE_SECONDS,
		queryToken,
		authSessions,
		clearPiWebTokenCookies,
		isSelfAuthenticatedWebhook,
		isLoopbackAddress,
		listPacks,
		DATA_DIR,
		readLangCookie,
		buildLangCookie,
		renderUnauthorizedHtml,
		PORT,
		AUTH_ERROR_PARAM,
		sanitizeNextPath,
		resolvePageLang,
	} = deps;
	app.use((req, res, next) => {
		const preview = livePreviewCapability(req);
		if (preview) {
			proxyHttp(preview, req, res);
			return;
		}
		if (!authToken()) {
			next();
			return;
		}
		const auth = verifyRequestAuth(req);
		const ok = auth.ok;
		const cookie = cookieToken(req);
		const secure = isTlsRequest(req);
		if (auth.ok) {
			if (auth.kind === "session") {
				res.setHeader(
					"Set-Cookie",
					buildPiWebTokenCookie(encodeURIComponent(auth.sid), TOKEN_COOKIE_MAX_AGE_SECONDS, secure),
				);
			} else if (queryToken(req) || Boolean(req.headers.accept?.includes("text/html"))) {
				const { sid } = authSessions.create({
					ip: req.socket?.remoteAddress,
					userAgent: req.headers["user-agent"],
				});
				res.setHeader(
					"Set-Cookie",
					buildPiWebTokenCookie(encodeURIComponent(sid), TOKEN_COOKIE_MAX_AGE_SECONDS, secure),
				);
			}
		} else if (cookie) {
			res.setHeader("Set-Cookie", clearPiWebTokenCookies());
		}
		// 入站 webhook 自带 token（Hub 侧严格比对，见 hub-webhooks 的 incomingWebhookToken）：
		// 外部平台不可能持有本机口令，只能靠 webhook token 证明身份。只放行这一条精确路径，
		// 不放宽到整个 /api/rooms —— 否则修"公网回调恒 401"会以相反方向变成越权。
		if (req.path === "/api/health" || ok || isSelfAuthenticatedWebhook(req)) {
			next();
			return;
		}
		const isHtml = Boolean(req.headers.accept?.includes("text/html"));
		if (isHtml) {
			const isLoopback = isLoopbackAddress(req.socket?.remoteAddress);
			res.status(401);
			res.setHeader("Content-Type", "text/html; charset=utf-8");
			res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
			// 登录页的语言：?lang= > cookie > Accept-Language > zh（cookie 是登录前唯一能读到的偏好，见 issue #955）
			const installedLangs = listPacks(DATA_DIR)
				.filter((pack) => pack.installed)
				.map((pack) => ({ code: pack.code, nativeName: pack.nativeName }));
			const availableLangs = [
				{ code: "zh", nativeName: "简体中文" },
				{ code: "en", nativeName: "English" },
				...installedLangs,
			];
			const resolvedLang = resolvePageLang({
				query: req.query?.lang,
				cookie: readLangCookie(req.headers.cookie),
				acceptLanguage: req.headers["accept-language"],
				available: availableLangs.map((l) => l.code),
			});
			if (resolvedLang.explicit) {
				const prior = res.getHeader("Set-Cookie");
				const cookies = Array.isArray(prior) ? [...prior] : prior ? [String(prior)] : [];
				cookies.push(buildLangCookie(resolvedLang.lang));
				res.setHeader("Set-Cookie", cookies);
			}
			const nextTarget = new URL(req.originalUrl ?? "/", "http://localhost");
			nextTarget.searchParams.delete("lang");
			res.send(
				renderUnauthorizedHtml({
					isLoopback,
					isStaleCookie: Boolean(cookie),
					port: PORT,
					authFailed: req.query?.[AUTH_ERROR_PARAM] !== undefined,
					nextPath: sanitizeNextPath(nextTarget.pathname + nextTarget.search),
					lang: resolvedLang.lang,
					langs: availableLangs,
				}),
			);
			return;
		}
		res
			.status(401)
			.send(
				cookie
					? "unauthorized: KEEL_TOKEN required — 服务端口令已变更？已清除旧 token cookie，请用当前 ?token= 重新进入"
					: "unauthorized: KEEL_TOKEN required (?token=…)",
			);
	});
}
