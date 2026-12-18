import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { createElement } from "react";
import "../../web/src/styles.css";
import "../../web/src/drawer.css";
import { BottomDock } from "../../web/src/components/BottomDock.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { DEFAULT_TERMINAL_DOCK_PREFS, saveTerminalDockPrefs } from "../../web/src/terminal-dock.js";

function mountDock(side: "bottom" | "left" | "right", onSideChange = vi.fn(), collapsed = false) {
	const workspaceClass =
		side === "left"
			? "terminal-workspace terminal-workspace-left"
			: side === "right"
				? "terminal-workspace terminal-workspace-right"
				: "terminal-workspace";

	return render(
		createElement(
			LanguageProvider,
			null,
			createElement(
				"div",
				{
					className: workspaceClass,
					style: { width: "1000px", height: "700px", display: "flex" },
				},
				createElement(BottomDock, {
					open: true,
					collapsed,
					onToggleCollapse: () => {},
					onHide: () => {},
					tabs: [
						{ id: "a", label: "TabA", element: createElement("div", null, "panel-a") },
						{ id: "b", label: "TabB", element: createElement("div", null, "panel-b") },
					],
					activeId: "a",
					onSelectTab: () => {},
					side,
					onSideChange,
				}),
			),
		),
	);
}

describe("BottomDock 真实浏览器三向停靠与几何排版（迁移自 bottom-dock）", () => {
	afterEach(() => {
		localStorage.clear();
		saveTerminalDockPrefs(DEFAULT_TERMINAL_DOCK_PREFS);
	});

	it("底部停靠呈纵向堆叠，左右停靠呈横向排列", async () => {
		await page.viewport(1280, 900);
		const first = await mountDock("bottom");
		await expect.element(page.getByText("panel-a")).toBeVisible();
		const wsBottom = document.querySelector(".terminal-workspace")!;
		expect(getComputedStyle(wsBottom).flexDirection).toBe("column");
		await first.unmount();

		await mountDock("left");
		await expect.element(page.getByText("panel-a")).toBeVisible();
		const wsLeft = document.querySelector(".terminal-workspace-left")!;
		expect(getComputedStyle(wsLeft).flexDirection).toBe("row");

		const dock = wsLeft.querySelector(".bottom-dock") as HTMLElement;
		expect(dock.classList.contains("dock-left")).toBe(true);
		expect(dock.querySelector(".td-grip")?.getAttribute("aria-orientation")).toBe("vertical");
		expect(dock.getBoundingClientRect().width).toBeGreaterThan(100);
	});

	it("拖动停靠手柄使用真实工作区几何尺寸显示右侧预览并提交", async () => {
		await page.viewport(1280, 900);
		const onSideChange = vi.fn();
		await mountDock("bottom", onSideChange);
		await expect.element(page.getByText("panel-a")).toBeVisible();

		const workspace = document.querySelector<HTMLElement>(".terminal-workspace")!;
		const wsRect = workspace.getBoundingClientRect();
		const handle = document.querySelector<HTMLButtonElement>(".terminal-dock-drag")!;
		handle.setPointerCapture = vi.fn();

		const pointer = (type: string, x: number, y: number) => {
			const ev = new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1 });
			return ev;
		};

		handle.dispatchEvent(pointer("pointerdown", wsRect.left + wsRect.width / 2, wsRect.top + 30));
		handle.dispatchEvent(pointer("pointermove", wsRect.right - 20, wsRect.top + 150));
		await expect
			.poll(() => Boolean(document.querySelector(".terminal-dock-preview.preview-right")), { timeout: 2000 })
			.toBe(true);

		handle.dispatchEvent(pointer("pointerup", wsRect.right - 20, wsRect.top + 150));
		await expect.poll(() => onSideChange.mock.calls.length, { timeout: 2000 }).toBe(1);
		expect(onSideChange).toHaveBeenCalledWith("right");
		await expect.poll(() => document.querySelector(".terminal-dock-preview"), { timeout: 2000 }).toBeNull();
	});
});
