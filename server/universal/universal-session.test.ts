/**
 * 行数棘轮（Phase 0，见 docs/project-outline.md §3 Phase 2）。
 *
 * `server/universal/universal-session.ts` 是全仓最大的单文件，正按
 * 「组合根 + 分层模块」拆到 `server/universal/` 下的分层模块。这个守卫只钉
 * 一条不变量：物理行数**只降不升**。
 *
 * 规则：
 * - 每拆出一个模块，就把 BASELINE 下调到实测值（同一个 commit 内一起改）。
 * - 永远不要把 BASELINE 上调；需要更多行说明拆分方向不对，先找组合根的边界。
 * - 这里只钉不变量，不铺全量快照。
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "..", "..");
const MODULE = join(ROOT, "server", "universal", "universal-session.ts");

/** 当前基线（实测值）。只准下调。 */
const BASELINE = 2709;

/** 物理行数：与 `wc -l` 一致，末尾换行不算额外一行。 */
function physicalLines(text: string): number {
	const lines = text.split(/\r?\n/);
	return text.endsWith("\n") ? lines.length - 1 : lines.length;
}

describe("universal-session.ts 行数棘轮", () => {
	it("不超过基线（行数只降不升）", () => {
		const lines = physicalLines(readFileSync(MODULE, "utf8"));
		expect(lines, `当前 ${lines} 行，基线 ${BASELINE} 行：拆分后请把基线继续下调，禁止上调`).toBeLessThanOrEqual(
			BASELINE,
		);
	});
});
