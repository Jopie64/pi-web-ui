import { describe, expect, it } from "vitest";
import { formatTextQuote, parseTextQuote, readTextQuote } from "./text-quote.js";

describe("text-quote", () => {
	it("readTextQuote 只收形状完整的引用", () => {
		expect(readTextQuote(null)).toBeNull();
		expect(readTextQuote("x")).toBeNull();
		expect(readTextQuote({ text: "  ", messageId: "m1", role: "user" })).toBeNull();
		expect(readTextQuote({ text: "hi", messageId: "", role: "user" })).toBeNull();
		expect(readTextQuote({ text: "hi", messageId: "m1", role: "" })).toBeNull();
		expect(readTextQuote({ text: "hi", messageId: "m1", role: "user" })).toEqual({
			text: "hi",
			messageId: "m1",
			role: "user",
		});
	});

	it("空 sessionId 不保留，非空才带上", () => {
		expect(readTextQuote({ text: "hi", messageId: "m1", role: "user", sessionId: "" })).not.toHaveProperty("sessionId");
		expect(readTextQuote({ text: "hi", messageId: "m1", role: "user", sessionId: "s1" })).toMatchObject({
			sessionId: "s1",
		});
	});

	it("format → parse 往返一致", () => {
		const quote = { text: "选中的文字", messageId: "m1", role: "assistant", sessionId: "s1" };
		const wrapped = formatTextQuote(quote);
		expect(wrapped.startsWith("<quoted-text>\n")).toBe(true);
		expect(wrapped.endsWith("\n</quoted-text>")).toBe(true);
		expect(parseTextQuote(wrapped)).toEqual(quote);
	});

	it("parse 只认完整包裹，坏 JSON 返回 null", () => {
		expect(parseTextQuote("普通文字")).toBeNull();
		expect(parseTextQuote("<quoted-text>\n不是JSON\n</quoted-text>")).toBeNull();
		expect(parseTextQuote('<quoted-text>\n{"text":"hi"}\n</quoted-text>')).toBeNull();
	});
});
