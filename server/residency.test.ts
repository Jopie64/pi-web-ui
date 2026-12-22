import { describe, expect, it } from "vitest";
import { sessionKeyOf } from "../shared/session.js";
import { pickIdleEvictions, ResidencyRegistry, type ResidentSnapshot } from "./residency.js";

const A = sessionKeyOf("codex", "conv-a");
const B = sessionKeyOf("codex", "conv-b");
const C = sessionKeyOf("codex", "conv-c");

describe("ResidencyRegistry（驻留 / 租约 / 自动淘汰）", () => {
	it("open 幂等；close 放掉驻留；has / heldBy 跟着变", () => {
		const registry = new ResidencyRegistry({ now: () => 1000 });
		registry.open(A, "seat-1");
		registry.open(A, "seat-1");
		expect(registry.size()).toBe(1);
		expect(registry.has(A)).toBe(true);
		expect(registry.heldBy(A)).toBe("seat-1");
		expect(registry.close(A)).toBe(true);
		expect(registry.has(A)).toBe(false);
		expect(registry.heldBy(A)).toBeUndefined();
		expect(registry.close(A)).toBe(false);
	});

	it("touch 刷新最近活动时间，list 按最近活动从新到旧", () => {
		let now = 100;
		const registry = new ResidencyRegistry({ now: () => now });
		registry.open(A);
		now = 200;
		registry.open(B);
		now = 300;
		registry.touch(A);
		expect(registry.list().map((e) => e.key.id)).toEqual(["conv-a", "conv-b"]);
	});

	it("evictIdle：超过上限且空闲够久的才放掉，返回被放掉的 key", () => {
		let now = 0;
		const registry = new ResidencyRegistry({ now: () => now });
		registry.open(A); // lastActiveAt = 0
		now = 100;
		registry.open(B);
		now = 200;
		registry.open(C);
		now = 10_000;
		const evicted = registry.evictIdle(2, 5_000);
		expect(evicted.map((k) => k.id)).toEqual(["conv-a"]);
		expect(registry.has(A)).toBe(false);
		expect(registry.has(B)).toBe(true);
		expect(registry.has(C)).toBe(true);
	});

	it("evictIdle：空闲不够久（哪怕超上限）一条也不放", () => {
		let now = 0;
		const registry = new ResidencyRegistry({ now: () => now });
		registry.open(A);
		registry.open(B);
		now = 1_000;
		expect(registry.evictIdle(1, 5_000)).toEqual([]);
		expect(registry.size()).toBe(2);
	});

	it("evictIdle：没超上限直接空返回", () => {
		const registry = new ResidencyRegistry({ now: () => 0 });
		registry.open(A);
		expect(registry.evictIdle(5, 0)).toEqual([]);
	});
});

describe("pickIdleEvictions（驻留上限 + 空闲阈值）", () => {
	const snap = (key: typeof A, lastActiveAt: number, guided = false): ResidentSnapshot => ({
		key,
		lastActiveAt,
		protected: guided,
	});

	it("没超上限不淘汰；超过后从最久没活动的开始放掉", () => {
		const residents = [snap(A, 100), snap(B, 200), snap(C, 300)];
		expect(pickIdleEvictions(residents, 5, 1000, 10_000)).toEqual([]);
		const evicted = pickIdleEvictions(residents, 2, 1000, 10_000);
		expect(evicted.map((k) => k.id)).toEqual(["conv-a"]);
	});

	it("受保护的也占上限，但自己不被淘汰", () => {
		const residents = [snap(A, 100), snap(B, 200), snap(C, 300, true)];
		const evicted = pickIdleEvictions(residents, 2, 1000, 10_000);
		expect(evicted.map((k) => k.id)).toEqual(["conv-a"]);
	});

	it("空闲不够久的一条也不放", () => {
		const residents = [snap(A, 9_500), snap(B, 9_600)];
		expect(pickIdleEvictions(residents, 1, 1000, 10_000)).toEqual([]);
	});
});
