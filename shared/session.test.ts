import { describe, expect, it } from "vitest";
import { isDefaultConversationTitle, sameSessionKey, sessionKeyId, sessionKeyOf } from "./session.js";

describe("shared/session 纯函数", () => {
	it("默认标题判定：空白 / 新对话 / New chat 等", () => {
		for (const t of [undefined, "", "   ", "新对话", "New chat", "New Chat", "对话", "Chat"]) {
			expect(isDefaultConversationTitle(t), String(t)).toBe(true);
		}
		expect(isDefaultConversationTitle("修复滚动卡顿")).toBe(false);
	});

	it("sessionKeyId：engine + 小写 id（Map 键用）", () => {
		expect(sessionKeyId(sessionKeyOf("pi", "ABC-123"))).toBe("pi:abc-123");
	});

	it("sameSessionKey：同引擎且 id 大小写不敏感相等", () => {
		expect(sameSessionKey(sessionKeyOf("pi", "abc"), sessionKeyOf("pi", "ABC"))).toBe(true);
		expect(sameSessionKey(sessionKeyOf("pi", "abc"), sessionKeyOf("codex", "abc"))).toBe(false);
		expect(sameSessionKey(undefined, sessionKeyOf("pi", "abc"))).toBe(false);
	});
});
