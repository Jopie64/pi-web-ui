import { describe, expect, it } from "vitest";
import { PLUGIN_DEPS_INSTALL_FLAGS } from "../../server/plugin-facilities.js";

/**
 * 守卫：宿主补装插件依赖时**不许改写插件的依赖声明**。
 *
 * `ensureDeps` 的语义是「插件声明了 openhongguo@~0.4.0，缺了就替它装上」。npm 默认 `save=true`，
 * 于是 `npm install openhongguo@~0.4.0` 会把解析结果（`^0.4.1`）写回插件的 `package.json`——
 * 宿主悄悄改掉了作者写的契约，`hongguo-sdk-version` 守卫随即变红，软链开发时还会直接污染仓库。
 */
describe("插件依赖补装的 npm 开关", () => {
	it("固定带 --no-save", () => {
		expect(PLUGIN_DEPS_INSTALL_FLAGS).toContain("--no-save");
	});

	it("不带会把声明写回去的 --save / --save-prod", () => {
		expect(PLUGIN_DEPS_INSTALL_FLAGS).not.toContain("--save");
		expect(PLUGIN_DEPS_INSTALL_FLAGS).not.toContain("--save-prod");
	});

	it("仍然是 install 子命令，且不交互（CI/服务端里不能卡在审计或资金提示上）", () => {
		expect(PLUGIN_DEPS_INSTALL_FLAGS[0]).toBe("install");
		expect(PLUGIN_DEPS_INSTALL_FLAGS).toContain("--no-audit");
		expect(PLUGIN_DEPS_INSTALL_FLAGS).toContain("--no-fund");
	});
});
