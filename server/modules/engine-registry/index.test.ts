import { describe, expect, it, vi } from "vitest";
import { createEngineRegistry } from "./index.js";

function setup() {
	const acpPool = {
		ensure: vi.fn((id: string) => ({ id, kind: "core" })),
		ensureUniversal: vi.fn((id: string) => ({ id, kind: "universal" })),
	};
	const { ensureEngine } = createEngineRegistry({ acpPool } as never);
	return { ensureEngine, acpPool };
}

describe("engine-registry", () => {
	it("ACP 引擎走 ensureUniversal，并按 id 分派", () => {
		const { ensureEngine, acpPool } = setup();
		for (const id of ["pi-acp", "dsh", "opencode", "agy", "codex", "claude"] as const) {
			expect(ensureEngine(id)).toEqual({ id, kind: "universal" });
			expect(acpPool.ensureUniversal).toHaveBeenCalledWith(id, expect.any(Function));
		}
		expect(acpPool.ensure).not.toHaveBeenCalled();
	});

	it("核心引擎走 ensure（durable / keel）", () => {
		const { ensureEngine, acpPool } = setup();
		expect(ensureEngine("durable")).toEqual({ id: "durable", kind: "core" });
		expect(ensureEngine("keel")).toEqual({ id: "keel", kind: "core" });
		expect(acpPool.ensure).toHaveBeenCalledTimes(2);
		expect(acpPool.ensureUniversal).not.toHaveBeenCalled();
	});
});
