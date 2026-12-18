/**
 * 内联图片上限单源守卫（docs/archive/single-source-remediation.md 批次 B）。
 *
 * 同一条不变量「一张内联图片 ≤ 2MB」曾经在 web 三处、server 五处各写一份：
 * 客户端压缩/拒绝、服务端「内联 vs 落盘」判定、消息构造时的 vision 桥判定各认各的阈值。
 * 只改一侧就会出现「已落盘返 hash，消息构造仍按旧阈值跳过」——用户拿不到自己刚贴的图。
 *
 * 数值真源：`shared/payload-limits.ts` 的 `MAX_INLINE_IMAGE_BYTES`（web 与 server 都编译它）。
 * 注意 `quick-ask-context.ts` 的 2MB 是「读文件上限」，`MAX_PATH_IMAGE_BYTES` 是「路径图最大读取」，
 * 两者语义不同，本来就该是各自的值。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MAX_INLINE_IMAGE_BYTES, MAX_INLINE_IMAGE_MB } from "../../shared/payload-limits.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** 所有使用「内联图片上限」的文件：必须引用单源，不许写字面量。 */
const CONSUMERS = [
	"web/src/image-paste.ts",
	"web/src/app/use-chat-attachments.ts",
	"web/src/components/ImageLightbox.tsx",
	"server/attachments.ts",
	"server/core-attachments-adapter.ts",
];

function source(rel: string): string {
	return readFileSync(join(ROOT, rel), "utf8");
}

describe("内联图片上限：单源", () => {
	it("数值只有一份，且是 2MB", () => {
		expect(MAX_INLINE_IMAGE_BYTES).toBe(2 * 1024 * 1024);
		expect(MAX_INLINE_IMAGE_MB).toBe(2);
	});

	it("使用方不再写 2 * 1024 * 1024 字面量", () => {
		const offenders = CONSUMERS.filter((rel) => /2\s*\*\s*1024\s*\*\s*1024/.test(source(rel)));
		expect(offenders, "改回 shared/payload-limits.js 的常量").toEqual([]);
	});

	it("使用方都真的引了单源（不是删了字面量却换成另一个数）", () => {
		const missing = CONSUMERS.filter((rel) => !/MAX_INLINE_IMAGE_BYTES/.test(source(rel)));
		expect(missing).toEqual([]);
	});

	it("服务端统一经 server/payload-limits.ts 再导，不另开一个数值", () => {
		expect(source("server/payload-limits.ts")).toContain("shared/payload-limits.js");
	});
});
