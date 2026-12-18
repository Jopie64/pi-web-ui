// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { PlanBoard } from "../../web/src/components/PlanBoard.js";
import { setAppSend } from "../../web/src/app-globals.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import type { PlanState } from "../../web/src/types.js";

let root: Root | null = null;

function mount(plan: PlanState) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	setAppSend(() => true);
	act(() => {
		root!.render(createElement(LanguageProvider, null, createElement(PlanBoard, { plan })));
	});
	return container;
}

const LONG = "数据类型图标字段：context-menu-state/ContextMenu、present-items、ui-slots、PromptTemplates 全部替换";

const plan = {
	steps: [
		{ id: "1", content: "host-icon.tsx 重写为 Lucide 单一词表", status: "done" },
		{ id: "2", content: LONG, status: "in_progress" },
	],
	activeStepId: "2",
} as unknown as PlanState;

afterEach(() => {
	setAppSend(null);
	if (root) {
		act(() => root!.unmount());
		root = null;
	}
	document.body.innerHTML = "";
});

describe("PlanBoard 步骤条目单行收着", () => {
	it("步骤行体带 title 全文（超长不换行时悬浮可读全文）", () => {
		const container = mount(plan);
		const bodies = Array.from(container.querySelectorAll(".plan-board-row-body"));
		expect(bodies).toHaveLength(2);
		expect(bodies[1].getAttribute("title")).toBe(LONG);
		expect(bodies[1].querySelector(".plan-board-row-text")?.textContent).toBe(LONG);
	});

	it("未超长时 title 仍是原文（不裁剪内容，只裁显示）", () => {
		const container = mount(plan);
		const first = container.querySelector(".plan-board-row-body");
		expect(first?.getAttribute("title")).toBe("host-icon.tsx 重写为 Lucide 单一词表");
	});
});
