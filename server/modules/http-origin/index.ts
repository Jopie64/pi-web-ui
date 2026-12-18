/**
 * HTTP 来源策略：Host 头与 Origin 头的校验（CSRF / DNS rebinding 防线）。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。完整安全边界仍以 server/auth-throttle.ts 为准，
 * 这里只负责「这个请求来自哪、允不允许」。
 */
import type { IncomingMessage } from "node:http";
import { httpHostAllowed } from "../../host-guard.js";

export function parseAuthority(a: string): { hostname: string; port: string } {
	try {
		const u = new URL(`http://${a}`);
		return { hostname: u.hostname.toLowerCase(), port: u.port || "80" };
	} catch {
		return { hostname: "", port: "" };
	}
}

export interface OriginPolicyDeps {
	allowHosts: string[];
	allowOrigins: string[];
	hasAuthToken: boolean;
	/** 移动端 Origin 授权（设备令牌）；由组合根注入。 */
	mobileOriginAuthorized(req: IncomingMessage): boolean;
}

export function createOriginPolicy(deps: OriginPolicyDeps): { originAllowed(req: IncomingMessage): boolean } {
	function originAllowed(req: IncomingMessage): boolean {
		const hostHeader = req.headers.host ?? "";
		if (!httpHostAllowed(hostHeader, { allowHosts: deps.allowHosts, hasAuthToken: deps.hasAuthToken })) {
			return false;
		}
		const host = parseAuthority(hostHeader.toLowerCase());
		if (deps.allowHosts.length > 0 && !deps.allowHosts.includes(host.hostname)) {
			return false;
		}
		const origin = req.headers.origin;
		if (!origin) return true;
		const o = origin.toLowerCase();
		if (deps.allowOrigins.includes(o)) return true;
		if (deps.mobileOriginAuthorized(req)) return true;
		if (o === "null") return false;
		const ori = parseAuthority(o.replace(/^[a-z]+:\/\//, ""));
		if (ori.hostname === host.hostname && ori.port === host.port) return true;
		return false;
	}
	return { originAllowed };
}
