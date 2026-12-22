/**
 * CI 工作流守卫：`.github/workflows/*.yml` 里写的命令必须真的能跑。
 *
 * 起因（2026-12）：旧测试套件整体搬进 `tests-archive/` 后，`ci.yml` 的 smoke job 还留着
 * `npx playwright test tests/e2e-pw/...`——文件早已不在，Playwright 报 `No tests found` 直接退出 1，
 * 而 main 只跑 push 分支（另一条 if 条件），所以这个洞在下一个 PR 才炸。
 * 同时 `integration` / `smoke` 两个 job 仍在跑冻结的归档套件，与新测试体系「归档默认不跑」自相矛盾。
 *
 * 两条不变量：
 * 1. CI 不许指向归档（`tests-archive/` 与三个归档 npm 脚本）—— 归档是冻结的旧代码验收，不进任何门禁。
 * 2. CI 里写死的仓库相对路径必须在场，`npm run <script>` 必须真在 package.json 里。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(__dirname);
const WORKFLOW_DIR = join(ROOT, ".github", "workflows");

/** 归档套件入口：CI 一旦再出现其中之一就红。 */
const ARCHIVE_SCRIPT_MARKERS = ["test:integration", "test:browser", "test:e2e"];
/** 归档里的测试套件目录（`tests-archive/hub-upgrade-release-test.mjs` 是活的 Hub 发布包验收，不在禁列）。 */
const ARCHIVE_SUITE_DIRS = /tests-archive\/(?:unit|browser|e2e-pw)\b/;
/** 直接叫 playwright 跑 E2E（`playwright-core install chromium` 是装浏览器，不算）。 */
const PLAYWRIGHT_RUN = /\bplaywright\s+test\b/;

/** 只校验这几个源码根下的写死路径；`release/`、`dist/`、docker 镜像名不是仓库输入。 */
const SOURCE_ROOTS = [
	"tests/",
	"scripts/",
	"server/",
	"shared/",
	"web/",
	"desktop/",
	"mobile/",
	"browser/",
	"bin/",
	"plugins/",
	"themes/",
	"keel-engine/",
	"docs/",
];
/** 只查源码/配置文件形式的引用；目录与构建产物（`.tar`、`/out`、`dist/`）不保证在场。 */
const SOURCE_FILE = /\.(?:ts|tsx|mjs|js|json|md|css|html)$/;

const workflows = readdirSync(WORKFLOW_DIR)
	.filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
	.map((name) => ({ name, text: readFileSync(join(WORKFLOW_DIR, name), "utf8") }));

/** 抽出工作流里所有 `run:` 的命令文本（含 `run: |` 多行块）。 */
function runCommands(text: string): string[] {
	const lines = text.split("\n");
	const out: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const m = /^\s*(?:-\s*)?run:\s*(.*)$/.exec(lines[i]);
		if (!m) continue;
		const head = m[1].trim();
		if (head && head !== "|" && head !== ">") {
			out.push(head);
			continue;
		}
		const indent = /^(\s*)/.exec(lines[i])?.[1].length ?? 0;
		const block: string[] = [];
		for (let j = i + 1; j < lines.length; j++) {
			const line = lines[j];
			if (line.trim() === "") {
				block.push("");
				continue;
			}
			const cur = /^(\s*)/.exec(line)?.[1].length ?? 0;
			if (cur <= indent) break;
			block.push(line.trim());
		}
		out.push(block.join("\n"));
	}
	return out;
}

const packageScripts = new Set(
	Object.keys((JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts?: object }).scripts ?? {}),
);

describe("CI 工作流", () => {
	it("至少有一条工作流在跑单测", () => {
		const all = workflows.flatMap((w) => runCommands(w.text)).join("\n");
		expect(all).toMatch(/vitest run/);
	});

	it("不引用归档套件（三个归档脚本 / tests-archive 的测试目录）", () => {
		const hits: string[] = [];
		for (const wf of workflows) {
			for (const cmd of runCommands(wf.text)) {
				for (const marker of ARCHIVE_SCRIPT_MARKERS) {
					if (cmd.includes(marker)) hits.push(`${wf.name}: ${marker}`);
				}
				if (ARCHIVE_SUITE_DIRS.test(cmd) || PLAYWRIGHT_RUN.test(cmd)) hits.push(`${wf.name}: ${cmd.split("\n")[0]}`);
			}
		}
		expect(hits).toEqual([]);
	});

	it("`npm run <script>` 都能在 package.json 里找到", () => {
		const missing: string[] = [];
		for (const wf of workflows) {
			for (const cmd of runCommands(wf.text)) {
				for (const m of cmd.matchAll(/npm run ([a-z0-9:_-]+)/g)) {
					if (!packageScripts.has(m[1])) missing.push(`${wf.name}: npm run ${m[1]}`);
				}
			}
		}
		expect(missing).toEqual([]);
	});

	it("命令里写死的仓库相对路径必须在场", () => {
		// 只看 `run:` 命令：`path:` 之类是产物路径，本来就可能不在仓库里。
		const missing: string[] = [];
		for (const wf of workflows) {
			for (const cmd of runCommands(wf.text)) {
				for (const token of cmd.split(/\s+/)) {
					const path = token.replace(/^["']|["']$/g, "");
					if (!SOURCE_ROOTS.some((root) => path.startsWith(root))) continue;
					if (!SOURCE_FILE.test(path) || path.includes("dist/")) continue;
					if (!existsSync(join(ROOT, path))) missing.push(`${wf.name}: ${path}`);
				}
			}
		}
		expect(missing).toEqual([]);
	});
});
