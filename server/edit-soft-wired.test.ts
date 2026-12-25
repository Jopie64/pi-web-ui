import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makeEditToolDefinition } from "./edit-tool.js";
import { EDIT_PARAMETERS } from "./tool-prompts.js";

function source(file: string): string {
	return readFileSync(new URL(file, import.meta.url), "utf8");
}

describe("edit soft parameter wiring", () => {
	it("exposes soft in the edit schema", () => {
		expect((EDIT_PARAMETERS.properties as Record<string, unknown>).soft).toBeDefined();
		const tool = makeEditToolDefinition(process.cwd());
		expect((tool.parameters as unknown as { properties: Record<string, unknown> }).properties.soft).toBeDefined();
	});

	it("edits indentation-mismatched text when soft=true and keeps exact match by default", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "edit-soft-"));
		const file = path.join(dir, "sample.txt");
		writeFileSync(file, "root\n    alpha\n        beta\nomega\n", "utf8");
		const tool = makeEditToolDefinition(dir);
		const exec = tool.execute.bind(tool) as (
			id: string,
			params: unknown,
			signal?: AbortSignal,
			onUpdate?: unknown,
			ctx?: { cwd: string },
		) => Promise<unknown>;

		await exec(
			"1",
			{ path: file, soft: true, edits: [{ oldText: "  alpha\nbeta", newText: "a\nb" }] },
			undefined,
			undefined,
			{ cwd: dir },
		);
		expect(readFileSync(file, "utf8")).toBe("root\na\nb\nomega\n");

		await expect(
			exec("2", { path: file, edits: [{ oldText: "  omega", newText: "z" }] }, undefined, undefined, { cwd: dir }),
		).rejects.toThrow();
	});

	it("is registered via hostTools and mounted after guarded builtins so custom edit wins", () => {
		const engineSessions = source("../server/core/runtime/app/engine-sessions.ts");
		const guardedIdx = engineSessions.indexOf("...createGuardedBuiltinTools({");
		const editOverrideIdx = engineSessions.indexOf("deps.hostTools.editTool(");
		expect(guardedIdx).toBeGreaterThan(-1);
		expect(editOverrideIdx).toBeGreaterThan(guardedIdx);

		const piModule = source("../server/modules/pi-engine/index.ts");
		expect(piModule).toContain("editTool: ({ cwd, lang }) => makeEditToolDefinition(cwd");
	});
});
