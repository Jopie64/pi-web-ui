import { describe, expect, it } from "vitest";
import { THINKING_LEVELS, clampThinkingLevelToSupported, isThinkingLevel } from "./thinking-levels.js";

describe("thinking-levels", () => {
	it("词表是唯一单源，isThinkingLevel 只认词表里的值", () => {
		for (const level of THINKING_LEVELS) expect(isThinkingLevel(level)).toBe(true);
		expect(isThinkingLevel("ultra")).toBe(false);
		expect(isThinkingLevel(1)).toBe(false);
		expect(isThinkingLevel(undefined)).toBe(false);
	});

	it("支持就不动", () => {
		expect(clampThinkingLevelToSupported(["off", "medium", "high"], "medium")).toBe("medium");
	});

	it("不支持时先找最近的更强档位", () => {
		expect(clampThinkingLevelToSupported(["off", "high"], "medium")).toBe("high");
		expect(clampThinkingLevelToSupported(["off", "xhigh"], "minimal")).toBe("xhigh");
	});

	it("更强档位都没有时退回更弱档位", () => {
		expect(clampThinkingLevelToSupported(["off", "low"], "high")).toBe("low");
		expect(clampThinkingLevelToSupported(["off"], "max")).toBe("off");
	});

	it("未知档位或空支持集有确定兜底", () => {
		expect(clampThinkingLevelToSupported(["low", "high"], "ultra")).toBe("low");
		expect(clampThinkingLevelToSupported([], "high")).toBe("off");
	});
});
