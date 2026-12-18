import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { copyText } from "../../web/src/clipboard.js";

/**
 * 守卫：浏览器剪贴板「复制文本」只允许在 `web/src/clipboard.ts` 里落地。
 *
 * 历史教训：`navigator.clipboard.writeText` 曾在十几个组件里各写一遍，兜底策略还分两套
 * （有的带 `textarea + execCommand` 回退，有的直接 `?.writeText` 吞掉失败）。
 * 后果是同一个按钮在 http 局域网访问下有的能复制、有的静默无反馈——而调用点自己无从判断。
 *
 * 图片复制（`navigator.clipboard.write` + `ClipboardItem`）是另一种能力，不在此守卫范围。
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const webSrcDir = join(repoRoot, "web", "src");
const SINGLE_SOURCE = "web/src/clipboard.ts";

/** `navigator.clipboard.writeText` 与 `navigator.clipboard?.writeText` 都算。 */
const WRITE_TEXT = /navigator\s*\.\s*clipboard\s*\??\s*\.\s*writeText/;

function sourceFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		const abs = join(dir, entry);
		if (statSync(abs).isDirectory()) out.push(...sourceFiles(abs));
		else if (entry.endsWith(".ts") || entry.endsWith(".tsx")) out.push(abs);
	}
	return out;
}

describe("clipboard text copy single source", () => {
	it("web/src 里除 clipboard.ts 外没有人直接调 navigator.clipboard.writeText", () => {
		const offenders: string[] = [];
		for (const file of sourceFiles(webSrcDir)) {
			const rel = relative(repoRoot, file).replace(/\\/g, "/");
			if (rel === SINGLE_SOURCE) continue;
			const lines = readFileSync(file, "utf8").split("\n");
			lines.forEach((line, i) => {
				if (WRITE_TEXT.test(line)) offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
			});
		}
		expect(offenders).toEqual([]);
	});

	it("单源导出 copyText，且只有一处 writeText 调用", () => {
		expect(typeof copyText).toBe("function");

		const src = readFileSync(join(repoRoot, SINGLE_SOURCE), "utf8");
		expect(src).toMatch(/export\s+async\s+function\s+copyText\s*\(\s*text\s*:\s*string\s*\)\s*:\s*Promise<boolean>/);
		// 兜底语义：Clipboard API 失败必须回落到 execCommand 那份实现。
		expect(src).toContain("export function fallbackCopyText(");
		expect(src).toContain('document.execCommand("copy")');
	});

	it("copyText 不抛：没有可用剪贴板时只回 false", async () => {
		// node 环境没有 navigator.clipboard 也没有 document.execCommand，两条路都不通。
		await expect(copyText("whatever")).resolves.toBe(false);
	});
});
