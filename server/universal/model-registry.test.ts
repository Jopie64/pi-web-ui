import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelRegistry } from "./model-registry.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "keel-models-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

describe("ModelRegistry", () => {
	it("内置模型按 provider/id 与裸 id 双键索引", () => {
		const registry = new ModelRegistry();
		registry.seedBuiltin("acp", [{ id: "m1", name: "M1" }]);
		expect(registry.modelsMap.get("acp/m1")).toBe(registry.modelsMap.get("m1"));
		expect(registry.resolveInfo("m1", "acp")).toMatchObject({ id: "m1", provider: "acp" });
	});

	it("未列出的模型按 provider/id 拆名，裸 id 用驱动名兜底", () => {
		const registry = new ModelRegistry();
		expect(registry.resolveInfo("openai/gpt-x", "acp")).toMatchObject({
			id: "gpt-x",
			name: "gpt-x",
			provider: "openai",
		});
		expect(registry.resolveInfo("bare", "acp")).toMatchObject({ id: "bare", provider: "acp" });
	});

	it("上下文窗口：本地 override 优先，其次运行时自报，未知为 0", () => {
		const dir = tempDir();
		writeFileSync(
			join(dir, "models.json"),
			JSON.stringify({ providers: { x: { models: [{ id: "m1", contextWindow: 1000 }] } } }),
		);
		const registry = new ModelRegistry();
		expect(registry.resolveContextMeta("m1", dir)).toEqual({ contextWindow: 1000, source: "override" });

		registry.noteRuntimeContextWindow("m2", 500);
		expect(registry.resolveContextMeta("m2", dir)).toEqual({ contextWindow: 500, source: "discovered" });
		expect(registry.resolveContextWindow("m2", dir)).toBe(500);

		expect(registry.resolveContextMeta("m3", dir)).toEqual({ contextWindow: 0, source: "unknown" });
	});
});
