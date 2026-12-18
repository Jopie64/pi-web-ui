/**
 * 依赖层级守卫：`server/modules/*` 是 server 层的模块，不允许反向依赖组合根，
 * 也不允许越过 server 依赖 web / desktop / mobile / browser 这些上层或外壳。
 *
 * 规则来源：docs/design-philosophy.md（shared ← server ← web）与 Phase 2 的模块边界。
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const modulesRoot = dirname(fileURLToPath(import.meta.url));
const serverRoot = resolve(modulesRoot, "..");

const FORBIDDEN: Array<{ label: string; root: string }> = [
	{ label: "组合根 server/index.ts", root: resolve(serverRoot, "index.ts") },
	{ label: "web", root: resolve(serverRoot, "..", "web") },
	{ label: "desktop", root: resolve(serverRoot, "..", "desktop") },
	{ label: "mobile", root: resolve(serverRoot, "..", "mobile") },
	{ label: "browser", root: resolve(serverRoot, "..", "browser") },
];

function walk(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walk(full));
		else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(full);
	}
	return out;
}

function relativeImports(file: string): string[] {
	const text = readFileSync(file, "utf8");
	const specs: string[] = [];
	for (const match of text.matchAll(/from\s+"(\.{1,2}\/[^"]+)"/g)) specs.push(match[1]);
	for (const match of text.matchAll(/import\s+"(\.{1,2}\/[^"]+)"/g)) specs.push(match[1]);
	return specs;
}

describe("server/modules 的依赖边界", () => {
	const files = walk(modulesRoot);

	for (const forbidden of FORBIDDEN) {
		it(`不依赖 ${forbidden.label}`, () => {
			const offenders: string[] = [];
			for (const file of files) {
				for (const spec of relativeImports(file)) {
					const target = resolve(dirname(file), spec.replace(/\.js$/, ".ts"));
					if (
						target === forbidden.root ||
						target.startsWith(`${forbidden.root}${process.platform === "win32" ? "\\" : "/"}`)
					) {
						offenders.push(`${file}: ${spec}`);
					}
				}
			}
			expect(offenders).toEqual([]);
		});
	}
});
