/**
 * 工具 schema 方言守卫（issue #1232）。
 *
 * 工具的 `parameters` 由 SDK 原样发给供应商，DeepSeek 等按 JSON Schema 2020-12 校验：
 * draft-07 专属形态（数组形 `items` 配 `additionalItems`）会让**整轮请求 400**，
 * 哪怕这个工具一次都没被调用。TypeBox 1.x 的 `Type.Tuple` 是这种形态的唯一产出点
 * （`build/type/types/tuple.mjs` 硬编码 `additionalItems: false`，且没有方言开关）。
 *
 * 所以模型可见的 schema 只允许方言中立的写法：定长数对写
 * `Type.Array(Type.Number(), { minItems, maxItems })`，不许再出现 `Type.Tuple`。
 * 具体 schema 的权威校验（拿 2020-12 元 schema 直接验）在 `decision-service.test.ts`；
 * 这里管的是“全仓不再出现能产出该形态的写法”，包括以后新加的工具与插件。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "..");
/** 会产出模型可见 schema 的源码根（插件自带工具也在内）。 */
const SOURCE_ROOTS = ["server", "keel-engine", "shared", "extensions", "plugins"];

const FORBIDDEN: ReadonlyArray<{ label: string; pattern: RegExp }> = [
	{ label: "Type.Tuple(", pattern: /\bType\s*\.\s*Tuple\s*\(/ },
	{ label: "additionalItems:", pattern: /\badditionalItems\s*:/ },
];

function collectSources(dir: string): string[] {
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
			if (entry.name === "node_modules" || entry.name === "dist") continue;
			out.push(...collectSources(path));
		} else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
			out.push(path);
		}
	}
	return out;
}

describe("工具 schema 方言", () => {
	it("不出现 draft-07 专属的元组形态（2020-12 供应商会 400 整轮）", () => {
		const hits: string[] = [];
		for (const root of SOURCE_ROOTS) {
			for (const file of collectSources(join(ROOT, root))) {
				const source = readFileSync(file, "utf8");
				for (const { label, pattern } of FORBIDDEN) {
					if (pattern.test(source)) hits.push(`${relative(ROOT, file)}: ${label}`);
				}
			}
		}
		expect(hits).toEqual([]);
	});
});
