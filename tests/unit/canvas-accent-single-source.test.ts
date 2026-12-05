/**
 * 画布主题色兜底单源守卫。
 *
 * 背景：主题强调色的单源是 `web/src/styles.css` 的 `--accent: #8b5cf6`，但画布多处把
 * `var(--accent, …)` 的兜底写死成**另一支紫** `#a855f7`（更亮、更偏品红）。内联 style 与
 * SVG 属性本来就能直接解析 `var(--accent)`，兜底只该服务于拿不到 CSS 作用域的离屏导出，
 * 并且必须来自 `web/src/components/canvas/canvas-colors.ts`——否则主题一换，导出图与界面
 * 就是两个颜色。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CANVAS_ACCENT_CONTRAST_FALLBACK, CANVAS_ACCENT_FALLBACK } from "../../web/src/components/canvas/canvas-colors";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const STYLES_PATH = join(ROOT, "web", "src", "styles.css");
const CANVAS_DIR = join(ROOT, "web", "src", "components", "canvas");
/** 画布自己的样式文件：主题色兜底也算画布域，同样不许出现漂移紫。 */
const CANVAS_CSS = join(ROOT, "web", "src", "styles", "canvas.css");

/** 历史漂移值：与 `--accent` 的 #8b5cf6 不是同一支紫。 */
const DRIFT_PURPLE = /#a855f7/i;

/** 从 styles.css 抽令牌默认值（`:root` 里的第一条声明即基线）。 */
function themeToken(name: string): string {
	const css = readFileSync(STYLES_PATH, "utf8");
	const match = new RegExp(`--${name}\\s*:\\s*([^;]+);`).exec(css);
	expect(match, `web/src/styles.css 里找不到 --${name} 声明`).not.toBeNull();
	return match![1]!.trim();
}

function canvasSources(): { file: string; text: string }[] {
	const files: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir)) {
			const full = join(dir, entry);
			if (statSync(full).isDirectory()) {
				walk(full);
				continue;
			}
			if (/\.(ts|tsx)$/.test(entry)) files.push(full);
		}
	};
	walk(CANVAS_DIR);
	expect(files.length).toBeGreaterThan(0);
	return files.map((file) => ({ file: relative(ROOT, file).replace(/\\/g, "/"), text: readFileSync(file, "utf8") }));
}

describe("画布主题色：兜底单源", () => {
	it("CANVAS_ACCENT_FALLBACK 与 styles.css 的 --accent 默认值一致", () => {
		expect(CANVAS_ACCENT_FALLBACK.toLowerCase()).toBe(themeToken("accent").toLowerCase());
		expect(CANVAS_ACCENT_FALLBACK).toMatch(/^#[0-9a-f]{6}$/i);
	});

	it("CANVAS_ACCENT_CONTRAST_FALLBACK 与 styles.css 的 --accent-contrast 默认值一致", () => {
		expect(CANVAS_ACCENT_CONTRAST_FALLBACK.toLowerCase()).toBe(themeToken("accent-contrast").toLowerCase());
	});

	it("画布源码里不再出现历史漂移紫 #a855f7", () => {
		const offenders = canvasSources()
			.filter(({ text }) => DRIFT_PURPLE.test(text))
			.map(({ file }) => file);
		expect(offenders, `这些文件仍在用漂移紫 #a855f7：改回 var(--accent) / canvas-colors 单源`).toEqual([]);
		// 画布样式文件同样不能留漂移紫（它不随 tsx 扫描，单列一条）。
		expect(DRIFT_PURPLE.test(readFileSync(CANVAS_CSS, "utf8")), "web/src/styles/canvas.css 仍有 #a855f7").toBe(false);
	});

	it("画布不再给 accent 令牌写死兜底色（一律直接用 var(--accent)）", () => {
		const hardcoded = /var\(--accent[a-z-]*\s*,\s*#/;
		const offenders = canvasSources()
			.filter(({ text }) => hardcoded.test(text))
			.map(({ file }) => file);
		expect(offenders, "accent 令牌的兜底必须来自 canvas-colors.ts，不能在内联样式里写字面色").toEqual([]);
	});
});
