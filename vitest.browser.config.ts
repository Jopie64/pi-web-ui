import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { playwright } from "@vitest/browser-playwright";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { CHROME_PATH } from "./tests-archive/lib/chrome.mjs";

const root = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
	plugins: [react()],
	resolve: {
		alias: {
			"@pi-web-ui/plugin-sdk/client": join(root, "plugin-sdk", "client.mjs"),
		},
	},
	define: {
		__BUILD_ID__: JSON.stringify("vitest-browser"),
	},
	test: {
		include: ["tests-archive/browser/**/*.browser.test.ts"],
		setupFiles: ["tests-archive/browser/setup-locale.ts"],
		testTimeout: 30_000,
		hookTimeout: 30_000,
		browser: {
			enabled: true,
			provider: playwright({
				launchOptions: CHROME_PATH ? { executablePath: CHROME_PATH } : undefined,
				contextOptions: { locale: "zh-CN" },
			}),
			headless: true,
			instances: [{ browser: "chromium" }],
		},
	},
});
