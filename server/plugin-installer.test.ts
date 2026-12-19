import { describe, expect, it, vi } from "vitest";
import { confirmPluginInstall } from "./plugin-installer.js";

describe("plugin-installer · 安装确认双语", () => {
	it("请求同时携带中英文理由，用户按界面语言看到对应文案", async () => {
		const request = vi.fn(async () => ({ ok: true }));
		const granted = await confirmPluginInstall([{ id: "demo", source: "github.com/a/demo" }], {
			permissionRequester: request,
		});

		expect(granted).toBe(true);
		const [, req] = request.mock.calls[0] as unknown as [
			string,
			{ reason?: string; reasonEn?: string; hosts?: string[] },
		];
		expect(req.hosts).toEqual(["github.com"]);
		expect(req.reason).toContain("安装确认");
		expect(req.reasonEn).toContain("Install confirmation");
		expect(req.reasonEn).toContain("demo ← github.com/a/demo");
	});

	it("已记住的授权直接放行，不再打扰用户", async () => {
		const request = vi.fn(async () => ({ ok: true }));
		const granted = await confirmPluginInstall([{ id: "demo", source: "x" }], {
			permGrants: { has: () => true, grant: () => {} },
			permissionRequester: request,
		});
		expect(granted).toBe(true);
		expect(request).not.toHaveBeenCalled();
	});

	it("remember 时写入的长期授权也带双语理由", async () => {
		const grant = vi.fn();
		const changed = vi.fn();
		await confirmPluginInstall([{ id: "demo", source: "x" }], {
			permGrants: { has: () => false, grant },
			permissionRequester: async () => ({ ok: true, remember: true }),
			onGrantsChanged: changed,
		});
		expect(grant).toHaveBeenCalledWith(
			"plugin-installer",
			"net",
			expect.objectContaining({ reasonEn: "Plugin install/update confirmation", remember: true }),
		);
		expect(changed).toHaveBeenCalled();
	});
});
