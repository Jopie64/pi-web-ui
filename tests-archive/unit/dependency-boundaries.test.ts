/**
 * 依赖方向守卫（原则见 docs/design-philosophy.md §2）。
 *
 * 目标方向（参照 keel）：shared（协议/纯函数） ← server ← web
 * - server 不得 import web/desktop/mobile/browser 的代码
 * - shared 不得 import 任何上层
 * - web 目前直接 import 了 server 的模块（历史欠账）。清单**只减不增**：
 *   新代码先把要用的东西上收到 shared/，别再往白名单里加。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, dirname, sep } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "../..");

/** web 允许继续引用的 server 模块（历史欠账，只减不增）。 */
const WEB_SERVER_ALLOWLIST = new Set([
	"server/core/runtime/approval-default-rules",
	"server/core/runtime/tool-catalog",
	"server/device-center/bots",
	"server/device-center/delivery-subject",
	"server/device-center/desktop-clipboard-bridge",
	"server/device-center/desktop-clipboard-dialog",
	"server/device-center/desktop-clipboard-manual",
	"server/device-center/desktop-clipboard-protocol",
	"server/device-center/desktop-clipboard-status",
	"server/device-center/desktop-file-manager",
	"server/device-center/desktop-files-bridge",
	"server/device-center/desktop-files-browser",
	"server/device-center/desktop-files-protocol",
	"server/device-center/desktop-preferences",
	"server/device-center/desktop-theme",
	"server/device-center/device-label",
	"server/device-center/store",
	"server/device-center/verification-limits",
	"server/preset-fields",
	"server/prompt-composer",
	"server/protocol-version",
	"server/terminal-query",
	"server/tool-manager",
]);

function collect(dir: string, exts: RegExp): string[] {
	const out: string[] = [];
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === "node_modules") continue;
			out.push(...collect(path, exts));
		} else if (exts.test(entry.name)) {
			out.push(path);
		}
	}
	return out;
}

function moduleId(from: string, specifier: string): string {
	const abs = resolve(dirname(from), specifier);
	return relative(ROOT, abs)
		.split(sep)
		.join("/")
		.replace(/\.(ts|tsx|js|mjs)$/, "")
		.replace(/\/index$/, "");
}

function importsOf(file: string): string[] {
	const source = readFileSync(file, "utf8");
	const specs: string[] = [];
	const re = /(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g;
	let match;
	while ((match = re.exec(source))) {
		if (match[1].startsWith(".")) specs.push(match[1]);
	}
	return specs;
}

function offenders(fromDir: string, forbidden: string[], exts: RegExp): string[] {
	const bad: string[] = [];
	for (const file of collect(join(ROOT, fromDir), exts)) {
		for (const spec of importsOf(file)) {
			const id = moduleId(file, spec);
			if (forbidden.some((prefix) => id === prefix || id.startsWith(`${prefix}/`))) {
				bad.push(`${relative(ROOT, file).split(sep).join("/")} → ${id}`);
			}
		}
	}
	return bad;
}

describe("依赖方向守卫", () => {
	const CODE = /\.(ts|tsx)$/;

	it("server 不 import web/desktop/mobile/browser", () => {
		expect(offenders("server", ["web", "desktop", "mobile", "browser"], CODE)).toEqual([]);
	});

	it("shared 不 import 任何上层", () => {
		expect(offenders("shared", ["server", "web", "desktop", "mobile", "browser"], CODE)).toEqual([]);
	});

	it("web import 的 server 模块都在只减不增的白名单里", () => {
		const bad: string[] = [];
		for (const file of collect(join(ROOT, "web/src"), CODE)) {
			for (const spec of importsOf(file)) {
				const id = moduleId(file, spec);
				if (!id.startsWith("server/")) continue;
				if (!WEB_SERVER_ALLOWLIST.has(id)) bad.push(`${relative(ROOT, file).split(sep).join("/")} → ${id}`);
			}
		}
		expect(bad, "先上收到 shared/，不要直接把 server 模块引进来").toEqual([]);
	});

	it("白名单里没有失效条目（引用消失后要顺手删掉）", () => {
		const used = new Set<string>();
		for (const file of collect(join(ROOT, "web/src"), CODE)) {
			for (const spec of importsOf(file)) {
				const id = moduleId(file, spec);
				if (WEB_SERVER_ALLOWLIST.has(id)) used.add(id);
			}
		}
		expect([...WEB_SERVER_ALLOWLIST].filter((id) => !used.has(id))).toEqual([]);
	});
});
