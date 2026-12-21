import "./scripts/hide-windows.mjs";
import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(fileURLToPath(import.meta.url));

// vitest 5 的 json reporter 默认把报告写进 `.vitest/json/output.json`；宿主验收
// 用 `vitest run --reporter=json` 并从 stdout 读 JSON。只在显式请求 json reporter
// 时改为输出到 stdout，日常 `npm test` 仍是默认 reporter。
const jsonReporterRequested = /(?:^|\s)--reporter(?:=|\s+)json(?:\s|$)/.test(process.argv.join(" "));
const reporters: [string, Record<string, unknown>][] | undefined = jsonReporterRequested
	? [["json", { stdout: true }]]
	: undefined;

// 新测试体系（重构期重建）：测试跟着被测模块走（`<module>.test.ts` 就近放）。
// 旧的全量套件冻结在 tests-archive/，默认不跑、不参与 typecheck（见 docs/project-outline.md §5）。
export default defineConfig({
	resolve: {
		alias: {
			"@pi-web-ui/plugin-sdk/client": join(root, "plugin-sdk", "client.mjs"),
			// mobile 的 `@pi-mobile/*` 是 file: 依赖；统一指到工作区源码，mock 路径才唯一。
			"@pi-mobile/native-push": join(root, "mobile", "native", "push", "src", "index.ts"),
		},
	},
	test: {
		...(reporters ? { reporters } : {}),
		include: ["**/*.test.ts"],
		exclude: ["**/node_modules/**", "**/dist/**", "tests-archive/**", ".scratch/**"],
		environment: "node",
		// 子进程池：用例卡死时 worker 能被回收，不连坐整轮（vitest 5 移除 poolOptions，只能写 pool）。
		pool: "forks",
		setupFiles: ["vitest.setup.ts"],
		silent: true,
		onConsoleLog: () => false,
		// 防挂死软上限；硬底靠 CI job timeout 与 scripts/safe-exec.mjs。
		testTimeout: 60_000,
		hookTimeout: 60_000,
		teardownTimeout: 30_000,
	},
});
