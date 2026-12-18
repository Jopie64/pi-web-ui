import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * 守卫：图标键里的图标必须落在键盒正中（截图上就是「按钮对齐了、图标却偏 / 偏大」）。
 *
 * 这一条踩过两次坑，两次都不是「图标画歪了」，而是按钮的**默认样式**在捣鬼：
 *
 * 1. `<button>` 的 UA 内边距是 `1px 6px`。不清零时 24px 的键内容区只剩 12px，13px 的图标塞不进去，
 *    就被顶右 0.67px（左 6 / 右 4.67）——一排里只有没清内边距的那几颗偏，肉眼看就是「图标没居中」。
 * 2. 全局 `button > svg { min-width: 1em }` 会把**显式写小**的图标（如标签里 10px 的铅笔/叉）按字号
 *    撑成 13.33px，键盒留白从 3/3 变成 1.33/1.33。这条 1em 本意是兜 iOS <17 WebKit 把内联 svg 压成
 *    0 宽（issue #399），所以它只能待在 WebKit 的 `@supports` 里，不能全局生效。
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name === "dist") continue;
		const p = join(dir, name);
		if (statSync(p).isDirectory()) walk(p, out);
		else if (name.endsWith(".css")) out.push(p);
	}
	return out;
}

const CSS_FILES = walk(join(ROOT, "web/src"));

interface Rule {
	selector: string;
	body: string;
	/** 外层 at-rule 的头（`@supports (-webkit-touch-callout: none)` / `@media (...)` / `@layer base`…） */
	atRules: string[];
}

/** 极简 css 扫描：逐字符跟花括号，记下每条规则自己的选择器、声明体和外层 at-rule。 */
function rules(css: string): Rule[] {
	const src = css.replace(/\/\*[\s\S]*?\*\//g, "");
	const stack: (Rule & { kind: "at" | "rule" })[] = [];
	const out: Rule[] = [];
	let token = "";
	for (const ch of src) {
		if (ch === "{") {
			const header = token.replace(/\s+/g, " ").trim();
			token = "";
			const atRules = stack.filter((f) => f.kind === "at").map((f) => f.selector);
			stack.push({ kind: header.startsWith("@") ? "at" : "rule", selector: header, body: "", atRules });
			continue;
		}
		if (ch === "}") {
			const frame = stack.pop();
			token = "";
			if (!frame) continue;
			if (frame.kind === "rule") out.push({ selector: frame.selector, body: frame.body, atRules: frame.atRules });
			continue;
		}
		token += ch;
		if (stack.length > 0) stack[stack.length - 1].body += ch;
	}
	return out;
}

describe("图标键几何守卫", () => {
	it("`button > svg` 的 1em 下限只在 WebKit 的 @supports 里（否则会把显式写小的图标撑成大字号）", () => {
		const offenders: string[] = [];
		let seen = 0;
		for (const file of CSS_FILES) {
			for (const rule of rules(readFileSync(file, "utf8"))) {
				if (!/^button\s*>\s*svg$/.test(rule.selector)) continue;
				seen += 1;
				if (!/min-(width|height)\s*:\s*1em/.test(rule.body)) continue;
				const scoped = rule.atRules.some((at) => at.startsWith("@supports") && /-webkit-touch-callout/.test(at));
				if (!scoped) offenders.push(`${relative(ROOT, file)}（外层：${rule.atRules.join(" / ") || "无 at-rule"}）`);
			}
		}
		expect(offenders).toEqual([]);
		// 扫描器本身也要自证：`button > svg` 至少还存在一条（有人把整条规则删了同样要重估，不是静默通过）
		expect(seen).toBeGreaterThan(0);
	});

	it("抽屉里那几排图标键显式 `padding: 0`（UA 的 1px 6px 会把图标顶右 0.67px）", () => {
		const css = readFileSync(join(ROOT, "web/src/drawer.css"), "utf8");
		const all = rules(css);
		for (const selector of [
			".td-actions .icon-btn",
			".bottom-dock .bd-acts .icon-btn",
			".gd-titlebar .gd-actions .icon-btn",
		]) {
			const rule = all.find((r) => r.selector === selector);
			expect(rule, `${selector} 规则不存在`).toBeTruthy();
			expect(rule!.body, `${selector} 必须显式 padding: 0`).toMatch(/padding:\s*0;/);
		}
	});
});
