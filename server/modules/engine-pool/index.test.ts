import { describe, expect, it, vi } from "vitest";
import type { EngineService } from "../../core/runtime/engine-service.js";
import { createAcpEnginePool } from "./index.js";

function makePool(overrides: Partial<Parameters<typeof createAcpEnginePool>[0]> = {}) {
	return createAcpEnginePool({
		cwd: () => "C:/work",
		dataDir: () => "C:/data",
		agentDir: () => "C:/agent",
		stateStore: () => undefined,
		backgroundTasks: () => undefined,
		internalMcpUrl: undefined,
		socketCount: () => 0,
		quiesced: () => false,
		wireHooks: () => {},
		...overrides,
	});
}

function fakeService() {
	return {
		noteSocketOpen: vi.fn(),
		quiesce: vi.fn(),
	} as unknown as EngineService;
}

describe("engine-pool", () => {
	it("同一引擎只创建一次，重复 ensure 返回同一实例", () => {
		const pool = makePool();
		const create = vi.fn(() => fakeService());

		const a = pool.ensure("dsh", create);
		const b = pool.ensure("dsh", create);

		expect(create).toHaveBeenCalledTimes(1);
		expect(a).toBe(b);
		expect(pool.entries()).toHaveLength(1);
	});

	it("新实例按当前 socket 数补记 noteSocketOpen，并继承静默状态", () => {
		const wireHooks = vi.fn();
		const pool = makePool({ socketCount: () => 3, quiesced: () => true, wireHooks });
		const service = fakeService();

		pool.ensure("codex", () => service);

		expect((service.noteSocketOpen as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(3);
		expect(service.quiesce).toHaveBeenCalledTimes(1);
		expect(wireHooks).toHaveBeenCalledWith(service);
	});

	it("没有 socket 且未静默时不补记", () => {
		const pool = makePool();
		const service = fakeService();

		pool.ensure("agy", () => service);

		expect(service.noteSocketOpen).not.toHaveBeenCalled();
		expect(service.quiesce).not.toHaveBeenCalled();
	});

	it("get / entries 只反映已创建的引擎", () => {
		const pool = makePool();
		expect(pool.get("claude")).toBeUndefined();

		const claude = pool.ensure("claude", () => fakeService());

		expect(pool.get("claude")).toBe(claude);
		expect(pool.entries()).toEqual([["claude", claude]]);
	});
});
