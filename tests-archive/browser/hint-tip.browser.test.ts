import { describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { createElement } from "react";
import "../../web/src/styles.css";
import { HintTip, TipButton } from "../../web/src/components/HintTip.js";

describe("HintTip 与 TipButton 真实浏览器交互与跟随（迁移自 hint-tip）", () => {
	it("悬停弹出真实气泡，resize 后不收起，移出后收起", async () => {
		await page.viewport(800, 600);
		await render(
			createElement("div", { style: { padding: "40px" } }, createElement(HintTip, { text: "很长很长的说明文本" })),
		);

		const anchor = document.querySelector(".set-tip") as HTMLElement;
		expect(anchor).toBeTruthy();
		anchor.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));

		const bubble = page.getByText("很长很长的说明文本");
		await expect.element(bubble).toBeVisible();
		const rect = (await bubble.element()).getBoundingClientRect();
		expect(rect.width).toBeGreaterThan(0);
		expect(rect.height).toBeGreaterThan(0);

		window.dispatchEvent(new Event("resize"));
		await expect.element(bubble).toBeVisible();

		anchor.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
		await expect.element(bubble).not.toBeInTheDocument();
	});

	it("TipButton 悬停立即弹出名称气泡，离开即收起", async () => {
		await page.viewport(800, 600);
		await render(
			createElement(
				"div",
				{ style: { padding: "40px" } },
				createElement(TipButton, { tip: "此电脑", className: "crumb" }, "icon"),
			),
		);

		const btn = page.getByRole("button", { name: "此电脑" });
		await expect.element(btn).toBeVisible();
		expect((await btn.element()).getAttribute("title")).toBeNull();

		await userEvent.hover(btn);
		await expect.element(page.getByText("此电脑")).toBeVisible();

		(await btn.element()).dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
		await expect.element(page.getByText("此电脑")).not.toBeInTheDocument();
	});
});
