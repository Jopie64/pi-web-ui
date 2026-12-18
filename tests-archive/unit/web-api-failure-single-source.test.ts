/**
 * 前端 HTTP 失败回执单源守卫（单源：`web/src/api-client.ts` 的 `readApiFailure` / `requestJson` / `apiFetch`）。
 *
 * 判据：
 *   1. 失败回执只由 `readApiFailure` 解读；`Request failed (...)` / `data.error || ...` 这类手写兜底不许再出现。
 *   2. 已收口到 `api-client` 的调用点必须走同一支出口，自己不再持有 `fetch`（要读 text/blob 就用 `apiFetch`）。
 *   3. 存量手写兜底冻结在 `LEGACY_HANDWRITTEN`（现已清零）：只许删，加一条即失败。
 *   4. 指纹命中的非 HTTP `error` 字段（WS 消息 / 渲染分支）记在 `NON_HTTP_ERROR_READS`：
 *      它们本来就不发 HTTP，所以不是「手写失败回执」，但也不许在名单里偷藏 `fetch`。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const API_CLIENT = "web/src/api-client.ts";

/** 已收口到 `api-client` 的调用点：必须 import 它，且不许再自持 `fetch`。 */
const CONVERTED = [
	"web/src/components/BotEditorForm.tsx",
	"web/src/components/DeviceCenter.tsx",
	"web/src/components/GroupBotPresets.tsx",
	"web/src/components/GroupCanvasBinding.tsx",
	"web/src/components/GroupNativeInteractions.tsx",
	"web/src/components/GroupRouterSettings.tsx",
	"web/src/components/GroupWorkItems.tsx",
	"web/src/components/LocalBots.tsx",
	"web/src/components/LocaleModal.tsx",
	"web/src/components/QuickAskSettings.tsx",
	"web/src/quick-ask-context.ts",
	"web/src/quick-ask.ts",
];

/** 只把失败回执交出去、URL 仍由自己拼：`apiFetch` 会给 init 补 `credentials`，会改原单测的调用签名。 */
const SHARED_FAILURE_READ = ["web/src/components/NativeCliCreateModal.tsx"];

/** 手写失败兜底的指纹：服务端原因由调用点自己拼。 */
const HANDWRITTEN: Array<[string, RegExp]> = [
	["`Request failed` 兜底串", /Request failed/],
	["`data.error || ...` 兜底", /data\.error\s*(?:\|\||\?\?)/],
	["`result.error || ...` 兜底", /result\.error\s*\|\|/],
];

/** 本轮不许改的存量同形代码（只许变短：修掉哪条就删哪条）。本轮已清零。 */
const LEGACY_HANDWRITTEN = new Set<string>([]);

/**
 * 指纹误报：`error` 字段来自 WS 消息（`scm_data` 回执 / 终端控制回执）或渲染分支，不是 HTTP 回执，
 * 所以不走 `readApiFailure`——两个文件都不发 HTTP（下面的用例会断言这一点）。
 */
const NON_HTTP_ERROR_READS = new Set([
	"web/src/components/NativeCliPanel.tsx",
	"web/src/features/scm/use-scm-controller.ts",
]);

function walk(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
		if (["node_modules", ".git", "dist"].includes(entry.name)) continue;
		const path = `${dir}/${entry.name}`;
		if (entry.isDirectory()) walk(path, out);
		else if (/\.(ts|tsx)$/.test(entry.name)) out.push(path);
	}
	return out;
}

const sources = walk("web/src");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

describe("前端 HTTP 失败回执单源", () => {
	it("api-client.ts 是唯一解读失败回执的出口", () => {
		const client = read(API_CLIENT);
		expect(client).toContain("export async function readApiFailure");
		// `requestJson` 与自持 `fetch` 的调用点必须落到同一个出口。
		expect(client).toContain("await readApiFailure(response)");
		// 状态码兜底文案也只有这一处（`HTTP <status>`）。
		expect(client).toContain("`HTTP ${response.status}`");
	});

	it("不再手写失败兜底（存量名单只许变短）", () => {
		const offenders = new Set<string>();
		for (const path of sources) {
			if (path === API_CLIENT) continue;
			const text = read(path);
			if (HANDWRITTEN.some(([, pattern]) => pattern.test(text))) offenders.add(path);
		}
		expect([...offenders].sort()).toEqual([...LEGACY_HANDWRITTEN, ...NON_HTTP_ERROR_READS].sort());
	});

	it("非 HTTP 命中不算手写回执：两份名单不重叠、且这些文件根本不发请求", () => {
		for (const path of NON_HTTP_ERROR_READS) {
			expect(LEGACY_HANDWRITTEN.has(path), `${path} 不该同时留在存量名单里`).toBe(false);
			expect(read(path), `${path} 一旦发 HTTP，就该改走 readApiFailure`).not.toMatch(/\bfetch\s*\(/);
		}
	});

	it("已收口的调用点走同一支 API", () => {
		for (const path of CONVERTED) {
			const text = read(path);
			expect(text, path).toMatch(/from "\.{1,2}\/api-client"/);
			expect(text, `${path} 仍在直接 fetch`).not.toMatch(/\bfetch\s*\(/);
			expect(LEGACY_HANDWRITTEN.has(path), `${path} 不该还在存量名单里`).toBe(false);
		}
	});

	it("只交失败回执、仍自持 fetch 的调用点也必须经过 readApiFailure", () => {
		for (const path of SHARED_FAILURE_READ) {
			const text = read(path);
			expect(text, path).toMatch(/import \{[^}]*readApiFailure[^}]*\} from "\.{1,2}\/api-client"/);
			expect(text, `${path} 没把失败回执交给单源`).toContain("await readApiFailure(response)");
			expect(
				HANDWRITTEN.some(([, pattern]) => pattern.test(text)),
				`${path} 仍在手写兜底文案`,
			).toBe(false);
		}
	});
});
