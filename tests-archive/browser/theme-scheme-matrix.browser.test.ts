import { afterEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { createElement } from "react";
import "../../web/src/styles.css";
import { MessageList } from "../../web/src/components/MessageList.js";
import { TemplateProvider } from "../../web/src/components/PromptTemplates.js";
import { resetAppGlobals, setAppGlobals } from "../../web/src/app-globals.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { makeAssistantMessage, makeUiState, makeUserMessage } from "./golden-snapshots.js";
import { assertNoHorizontalOverflow, setViewport, type ViewportPreset } from "./layout-assertions.js";

const LIGHT_TOKEN_OVERRIDES: Record<string, string> = {
	"--bg": "#fafafa",
	"--bg-elev": "#ffffff",
	"--bg-elev2": "#f4f4f5",
	"--text": "#111827",
	"--text-dim": "#4b5563",
	"--accent": "#2563eb",
	"--accent-contrast": "#ffffff",
};

function applyThemeTokens(mode: "default" | "light"): void {
	const rootStyle = document.documentElement.style;
	for (const [k, v] of Object.entries(LIGHT_TOKEN_OVERRIDES)) {
		if (mode === "light") rootStyle.setProperty(k, v);
		else rootStyle.removeProperty(k);
	}
	document.documentElement.setAttribute("data-theme-scheme", mode === "light" ? "light" : "dark");
}

function mountTranscript() {
	setAppGlobals({ ready: true });
	const state = makeUiState({
		messages: [
			makeUserMessage("u1", "主题矩阵校验"),
			makeAssistantMessage("a1", [{ type: "text", text: "浅色与深色令牌均已生效。" }]),
		],
	});
	return render(
		createElement(
			"div",
			{ className: "app-shell", style: { height: "100vh", display: "flex", flexDirection: "column" } },
			createElement(
				LanguageProvider,
				null,
				createElement(TemplateProvider, {
					currentModelId: null,
					children: createElement(MessageList, {
						state,
						liveOutputs: new Map(),
						toolStatuses: new Map(),
						active: true,
					}),
				}),
			),
		),
	);
}

describe("主题令牌 × 视口真实渲染矩阵", () => {
	afterEach(() => {
		applyThemeTokens("default");
		document.documentElement.removeAttribute("data-theme-scheme");
		resetAppGlobals();
	});

	it("default 与 light 令牌在真实浏览器中切换不同的计算背景色与前景色", async () => {
		await setViewport("desktop");
		await mountTranscript();
		await expect.element(page.getByText(/浅色与深色令牌均已生效/)).toBeVisible();

		applyThemeTokens("default");
		const darkBg = getComputedStyle(document.body).backgroundColor;
		const darkFg = getComputedStyle(document.body).color;

		applyThemeTokens("light");
		const lightBg = getComputedStyle(document.body).backgroundColor;
		const lightFg = getComputedStyle(document.body).color;

		expect(darkBg).not.toBe(lightBg);
		expect(darkFg).not.toBe(lightFg);
	});

	for (const mode of ["default", "light"] as const) {
		for (const preset of ["desktop", "mobile"] as ViewportPreset[]) {
			it(`${mode} 令牌在 ${preset} 视口下无横向溢出`, async () => {
				applyThemeTokens(mode);
				const { width } = await setViewport(preset);
				await mountTranscript();
				await expect.element(page.getByText(/浅色与深色令牌均已生效/)).toBeVisible();
				assertNoHorizontalOverflow(width);
			});
		}
	}
});
