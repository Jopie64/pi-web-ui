import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { describeMaterials } from "../../server/material.js";
import { queryTerminalOutput } from "../../server/terminals.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

describe("server → client 双语：材料清单与终端检索", () => {
	it("describeMaterials: 缺省中文（旧行为），lang=en 输出英文且不含中文", () => {
		const refs = [
			{ kind: "file" as const, ref: "a.md", abs: "/p/a.md" },
			{ kind: "file" as const, ref: "b.txt", abs: "/p/b.txt" },
		];
		expect(describeMaterials(refs)).toBe("材料：a.md、b.txt");
		const en = describeMaterials(refs, "en");
		expect(en).toBe("Materials: a.md, b.txt");
		expect(en).not.toMatch(CJK);

		const many = [
			...refs,
			{ kind: "dir" as const, ref: "c", abs: "/p/c" },
			{ kind: "file" as const, ref: "d", abs: "/p/d" },
		];
		const manyEn = describeMaterials(many, "en");
		expect(manyEn).toContain("[Materials");
		expect(manyEn).not.toMatch(CJK);
	});

	it("queryTerminalOutput: search 无匹配时按 lang 出文案（缺省中文）", () => {
		expect(queryTerminalOutput("hello\nworld", { search: "nope" }).text).toBe("（无匹配）");
		expect(queryTerminalOutput("hello\nworld", { search: "nope" }, false, null, "en").text).toBe("(no matches)");
	});

	it("审批链路把双语/命中/类目/abort 信号一路带过去（防回退）", () => {
		const source = readFileSync(join(root, "server", "core", "runtime", "app", "engine-sessions.ts"), "utf8");
		expect(source).toContain("{ reasonEn }");
		expect(source).toContain("{ hits }");
		expect(source).toContain("{ category }");
		expect(source).toContain("{ signal }");
		// 不能再把两种语言压成一个字段。
		expect(source).not.toMatch(/reason:\s*reason\s*\?\?\s*reasonEn/);
	});
});
