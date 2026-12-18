import { describe, expect, it } from "vitest";
import { createAuthSessionStore } from "../../auth-session.js";
import { createRequestAuth } from "./index.js";

function makeAuth(token = "s3cret-token") {
	const sessions = createAuthSessionStore();
	const auth = createRequestAuth({ authToken: token, sessions });
	return { auth, sessions };
}

describe("request-auth", () => {
	it("queryToken：取 ?token= 并去掉空白，坏 URL 返回空串", () => {
		const { auth } = makeAuth();
		expect(auth.queryToken({ url: "/api?x=1&token=%20abc%20" })).toBe("abc");
		expect(auth.queryToken({ url: "/api" })).toBe("");
		expect(auth.queryToken({ url: "http://[bad" })).toBe("");
	});

	it("requestMasterTokens：Bearer / x-pi-token / ?token= 都算，空值过滤", () => {
		const { auth } = makeAuth();
		expect(auth.requestMasterTokens({ headers: { authorization: "Bearer abc" }, url: "/" })).toEqual(["abc"]);
		expect(auth.requestMasterTokens({ headers: { "x-pi-token": "xyz" }, url: "/" })).toEqual(["xyz"]);
		expect(auth.requestMasterTokens({ headers: {}, url: "/?token=q1" })).toEqual(["q1"]);
		expect(auth.requestMasterTokens({ headers: { authorization: "Basic abc" }, url: "/" })).toEqual([]);
	});

	it("sameSecret：只认完全一致的口令", () => {
		const { auth } = makeAuth("tok-1");
		expect(auth.sameSecret("tok-1")).toBe(true);
		expect(auth.sameSecret("tok-2")).toBe(false);
		expect(auth.sameSecret("")).toBe(false);
	});

	it("cookieToken：只读 pi_web_token 并做 URI 解码", () => {
		const { auth } = makeAuth();
		expect(auth.cookieToken({ headers: { cookie: "a=1; pi_web_token=sid%2D1; b=2" } })).toBe("sid-1");
		expect(auth.cookieToken({ headers: { cookie: "other=1" } })).toBe("");
		expect(auth.cookieToken({ headers: {} })).toBe("");
	});

	it("verifyRequestAuth：有效 cookie 会话或口令都放行，错误口令拒绝", () => {
		const { auth, sessions } = makeAuth("tok-1");
		const { sid } = sessions.create({ ip: "127.0.0.1" });
		const req = (headers: Record<string, string>) => ({ headers, url: "/", socket: { remoteAddress: "127.0.0.1" } });

		expect(auth.verifyRequestAuth(req({ cookie: `pi_web_token=${encodeURIComponent(sid)}` }))).toEqual({
			ok: true,
			kind: "session",
			sid,
		});
		expect(auth.verifyRequestAuth(req({ authorization: "Bearer tok-1" }))).toEqual({ ok: true, kind: "token" });
		expect(auth.verifyRequestAuth(req({ authorization: "Bearer nope" }))).toEqual({ ok: false });
	});
});
