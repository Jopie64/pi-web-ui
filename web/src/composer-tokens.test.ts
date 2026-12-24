import { describe, expect, it } from "vitest";
import {
	attachmentToken,
	removeTokenOnce,
	renameTokenOnce,
	resolveTokenAfterCaret,
	resolveTokenBeforeCaret,
} from "./composer-tokens";

describe("attachmentToken：一个附件一个正文替身", () => {
	it("文件用路径，没路径退回名字；页面 / 画布 / 对话用名字", () => {
		expect(attachmentToken({ path: "src/a.ts", name: "a.ts", mode: "reference" })).toBe("@src/a.ts");
		expect(attachmentToken({ path: "", name: "image.png" })).toBe("@image.png");
		expect(attachmentToken({ path: "tab-1", name: "首页", mode: "page" })).toBe("@首页");
		expect(attachmentToken({ path: "g1", name: "流程", mode: "canvas" })).toBe("@流程");
		expect(attachmentToken({ path: "", name: "上一轮", mode: "conversation" })).toBe("@上一轮");
	});

	it("引用卡片没有 token（它就是原文），空名空路径也没有", () => {
		expect(attachmentToken({ mode: "quote", quote: { text: "x" } })).toBeNull();
		expect(attachmentToken({ path: "", name: "" })).toBeNull();
	});
});

describe("resolveTokenBeforeCaret：退格整块删", () => {
	const tokens = ["@src/a.ts", "@a.ts", "@image.png"];

	it("命中 token（带不带尾随空格都算），并优先最长匹配", () => {
		expect(resolveTokenBeforeCaret("@src/a.ts ", 10, tokens)).toEqual({
			tokenStart: 0,
			tokenEnd: 10,
			token: "@src/a.ts",
		});
		expect(resolveTokenBeforeCaret("看 @a.ts", 7, tokens)).toMatchObject({ tokenStart: 2, token: "@a.ts" });
	});

	it("前一个字符还是词字符时不认（邮箱 / 长单词内部）", () => {
		expect(resolveTokenBeforeCaret("mail@a.ts", 9, tokens)).toBeNull();
	});

	it("没有对应附件的手打 @提及也整块删，但不给 token", () => {
		expect(resolveTokenBeforeCaret("请看 @whatever", 12, tokens)).toEqual({ tokenStart: 3, tokenEnd: 12 });
	});
});

describe("resolveTokenAfterCaret：Delete 与退格对称", () => {
	it("只在 token 正好从光标开始时命中", () => {
		expect(resolveTokenAfterCaret("@image.png 后面", 0, ["@image.png"])).toEqual({
			tokenStart: 0,
			tokenEnd: 10,
			token: "@image.png",
		});
		expect(resolveTokenAfterCaret(" @image.png", 0, ["@image.png"])).toBeNull();
	});
});

describe("removeTokenOnce / renameTokenOnce", () => {
	it("删除只吃一处（同名第二个还在），行尾时把多余空格一起收掉", () => {
		const two = "前面 @image.png @image.png ";
		const once = removeTokenOnce(two, "@image.png");
		expect(once?.match(/@image\.png/g)).toHaveLength(1);
		expect(removeTokenOnce(once!, "@image.png")).toBe("前面");
	});

	it("改名只改最后一处，没有就返回 null", () => {
		expect(renameTokenOnce("@a.png @a.png", "@a.png", "@a-annotated.png")).toBe("@a.png @a-annotated.png");
		expect(renameTokenOnce("@a.png", "@b.png", "@b.png")).toBeNull();
		expect(renameTokenOnce("@a.png", "@a.png", "@a.png")).toBeNull();
	});
});
