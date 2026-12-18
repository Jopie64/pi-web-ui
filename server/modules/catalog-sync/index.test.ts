import { beforeEach, describe, expect, it, vi } from "vitest";

const sync = vi.hoisted(() => ({
	plugin: vi.fn(async (_url: string, _opts: unknown, _deps: unknown) => ({ ok: true, entries: [], installed: [] })),
	theme: vi.fn(async (_url: string, _path: string) => ({ ok: true, entries: [] })),
}));
vi.mock("../../plugin-catalog-sync.js", () => ({ syncPluginCatalog: sync.plugin }));
vi.mock("../../theme-catalog.js", () => ({ syncThemeCatalog: sync.theme }));

import { startCatalogSync } from "./index.js";

function wiring(over: Partial<Parameters<typeof startCatalogSync>[0]> = {}) {
	const pushCatalog = vi.fn();
	const afterInstall = vi.fn();
	const w = {
		dataDir: "C:/data",
		pluginCatalogUrlEnv: undefined as string | undefined,
		pluginInstallEnv: undefined as string | undefined,
		pluginMgr: {
			customCatalogPath: "C:/data/plugins/custom.json",
			communityCatalogPath: "C:/data/plugins/community.json",
			pushCatalog,
		},
		installer: {} as never,
		afterInstall,
		themeCatalogUrl: "https://themes.example/catalog.json",
		themeCatalogPath: "C:/data/themes.json",
		themeCatalogDisabled: false,
		...over,
	};
	return { w, pushCatalog, afterInstall };
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe("catalog-sync", () => {
	it("未设置环境变量：用官方目录、只推列表不自动安装", async () => {
		const { w, pushCatalog, afterInstall } = wiring();
		startCatalogSync(w);
		await vi.waitFor(() => expect(sync.plugin).toHaveBeenCalledTimes(1));

		const [url, opts, deps] = sync.plugin.mock.calls[0] as [
			string,
			{ install: boolean },
			{ pluginsDir: string; afterWrite(): Promise<void> },
		];
		expect(url).toBe("https://xing-shuyin.github.io/pi-web-ui-plugins/catalog.json");
		expect(opts).toEqual({ install: false });
		expect(deps.pluginsDir.replaceAll("\\", "/")).toBe("C:/data/plugins");
		await deps.afterWrite();
		expect(pushCatalog).toHaveBeenCalledTimes(1);
		expect(afterInstall).not.toHaveBeenCalled();
	});

	it.each(["0", "off", "false", "no", "  "])("目录地址为 %j：关闭预同步", async (value) => {
		const { w } = wiring({ pluginCatalogUrlEnv: value });
		startCatalogSync(w);
		await new Promise((r) => setTimeout(r, 0));
		expect(sync.plugin).not.toHaveBeenCalled();
	});

	it("安装开关为真：install=true，afterWrite 走重载推送", async () => {
		const { w, afterInstall } = wiring({ pluginInstallEnv: "yes" });
		startCatalogSync(w);
		await vi.waitFor(() => expect(sync.plugin).toHaveBeenCalledTimes(1));

		const [, opts, deps] = sync.plugin.mock.calls[0] as [string, { install: boolean }, { afterWrite(): Promise<void> }];
		expect(opts).toEqual({ install: true });
		await deps.afterWrite();
		expect(afterInstall).toHaveBeenCalledTimes(1);
	});

	it("主题目录按开关决定是否预同步", async () => {
		startCatalogSync(wiring({ themeCatalogDisabled: true }).w);
		startCatalogSync(wiring().w);
		await vi.waitFor(() => expect(sync.theme).toHaveBeenCalledTimes(1));
		expect(sync.theme).toHaveBeenCalledWith("https://themes.example/catalog.json", "C:/data/themes.json");
	});
});
