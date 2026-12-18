import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { createOriginPolicy, parseAuthority } from "./index.js";

function req(headers: Record<string, string>): IncomingMessage {
	return { headers } as unknown as IncomingMessage;
}

function policy(overrides: Partial<Parameters<typeof createOriginPolicy>[0]> = {}) {
	return createOriginPolicy({
		allowHosts: [],
		allowOrigins: [],
		hasAuthToken: false,
		mobileOriginAuthorized: () => false,
		...overrides,
	});
}

describe("parseAuthority", () => {
	it("解析 host:port，缺省端口按 80", () => {
		expect(parseAuthority("localhost:3000")).toEqual({ hostname: "localhost", port: "3000" });
		expect(parseAuthority("127.0.0.1:8080")).toEqual({ hostname: "127.0.0.1", port: "8080" });
		expect(parseAuthority("Example.COM")).toEqual({ hostname: "example.com", port: "80" });
	});

	it("坏 authority 返回空值", () => {
		expect(parseAuthority("bad host!!")).toEqual({ hostname: "", port: "" });
	});
});

describe("originAllowed", () => {
	it("回环 Host、无 Origin：放行", () => {
		expect(policy().originAllowed(req({ host: "127.0.0.1:3000" }))).toBe(true);
	});

	it("非回环、非内网 Host：拒绝（DNS rebinding 面）", () => {
		expect(policy().originAllowed(req({ host: "evil.example:3000" }))).toBe(false);
	});

	it("同源 Origin 放行，异源/异端口拒绝", () => {
		const p = policy();
		expect(p.originAllowed(req({ host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" }))).toBe(true);
		expect(p.originAllowed(req({ host: "127.0.0.1:3000", origin: "http://127.0.0.1:4000" }))).toBe(false);
		expect(p.originAllowed(req({ host: "127.0.0.1:3000", origin: "https://evil.example" }))).toBe(false);
	});

	it("Origin: null 一律拒绝", () => {
		expect(policy().originAllowed(req({ host: "127.0.0.1:3000", origin: "null" }))).toBe(false);
	});

	it("显式 allowOrigins / 移动端授权放行", () => {
		expect(
			policy({ allowOrigins: ["https://app.example"] }).originAllowed(
				req({ host: "127.0.0.1:3000", origin: "https://app.example" }),
			),
		).toBe(true);
		expect(
			policy({ mobileOriginAuthorized: () => true }).originAllowed(
				req({ host: "127.0.0.1:3000", origin: "capacitor://localhost" }),
			),
		).toBe(true);
	});

	it("配了 allowHosts 就只认名单（连回环也拒）", () => {
		const p = policy({ allowHosts: ["myhost"] });
		expect(p.originAllowed(req({ host: "myhost:1234" }))).toBe(true);
		expect(p.originAllowed(req({ host: "127.0.0.1:1234" }))).toBe(false);
	});

	it("有口令时 Host 校验放行任意 Host", () => {
		expect(policy({ hasAuthToken: true }).originAllowed(req({ host: "evil.example:3000" }))).toBe(true);
	});
});
