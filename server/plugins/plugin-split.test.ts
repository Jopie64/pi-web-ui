/**
 * 插件宿主的拆分棘轮与分层守卫：`server/plugins.ts` 只做装配与再导出，
 * 实现全部下沉到 `server/plugins/*`；依赖单向、无环，入口可达全部子模块。
 *
 * 行数上限只降不升：确实需要扩容时，先说明理由，再同步调低这里的数字。
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const pluginsRoot = dirname(fileURLToPath(import.meta.url));
const entry = resolve(pluginsRoot, "..", "plugins.ts");

// 2026-12-22（0.136.0）：会话投递（`ConversationDeliveryRouter`）+ 会话级智能体配置把
// `PluginNewChatRequest/Result` 等公开类型与宿主契约字段补进插件宿主（+53 行，入口再导出被 prettier 折成 16 行）。
// 这是真实功能扩容，不是重新堆代码；下次再要动这两个数，先拆再谈。
// 2026-12-23（0.137.1）：系统决策模型（`host.decision`）补入插件宿主契约（+21 行），同步调整总行上限。
const ENTRY_MAX = 16;
const MODULE_MAX = 336;
const TOTAL_MAX = 3101;
const MIN_MODULES = 19;

const modules = readdirSync(pluginsRoot)
	.filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
	.sort()
	.map((name) => join(pluginsRoot, name));

function lineCount(file: string): number {
	return (readFileSync(file, "utf8").match(/\n/g) ?? []).length;
}

function relativeImports(file: string): string[] {
	const text = readFileSync(file, "utf8");
	return [
		...[...text.matchAll(/from\s+"(\.{1,2}\/[^"]+)"/g)].map((m) => m[1]),
		...[...text.matchAll(/import\s+"(\.{1,2}\/[^"]+)"/g)].map((m) => m[1]),
	];
}

/** 只保留插件树内部的边（入口 + 子模块），外部依赖不参与分层判定。 */
function edges(file: string): string[] {
	const nodes = new Set([entry, ...modules]);
	return relativeImports(file)
		.map((spec) => resolve(dirname(file), spec.replace(/\.js$/, ".ts")))
		.filter((target) => nodes.has(target));
}

const graph = new Map([entry, ...modules].map((file) => [file, edges(file)]));

describe("server/plugins 的拆分棘轮与分层", () => {
	it("入口只保留装配与再导出", () => {
		expect(lineCount(entry)).toBeLessThanOrEqual(ENTRY_MAX);
	});

	it(`至少 ${MIN_MODULES} 个子模块，且每个不超过 ${MODULE_MAX} 行`, () => {
		expect(modules.length).toBeGreaterThanOrEqual(MIN_MODULES);
		expect(modules.filter((file) => lineCount(file) > MODULE_MAX)).toEqual([]);
	});

	it(`模块树总计不超过 ${TOTAL_MAX} 行`, () => {
		const total = [entry, ...modules].reduce((sum, file) => sum + lineCount(file), 0);
		expect(total).toBeLessThanOrEqual(TOTAL_MAX);
	});

	it("子模块不反向 import 入口", () => {
		expect(modules.filter((file) => graph.get(file)?.includes(entry))).toEqual([]);
	});

	it("模块依赖图无环", () => {
		const visiting = new Set<string>();
		const done = new Set<string>();
		const cycles: string[] = [];
		const visit = (file: string): void => {
			if (done.has(file)) return;
			if (visiting.has(file)) {
				cycles.push(file);
				return;
			}
			visiting.add(file);
			for (const next of graph.get(file) ?? []) visit(next);
			visiting.delete(file);
			done.add(file);
		};
		for (const file of graph.keys()) visit(file);
		expect(cycles).toEqual([]);
	});

	it("入口可达全部子模块", () => {
		const seen = new Set<string>([entry]);
		const queue = [entry];
		while (queue.length > 0) {
			for (const next of graph.get(queue.shift() as string) ?? []) {
				if (seen.has(next)) continue;
				seen.add(next);
				queue.push(next);
			}
		}
		expect(modules.filter((file) => !seen.has(file))).toEqual([]);
	});
});
