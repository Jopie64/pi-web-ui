import { describe, expect, it } from "vitest";
import { rememberedImageSize, rememberImageSize } from "./image-aspect.js";

describe("image-aspect", () => {
	it("记住后再查能拿到自然宽高", () => {
		rememberImageSize("a.png", 800, 600);
		expect(rememberedImageSize("a.png")).toEqual({ w: 800, h: 600 });
	});

	it("非法尺寸不记（0/负数/NaN）", () => {
		rememberImageSize("b.png", 0, 100);
		rememberImageSize("b.png", 100, -1);
		rememberImageSize("b.png", Number.NaN, 100);
		expect(rememberedImageSize("b.png")).toBeUndefined();
	});

	it("空 src 与未知 src 返回 undefined", () => {
		expect(rememberedImageSize("")).toBeUndefined();
		expect(rememberedImageSize("never-seen.png")).toBeUndefined();
		rememberImageSize("", 10, 10);
		expect(rememberedImageSize("")).toBeUndefined();
	});

	it("超过上限后丢最旧的条目，总数有界", () => {
		for (let i = 0; i < 600; i++) rememberImageSize(`lru-${i}.png`, 10, 10);
		expect(rememberedImageSize("lru-0.png")).toBeUndefined();
		expect(rememberedImageSize("lru-599.png")).toEqual({ w: 10, h: 10 });
	});
});
