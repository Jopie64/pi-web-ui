/**
 * 全局字号单源守卫（issue #1100）。
 *
 * 界面字号只有一条路：`var(--fs-<原 px>)` → `web/src/styles/ui-scale.css` 的令牌表 → 乘 `--ui-scale`。
 * 裸 px 写字号会在「设置 → 全局字号缩放」调整后原地不动（用户看到的就是界面忽大忽小、部分文字不长），
 * 这类漏网靠人眼在 1800 多处声明里找不现实，所以在这里拦。
 *
 * 例外只有内容型视图：画布（`styles/canvas.css`）与文件预览（`styles/file-preview.css`）自带缩放，
 * 它们的 px 是内容坐标，随全局倍率一起放大就是双重缩放。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TOKENS_CSS = join(ROOT, "web", "src", "styles", "ui-scale.css");
const STYLES_CSS = join(ROOT, "web", "src", "styles.css");
const THEMES_DIR = join(ROOT, "themes");

/** 自带缩放的视图：内容坐标不参与全局字号。 */
const CONTENT_VIEW_CSS = new Set(["web/src/styles/canvas.css", "web/src/styles/file-preview.css"]);

function listCss(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name === ".git" || name === "dist") continue;
		const full = join(dir, name);
		if (statSync(full).isDirectory()) listCss(full, out);
		else if (name.endsWith(".css")) out.push(full);
	}
	return out;
}

const webCss = listCss(join(ROOT, "web"))
	.map((f) => relative(ROOT, f).split("\\").join("/"))
	.filter((rel) => !rel.startsWith("web/dist/"));
const themeCss = listCss(THEMES_DIR).map((f) => relative(ROOT, f).split("\\").join("/"));

const tokensCss = readFileSync(TOKENS_CSS, "utf8");
const tokenValues = new Map(
	[...tokensCss.matchAll(/(--fs-[0-9-]+):\s*calc\(([\d.]+)px \* var\(--ui-scale\)\);/g)].map((m) => [
		m[1],
		Number(m[2]),
	]),
);

describe("全局字号令牌（web/src/styles/ui-scale.css）", () => {
	it("默认 100%，根 font-size 也随倍率走（rem/em 字号一起跟随）", () => {
		expect(tokensCss).toMatch(/--ui-scale:\s*1;/);
		expect(
			tokensCss,
			"根 font-size 必须写成 calc(16px * var(--ui-scale))：GroupIntegration 这类内联 rem 字号靠它跟随",
		).toMatch(/font-size:\s*calc\(16px \* var\(--ui-scale\)\);/);
	});

	it("令牌名就是原 px 值（--fs-11-5 ↔ 11.5px）", () => {
		expect(tokenValues.size).toBeGreaterThan(20);
		for (const [token, px] of tokenValues) {
			expect(String(px).replace(".", "-"), `${token} 的数值与名字不符`).toBe(token.replace("--fs-", ""));
		}
	});

	it("styles.css 必须引入令牌表", () => {
		expect(readFileSync(STYLES_CSS, "utf8")).toContain('@import "./styles/ui-scale.css" layer(base);');
	});
});

describe("界面 CSS 的字号只走令牌", () => {
	it("web/src 下的界面样式不再出现裸 px 字号", () => {
		const offenders: string[] = [];
		for (const rel of webCss) {
			if (rel === "web/src/styles/ui-scale.css" || CONTENT_VIEW_CSS.has(rel)) continue;
			const body = readFileSync(join(ROOT, rel), "utf8");
			body.split("\n").forEach((line, i) => {
				if (!/(?<![-a-z])font-size\s*:/.test(line) || !/\d(?:\.\d+)?px/.test(line)) return;
				offenders.push(`${rel}:${i + 1} ${line.trim()}`);
			});
		}
		expect(
			offenders,
			"界面字号必须写 var(--fs-<原 px>)，否则「设置 → 全局字号缩放」对它无效：" +
				"画布与文件预览是唯一例外（自带缩放），其余文件一律令牌化",
		).toEqual([]);
	});

	it("主题也不许用裸 px 字号（主题层压过 base 层，会绕开令牌）", () => {
		const offenders: string[] = [];
		for (const rel of themeCss) {
			readFileSync(join(ROOT, rel), "utf8")
				.split("\n")
				.forEach((line, i) => {
					if (!/(?<![-a-z])font-size\s*:/.test(line) || !/\d(?:\.\d+)?px/.test(line)) return;
					offenders.push(`${rel}:${i + 1} ${line.trim()}`);
				});
		}
		expect(offenders, "主题里的字号同样写 var(--fs-*)，否则换主题就把倍率覆盖掉了").toEqual([]);
	});

	it("主题禁定义 --ui-scale / --fs-*（「独立于主题」就是靠这条成立的）", () => {
		const offenders: string[] = [];
		for (const rel of themeCss) {
			readFileSync(join(ROOT, rel), "utf8")
				.split("\n")
				.forEach((line, i) => {
					if (/(--ui-scale|--fs-[0-9-]+)\s*:/.test(line)) offenders.push(`${rel}:${i + 1}`);
				});
		}
		expect(offenders).toEqual([]);
	});

	it("引用的 --fs-* 都有定义（未定义的 var() 会让整条声明失效）", () => {
		const undefinedRefs: string[] = [];
		for (const rel of [...webCss, ...themeCss]) {
			if (rel === "web/src/styles/ui-scale.css") continue;
			readFileSync(join(ROOT, rel), "utf8")
				.split("\n")
				.forEach((line, i) => {
					for (const m of line.matchAll(/var\((--fs-[0-9-]+)/g)) {
						if (!tokenValues.has(m[1])) undefinedRefs.push(`${rel}:${i + 1} ${m[1]}`);
					}
				});
		}
		expect(undefinedRefs).toEqual([]);
	});
});
