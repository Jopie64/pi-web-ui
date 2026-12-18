import { describe, expect, it } from "vitest";
import {
	WORKSPACE_SWIPE_COMMIT_PX,
	WORKSPACE_SWIPE_FLICK_MS,
	WORKSPACE_SWIPE_FLICK_PX,
	cycleItem,
	workspaceSwipeDelta,
} from "../../web/src/workspace-swipe.js";

describe("workspaceSwipeDelta", () => {
	it("纵向主导的手势一律不切（让原生滚动）", () => {
		expect(workspaceSwipeDelta({ dx: 200, dy: 300, durationMs: 100 })).toBe(0);
		expect(workspaceSwipeDelta({ dx: 0, dy: 0, durationMs: 100 })).toBe(0);
	});

	it("距离不够且不是快速轻扫就不切", () => {
		expect(workspaceSwipeDelta({ dx: WORKSPACE_SWIPE_COMMIT_PX - 1, dy: 0, durationMs: 900 })).toBe(0);
		expect(workspaceSwipeDelta({ dx: -(WORKSPACE_SWIPE_COMMIT_PX - 1), dy: 0, durationMs: 900 })).toBe(0);
	});

	it("超过阈值：向左滑是下一个，向右滑是上一个", () => {
		expect(workspaceSwipeDelta({ dx: -WORKSPACE_SWIPE_COMMIT_PX, dy: 0, durationMs: 900 })).toBe(1);
		expect(workspaceSwipeDelta({ dx: WORKSPACE_SWIPE_COMMIT_PX, dy: 0, durationMs: 900 })).toBe(-1);
	});

	it("快速轻扫用小阈值（但仍有最小距离）", () => {
		expect(workspaceSwipeDelta({ dx: -WORKSPACE_SWIPE_FLICK_PX, dy: 0, durationMs: WORKSPACE_SWIPE_FLICK_MS })).toBe(1);
		expect(
			workspaceSwipeDelta({ dx: -WORKSPACE_SWIPE_FLICK_PX - 1, dy: 0, durationMs: WORKSPACE_SWIPE_FLICK_MS + 1 }),
		).toBe(0);
		expect(workspaceSwipeDelta({ dx: 10, dy: 0, durationMs: 20 })).toBe(0);
	});
});

describe("cycleItem", () => {
	const items = ["a", "b", "c"];

	it("首尾循环", () => {
		expect(cycleItem(items, 2, 1)).toBe("a");
		expect(cycleItem(items, 0, -1)).toBe("c");
		expect(cycleItem(items, 1, 1)).toBe("c");
	});

	it("当前项不在列表里时从第一个开始", () => {
		expect(cycleItem(items, -1, 1)).toBe("a");
	});

	it("空列表返回 null", () => {
		expect(cycleItem([], 0, 1)).toBeNull();
	});
});
