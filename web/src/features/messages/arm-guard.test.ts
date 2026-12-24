import { describe, expect, it } from "vitest";
import { ARM_MIN_MS, ARM_WINDOW_MS, armDecision } from "./arm-guard";

describe("armDecision", () => {
	it("首次点按只上膛", () => {
		expect(armDecision(null, 1000)).toBe("arm");
	});

	it("窗口内且过了最小间隔才放行", () => {
		expect(armDecision(1000, 1000 + ARM_MIN_MS)).toBe("fire");
		expect(armDecision(1000, 1000 + ARM_WINDOW_MS)).toBe("fire");
	});

	it("连点 / 幽灵点击被吞掉，且不吃掉已上膛状态", () => {
		expect(armDecision(1000, 1000)).toBe("ignore");
		expect(armDecision(1000, 1000 + ARM_MIN_MS - 1)).toBe("ignore");
	});

	it("过期后重新上膛，不直接放行", () => {
		expect(armDecision(1000, 1000 + ARM_WINDOW_MS + 1)).toBe("arm");
		expect(armDecision(1000, 1000 + ARM_WINDOW_MS + ARM_MIN_MS)).toBe("arm");
	});
});
