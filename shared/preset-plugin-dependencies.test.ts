import { describe, expect, it } from "vitest";
import { normalizePresetPlugins, portablePresetPluginSource } from "./preset-plugin-dependencies.js";

describe("preset-plugin-dependencies", () => {
	describe("portablePresetPluginSource", () => {
		it("接受 owner/repo 与带 ref 的写法", () => {
			expect(portablePresetPluginSource("owner/repo")).toBe("owner/repo");
			expect(portablePresetPluginSource(" owner/repo#main ")).toBe("owner/repo#main");
			expect(portablePresetPluginSource("owner/repo#feat/x-1")).toBe("owner/repo#feat/x-1");
		});

		it("github URL 归一成 owner/repo", () => {
			expect(portablePresetPluginSource("https://github.com/owner/repo")).toBe("owner/repo");
			expect(portablePresetPluginSource("https://github.com/owner/repo#main")).toBe("owner/repo#main");
		});

		it("拒绝不可携带的形态", () => {
			for (const bad of [
				undefined,
				42,
				"",
				"owner",
				"owner/",
				"owner//repo",
				"owner/../repo",
				"owner/./repo",
				"a b/c",
				"owner\\repo",
				"owner/repo#",
				"owner/repo#a b",
				"owner/repo#main#extra",
				"https://gitlab.com/owner/repo",
				"https://github.com/owner/repo?x=1",
				"x".repeat(301),
			]) {
				expect(portablePresetPluginSource(bad), String(bad)).toBeUndefined();
			}
		});
	});

	describe("normalizePresetPlugins", () => {
		it("非数组得到空表", () => {
			expect(normalizePresetPlugins(null)).toEqual([]);
			expect(normalizePresetPlugins({})).toEqual([]);
		});

		it("按 id 去重、校验 id、裁剪文本、归一 source", () => {
			const out = normalizePresetPlugins([
				{ id: "ok-1", name: "  N  ", version: "1.0", source: "https://github.com/a/b" },
				{ id: "ok-1", name: "dup" },
				{ id: "bad id", name: "x" },
				{ id: "ok-2", name: "", source: "not-a-source" },
				{ id: 7 },
				"junk",
			]);
			expect(out).toEqual([{ id: "ok-1", name: "N", version: "1.0", source: "a/b" }, { id: "ok-2" }]);
		});

		it("最多 32 个", () => {
			const many = Array.from({ length: 40 }, (_, i) => ({ id: `p${i}` }));
			expect(normalizePresetPlugins(many)).toHaveLength(32);
		});
	});
});
