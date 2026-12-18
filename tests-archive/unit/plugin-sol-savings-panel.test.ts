// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { showModal } from "../../plugins/sol-savings/client/entry.mjs";

const flush = () => new Promise((r) => setTimeout(r, 0));

function makeStatus(overrides: Record<string, unknown> = {}) {
	return {
		installed: false,
		hasConfig: true,
		configPath: "~/.pi/agent/sol-pi.json",
		config: {
			observationPack: true,
			onlineContextCompact: true,
			actionFusion: false,
			evidencePreservingReducer: false,
			cacheWriteReadRatio: 12.5,
		},
		stats: {
			totalSavedTokens: 0,
			totalOriginalBytes: 0,
			packedCount: 0,
			toolBreakdown: {},
			plan: [],
		},
		...overrides,
	};
}

describe("sol-savings 状态与配置面板（Issue #1077）", () => {
	afterEach(() => {
		document.body.innerHTML = "";
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("扩展未安装且节省量为 0 时，Tip 直接指出未安装原因而非误导为输出未超 10KB", () => {
		showModal("", makeStatus({ installed: false }));
		const text = document.body.textContent ?? "";
		expect(text).toContain("NVlabs/SoL-Pi");
		expect(text).toMatch(/compaction is inactive|上下文压缩未启用|上下文壓縮未啟用/);
		expect(text).not.toMatch(/has not produced|尚未产生|尚未產生/);
	});

	it("扩展已安装且节省量为 0 时，保留原观察期/大输出 Tip", () => {
		showModal("", makeStatus({ installed: true }));
		const text = document.body.textContent ?? "";
		expect(text).toMatch(/has not produced|尚未产生|尚未產生/);
	});

	it("扩展未安装时点击 Save config 明确提示配置不会生效", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) })),
		);
		showModal("", makeStatus({ installed: false, hasConfig: true }));
		const buttons = Array.from(document.querySelectorAll("button"));
		const saveBtn = buttons.find((b) => b.textContent?.includes("Save") || b.textContent?.includes("保存"));
		expect(saveBtn).toBeDefined();
		saveBtn!.click();
		await flush();
		const text = document.body.textContent ?? "";
		expect(text).toMatch(/not take effect|不会生效|不會生效/);
		expect(text).toContain("NVlabs/SoL-Pi");
	});

	it("扩展已安装时点击 Save config 显示正常生效提示", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) })),
		);
		showModal("", makeStatus({ installed: true, hasConfig: true }));
		const buttons = Array.from(document.querySelectorAll("button"));
		const saveBtn = buttons.find((b) => b.textContent?.includes("Save") || b.textContent?.includes("保存"));
		expect(saveBtn).toBeDefined();
		saveBtn!.click();
		await flush();
		const text = document.body.textContent ?? "";
		expect(text).not.toMatch(/not take effect|不会生效|不會生效/);
		expect(text).toMatch(/takes effect|生效/);
	});
});
