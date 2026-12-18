import { describe, expect, it } from "vitest";
import {
	applyVisibilityDelta,
	contentFingerprint,
	estimateMessageHeight,
	getPlaceholderHeight,
	pickAlways,
	visibilityDecision,
	type HeightEntry,
} from "../../web/src/lazy-window.js";

const VIEW = { top: 0, bottom: 1000 };
/** 判定收到的是**已经加上余量的可见带**（带外才是带外）：与 hook 里的 `rootRect ± MARGIN` 同口径。 */
const MOUNT_BAND = { top: VIEW.top - 1200, bottom: VIEW.bottom + 1200 };
const UNMOUNT_BAND = { top: VIEW.top - 2400, bottom: VIEW.bottom + 2400 };

function decide(
	box: { top: number; bottom: number },
	state: { mounted?: boolean; always?: boolean } = {},
	mountVp = MOUNT_BAND,
	unmountVp = UNMOUNT_BAND,
) {
	return visibilityDecision({
		box,
		mounted: state.mounted ?? false,
		always: state.always ?? false,
		mountViewport: mountVp,
		unmountViewport: unmountVp,
	});
}

describe("visibilityDecision", () => {
	it("已挂载且在带内 → 不变", () => {
		expect(decide({ top: -50, bottom: 500 }, { mounted: true })).toBe(null);
		expect(decide({ top: 900, bottom: 1100 }, { mounted: true })).toBe(null);
	});

	it("未挂载但进了挂载带 → enter", () => {
		expect(decide({ top: 1500, bottom: 1800 })).toBe("enter");
		expect(decide({ top: -900, bottom: -200 })).toBe("enter");
	});

	it("已挂载但出了挂载带、仍在卸载带内 → 保持渲染（迟滞）", () => {
		expect(decide({ top: 2300, bottom: 2600 }, { mounted: true })).toBe(null);
		expect(decide({ top: -2300, bottom: -2000 }, { mounted: true })).toBe(null);
	});

	it("已挂载且出了卸载带 → leave", () => {
		expect(decide({ top: 3500, bottom: 3800 }, { mounted: true })).toBe("leave");
		expect(decide({ top: -3000, bottom: -2600 }, { mounted: true })).toBe("leave");
	});

	it("未挂载且只进了卸载带（还没进挂载带）→ 不挂", () => {
		expect(decide({ top: 2300, bottom: 2600 })).toBe(null);
	});

	it("跨视口边缘（部分可见）不卸载", () => {
		expect(decide({ top: -10, bottom: 400 }, { mounted: true })).toBe(null);
		expect(decide({ top: 990, bottom: 1400 }, { mounted: true })).toBe(null);
	});

	it("always 永不参与显隐", () => {
		expect(decide({ top: -9999, bottom: -9000 }, { always: true, mounted: true })).toBe(null);
		expect(decide({ top: 5000, bottom: 5100 }, { always: true })).toBe(null);
	});

	it("同一几何下 enter 之后不会再被判 leave（可收敛，不自激）", () => {
		const box = { top: 1300, bottom: 1600 };
		expect(decide(box)).toBe("enter");
		expect(decide(box, { mounted: true })).toBe(null);
	});
});

describe("applyVisibilityDelta", () => {
	it("无实际变化时返回原引用", () => {
		const prev = new Set(["a", "b"]);
		expect(applyVisibilityDelta(prev, ["x"], ["a"])).toBe(prev);
		expect(applyVisibilityDelta(prev, [], [])).toBe(prev);
	});

	it("按 show / hide 增量更新集合且不改入参", () => {
		const prev = new Set(["a", "b"]);
		const next = applyVisibilityDelta(prev, ["a"], ["c"]);
		expect(next).toEqual(new Set(["b", "c"]));
		expect(prev).toEqual(new Set(["a", "b"]));
	});
});

describe("pickAlways", () => {
	const msgs = (ids: string[]) => ids.map((id) => ({ id, role: "user" }));

	it("预算内从末尾往前尽量多收", () => {
		const always = pickAlways(msgs(["a", "b", "c", "d"]), new Map(), 200);
		expect(always.has("d")).toBe(true);
		expect(always.has("c")).toBe(true);
		expect(always.has("b")).toBe(true);
		expect(always.has("a")).toBe(false);
	});

	it("单条巨型消息（实测高度超预算）只常驻它自己", () => {
		const heights = new Map([
			["big", 8000],
			["small1", 72],
			["small2", 72],
		]);
		const always = pickAlways(
			[
				{ id: "old1", role: "user" },
				{ id: "small1", role: "user" },
				{ id: "small2", role: "user" },
				{ id: "big", role: "assistant" },
			],
			heights,
			1600,
		);
		expect([...always]).toEqual(["big"]);
	});

	it("无实测高度时用估算值，至少保留最后一条", () => {
		const always = pickAlways(msgs(["x", "y"]), new Map(), 0);
		expect([...always]).toEqual(["y"]);
	});

	it("空消息集返回空集合", () => {
		expect(pickAlways([], new Map(), 1600).size).toBe(0);
	});
});

describe("estimateMessageHeight", () => {
	it("按角色给出量级正确的估算", () => {
		expect(estimateMessageHeight("user")).toBeLessThan(estimateMessageHeight("assistant"));
		expect(estimateMessageHeight("toolResult")).toBeLessThan(estimateMessageHeight("user"));
		expect(estimateMessageHeight("custom", "file")).toBeGreaterThan(estimateMessageHeight("user"));
		expect(estimateMessageHeight("system")).toBeGreaterThan(0);
	});
});

describe("contentFingerprint", () => {
	it("文本/thinking/工具参数/命令输出长度计入指纹", () => {
		expect(contentFingerprint({ content: [{ type: "text", text: "abcd" }] })).toBe(4);
		expect(
			contentFingerprint({
				content: [
					{ type: "thinking", thinking: "ab" },
					{ type: "toolCall", argumentsText: "abc" },
					{ type: "bash", command: "a", output: "cd" },
					{ type: "image" },
				],
			}),
		).toBe(2 + 3 + 1 + 2 + 1);
	});
	it("编辑（长度变化）必然改变指纹", () => {
		const before = contentFingerprint({ content: [{ type: "text", text: "hi" }] });
		const after = contentFingerprint({
			content: [{ type: "text", text: "hi there" }],
		});
		expect(after).not.toBe(before);
	});
	it("空内容指纹为 0", () => {
		expect(contentFingerprint({ content: [] })).toBe(0);
	});
});

describe("getPlaceholderHeight（同时是补偿基准）", () => {
	const cache = new Map<string, HeightEntry>([["m1", { h: 2400, len: 10 }]]);
	it("命中且指纹一致 → 实测高度", () => {
		expect(getPlaceholderHeight("m1", 10, cache, 280)).toBe(2400);
	});
	it("指纹不一致（消息被编辑）→ 回退估算", () => {
		expect(getPlaceholderHeight("m1", 11, cache, 280)).toBe(280);
	});
	it("未实测 → 估算兑底", () => {
		expect(getPlaceholderHeight("m2", 10, cache, 8)).toBe(8);
	});
	it("失效条目（set 后指纹不符）不污染占位高度", () => {
		const c = new Map<string, HeightEntry>();
		c.set("m1", { h: 2400, len: 5 });
		expect(getPlaceholderHeight("m1", 9, c, 280)).toBe(280);
		c.set("m1", { h: 2400, len: 9 });
		expect(getPlaceholderHeight("m1", 9, c, 280)).toBe(2400);
	});

	it("补偿基准与占位高度同口径：挂上后应补的差值 = 实测 − 占位", () => {
		// 首次挂载：没实测过 → 占位是估算，补偿基准也必须是估算（否则视口按已测高度补，抖动被放大）。
		const empty = new Map<string, HeightEntry>();
		const appliedEstimate = getPlaceholderHeight("big", 10, empty, 280);
		expect(appliedEstimate).toBe(280);
		expect(30000 - appliedEstimate).toBe(29720);

		// 二次挂载：缓存命中 → 占位就是实测 → 显隐对布局零影响。
		const measured = new Map<string, HeightEntry>([["big", { h: 30000, len: 10 }]]);
		const appliedMeasured = getPlaceholderHeight("big", 10, measured, 280);
		expect(30000 - appliedMeasured).toBe(0);
	});
});
