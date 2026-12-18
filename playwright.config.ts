import { defineConfig } from "@playwright/test";
import { CHROME_PATH } from "./tests-archive/lib/chrome.mjs";

export default defineConfig({
	testDir: "./tests-archive/e2e-pw",
	outputDir: ".scratch/test-results",
	timeout: 60_000,
	expect: { timeout: 10_000 },
	fullyParallel: false,
	workers: process.env.CI ? 2 : 3,
	retries: process.env.CI ? 1 : 0,
	reporter: [["list"], ["html", { open: "never", outputFolder: ".scratch/playwright-report" }]],
	use: {
		headless: true,
		launchOptions: CHROME_PATH ? { executablePath: CHROME_PATH } : undefined,
		trace: "on-first-retry",
		screenshot: "only-on-failure",
		locale: "zh-CN",
		viewport: { width: 1280, height: 900 },
	},
});
