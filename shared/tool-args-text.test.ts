import { describe, expect, it } from "vitest";
import { formatToolArgumentsText, hasToolArguments, hasToolArgumentsText } from "./tool-args-text.js";

describe("tool-args-text", () => {
	it("空形态的入参值算「没有」：undefined / null / {} / [] / 全 undefined 对象", () => {
		for (const empty of [undefined, null, {}, [], { a: undefined }]) {
			expect(hasToolArguments(empty)).toBe(false);
			expect(formatToolArgumentsText(empty)).toBeUndefined();
		}
	});

	it("有内容时默认缩进输出，pretty:false 走紧凑格式", () => {
		expect(formatToolArgumentsText({ path: "a.ts" })).toBe('{\n  "path": "a.ts"\n}');
		expect(formatToolArgumentsText({ path: "a.ts" }, { pretty: false })).toBe('{"path":"a.ts"}');
		expect(hasToolArguments([1])).toBe(true);
	});

	it("入参文本：空形态不渲染，流式半截 JSON 必须继续渲染", () => {
		for (const empty of [undefined, "", "   ", "{}", "{ }", "[]", "null"])
			expect(hasToolArgumentsText(empty)).toBe(false);
		for (const live of ["{", '{"path": "a.ts"', "[1"]) expect(hasToolArgumentsText(live)).toBe(true);
	});
});
