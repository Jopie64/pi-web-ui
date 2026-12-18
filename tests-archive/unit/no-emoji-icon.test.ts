import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 守卫：UI 里禁把 emoji 当图标。
 *
 * emoji 图标的问题不是「不好看」，而是**不可控**：字形由系统字体决定（macOS 彩色、Windows 另一种
 * 形状、Android 又一套），基线/宽度随字形漂移，不跟 `currentColor` 走（暗色主题里刺眼），
 * 换平台就换脸。图标一律走 `web/src/host-icon.tsx` 的词表（Lucide + 品牌 Simple Icons）。
 *
 * 允许的「排版符号」只是文字感的 dingbat（勾/叉/星/菜单/箭头），它们跟字体走但不会彩色化。
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");

/** 允许的排版符号（非彩色 emoji）。新增要慎重：能换成 HostIcon 就别往这里加。 */
const ALLOWED_SYMBOLS = new Set([
	"✓", // 2713
	"✗", // 2717
	"✕", // 2715
	"★", // 2605
	"☆", // 2606
	"☐", // 2610
	"➔", // 2794
	"✎", // 270E
]);

const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/gu;

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name === "dist") continue;
		const p = join(dir, name);
		if (statSync(p).isDirectory()) walk(p, out);
		else if (/\.(ts|tsx|css|json)$/.test(name)) out.push(p);
	}
	return out;
}

function badChars(text: string): string[] {
	const hits = new Set<string>();
	for (const m of text.matchAll(EMOJI_RE)) if (!ALLOWED_SYMBOLS.has(m[0])) hits.add(m[0]);
	return [...hits];
}

const rel = (p: string) => p.slice(ROOT.length + 1);

describe("emoji 图标守卫", () => {
	it("web/src（含 i18n 文案）里没有把 emoji 当图标", () => {
		const offenders: string[] = [];
		for (const file of walk(join(ROOT, "web/src"))) {
			const bad = badChars(readFileSync(file, "utf8"));
			if (bad.length) offenders.push(`${rel(file)}: ${bad.join(" ")}`);
		}
		expect(offenders).toEqual([]);
	});

	it("内置插件 manifest / 目录的 icon 只用词表名", () => {
		const offenders: string[] = [];
		const pluginsDir = join(ROOT, "plugins");
		for (const id of readdirSync(pluginsDir)) {
			const file = join(pluginsDir, id, "manifest.json");
			let manifest: { icon?: unknown };
			try {
				manifest = JSON.parse(readFileSync(file, "utf8"));
			} catch {
				continue;
			}
			if (typeof manifest.icon !== "string") continue;
			const bad = badChars(manifest.icon);
			if (bad.length) offenders.push(`plugins/${id}/manifest.json: ${manifest.icon}`);
		}
		const catalog = JSON.parse(readFileSync(join(pluginsDir, "catalog.json"), "utf8")) as {
			id?: string;
			icon?: unknown;
		}[];
		for (const entry of catalog) {
			if (typeof entry.icon !== "string") continue;
			if (badChars(entry.icon).length) offenders.push(`plugins/catalog.json#${entry.id ?? "?"}: ${entry.icon}`);
		}
		expect(offenders).toEqual([]);
	});

	it("插件 icon 用到的名字都在宿主词表里（异体拼写不会画成空白）", async () => {
		const { HOST_ICON_NAMES } = await import("../../web/src/host-icon.js");
		const known = new Set(HOST_ICON_NAMES);
		const pluginsDir = join(ROOT, "plugins");
		const missing: string[] = [];
		for (const id of readdirSync(pluginsDir)) {
			const file = join(pluginsDir, id, "manifest.json");
			let manifest: { icon?: unknown; iconSvg?: unknown };
			try {
				manifest = JSON.parse(readFileSync(file, "utf8"));
			} catch {
				continue;
			}
			// 自绘 SVG 优先于名字，所以只有「没有 iconSvg 的名字」必须命中词表
			if (manifest.iconSvg || typeof manifest.icon !== "string") continue;
			if (!known.has(manifest.icon)) missing.push(`${id}: ${manifest.icon}`);
		}
		expect(missing).toEqual([]);
	});
});
