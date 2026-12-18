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

const ROOT = resolve(__dirname);

/** web 允许继续引用的 server 模块（历史欠账，只减不增）。 */
const WEB_SERVER_ALLOWLIST = new Set([
	"server/device-center/bots",
	"server/device-center/store",
	"server/prompt-composer",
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

interface ModuleImport {
	spec: string;
	/** `import type` 或全部具名都是 `type X`。 */
	typeOnly: boolean;
}

function importsOf(file: string): ModuleImport[] {
	const source = readFileSync(file, "utf8");
	const out: ModuleImport[] = [];
	const stmt = /import\s+(type\s+)?([^;]*?)\s*from\s*["']([^"']+)["']/g;
	let match;
	while ((match = stmt.exec(source))) {
		const spec = match[3];
		if (!spec.startsWith(".")) continue;
		const bindings = match[2].trim();
		const named = bindings.match(/\{([^}]*)\}/)?.[1];
		const onlyNamedTypes =
			named !== undefined &&
			named
				.split(",")
				.map((x) => x.trim())
				.filter(Boolean)
				.every((x) => x.startsWith("type "));
		out.push({ spec, typeOnly: Boolean(match[1]) || (onlyNamedTypes && !bindings.replace(/\{[^}]*\}/, "").trim()) });
	}
	const dynamic = /import\s*\(\s*["']([^"']+)["']\s*\)|import\s+["']([^"']+)["']/g;
	while ((match = dynamic.exec(source))) {
		const spec = match[1] ?? match[2];
		if (spec.startsWith(".")) out.push({ spec, typeOnly: false });
	}
	return out;
}

/** 该文件里所有「非 type-only」的 import 目标（含裸模块说明符）。 */
function valueImportsOf(file: string): string[] {
	const source = readFileSync(file, "utf8");
	const out: string[] = [];
	const stmt = /import\s+(type\s+)?([^;]*?)\s*from\s*["']([^"']+)["']/g;
	let match;
	while ((match = stmt.exec(source))) {
		const bindings = match[2].trim();
		const named = bindings.match(/\{([^}]*)\}/)?.[1];
		const onlyTypes =
			named !== undefined &&
			named
				.split(",")
				.map((x) => x.trim())
				.filter(Boolean)
				.every((x) => x.startsWith("type "));
		if (!match[1] && !onlyTypes) out.push(match[3]);
	}
	return out;
}

function offenders(fromDir: string, forbidden: string[], exts: RegExp): string[] {
	return crossOffenders(fromDir, forbidden, exts);
}

function crossOffenders(fromDir: string, forbidden: string[], exts: RegExp, allow = new Set<string>()): string[] {
	const bad: string[] = [];
	for (const file of collect(join(ROOT, fromDir), exts)) {
		for (const { spec } of importsOf(file)) {
			const id = moduleId(file, spec);
			if (!forbidden.some((prefix) => id === prefix || id.startsWith(`${prefix}/`))) continue;
			if (allow.has(id)) continue;
			bad.push(`${relative(ROOT, file).split(sep).join("/")} → ${id}`);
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

	it("server/modules 只能以 type-only 方式引用组合根 index", () => {
		const bad: string[] = [];
		for (const file of collect(join(ROOT, "server/modules"), CODE)) {
			for (const { spec, typeOnly } of importsOf(file)) {
				if (moduleId(file, spec) === "server/index" && !typeOnly) {
					bad.push(relative(ROOT, file).split(sep).join("/"));
				}
			}
		}
		expect(bad, "模块不得反向依赖组合根；需要共享的东西上收到 shared/ 或独立模块").toEqual([]);
	});

	it("desktop 不 import web 或 server（Node 侧公共工具在 shared/）", () => {
		expect(crossOffenders("desktop", ["web", "server"], CODE)).toEqual([]);
	});

	it("web 不 import desktop；web 引用的 browser 模块只在白名单里", () => {
		expect(crossOffenders("web/src", ["desktop"], CODE)).toEqual([]);
		expect(crossOffenders("web/src", ["browser"], CODE, new Set(["browser/contracts"]))).toEqual([]);
	});

	it("browser / plugin-sdk / extensions 不 import server 或 web", () => {
		// 唯一豁免：内置浏览器渲染层复用应用样式表（纯 CSS，无运行时逻辑）。
		const allow = new Set(["web/src/styles.css"]);
		for (const dir of ["browser", "plugin-sdk", "extensions"]) {
			expect(crossOffenders(dir, ["server", "web"], CODE, allow), dir).toEqual([]);
		}
	});

	it("web 引用的 shared 模块必须浏览器安全（不 import node:*）", () => {
		const used = new Set<string>();
		for (const file of collect(join(ROOT, "web/src"), CODE)) {
			for (const { spec } of importsOf(file)) {
				const id = moduleId(file, spec);
				if (id.startsWith("shared/")) used.add(id);
			}
		}
		const bad: string[] = [];
		for (const id of used) {
			for (const spec of valueImportsOf(join(ROOT, `${id}.ts`))) {
				if (spec.startsWith("node:")) bad.push(`${id} → ${spec}`);
			}
		}
		expect(bad, "web 会把 shared 打进浏览器 bundle：Node 侧工具拆分到别的模块，或改成 type-only").toEqual([]);
	});

	it("web import 的 server 模块都在只减不增的白名单里", () => {
		const bad: string[] = [];
		for (const file of collect(join(ROOT, "web/src"), CODE)) {
			for (const { spec } of importsOf(file)) {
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
			for (const { spec } of importsOf(file)) {
				const id = moduleId(file, spec);
				if (WEB_SERVER_ALLOWLIST.has(id)) used.add(id);
			}
		}
		expect([...WEB_SERVER_ALLOWLIST].filter((id) => !used.has(id))).toEqual([]);
	});
});
