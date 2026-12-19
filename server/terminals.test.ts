import { describe, expect, it } from "vitest";
import { queryTerminalOutput } from "./terminals.js";

const output = ["build ok", "warning: slow", "done"].join("\n");

describe("terminals · 查询回执跟界面语言走", () => {
	it("search 命中标题默认中文", () => {
		const r = queryTerminalOutput(output, { search: "warning" });
		expect(r.text).toContain("── 匹配行 2 ──");
	});

	it("lang=en 时命中标题与无匹配提示都是英文", () => {
		const hit = queryTerminalOutput(output, { search: "warning" }, false, null, "en");
		expect(hit.text).toContain("── Match at line 2 ──");
		const miss = queryTerminalOutput(output, { search: "nope" }, false, null, "en");
		expect(miss.text).toBe("(no matches)");
	});

	it("head/tail 行号不受语言影响", () => {
		expect(queryTerminalOutput(output, { tail: 1 }, false, null, "en").text).toBe("3: done");
	});
});
