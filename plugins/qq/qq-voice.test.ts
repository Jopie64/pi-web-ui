import { describe, expect, it } from "vitest";
import { slicePcmChunks, speechReplyText } from "./voice.mjs";

describe("QQ 语音切片与文本清洗", () => {
	it("不超过 58 秒的 PCM 不切片", () => {
		const sampleRate = 24000;
		const pcm = Buffer.alloc(sampleRate * 2 * 30); // 30s
		const chunks = slicePcmChunks(pcm, sampleRate);
		expect(chunks).toHaveLength(1);
		expect(chunks[0].length).toBe(pcm.length);
	});

	it("120 秒 PCM 按 58 秒切片并对齐 2 字节样本边界", () => {
		const sampleRate = 24000;
		const pcm = Buffer.alloc(sampleRate * 2 * 120); // 120s -> 58s + 58s + 4s
		const chunks = slicePcmChunks(pcm, sampleRate);
		expect(chunks).toHaveLength(3);
		expect(chunks[0].length).toBe(sampleRate * 2 * 58);
		expect(chunks[1].length).toBe(sampleRate * 2 * 58);
		expect(chunks[2].length).toBe(sampleRate * 2 * 4);
		for (const c of chunks) expect(c.length % 2).toBe(0);
	});

	it("speechReplyText 清洗 Markdown 并在超限时附带提示", () => {
		const short = speechReplyText("```js\nconsole.log(1)\n```\n你好 **世界**", 400);
		expect(short.truncated).toBe(false);
		expect(short.text).toBe("你好 世界");

		const long = speechReplyText("啊".repeat(450), 400);
		expect(long.truncated).toBe(true);
		expect(long.text).toContain("更多内容请查看文字回复");
	});
});
