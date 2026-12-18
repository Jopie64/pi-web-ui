/**
 * #1189 的**登记表守卫**：卡片类工具必须只能顶层调用。
 *
 * 这条不变量以前只存在于注释和前端渲染分支里：`present_files` 被模型放进 `codemode` 脚本调用时，
 * 沙箱执行成功、回执还写着「已展示」，而用户屏幕上什么都没有。所以这里钉三件事：
 *
 * 1. **两个引擎都兑现**：`TOOL_SURFACES` 里每个 `transcript-card` 在 pi 侧写 `exposure: "model-only"`、
 *    在 keel 侧得到 `defaultExposure: "model-only"`（折成 `direct` 等于把约束丢掉）；
 * 2. **引擎侧真的排除**：keel 的 codemode 插件不许把 `model-only` 工具交给脚本；
 * 3. **前端只用登记表**：卡片分派不许再出现裸字符串比较（`name === "present_files"` 一类）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TOOL_SURFACES, TRANSCRIPT_CARD_TOOL_NAMES, isTranscriptCardTool } from "../../shared/tool-surface.js";
import { makePresentFilesTool } from "../../server/present-files-tool.js";
import { makeAskUserQuestionTool } from "../../server/core/runtime/ask-user-question-tool.js";
import { makeAgentBotTool } from "../../server/device-center/bot-creation-tool.js";
import { externalToolEntry, internalToolEntry } from "../../server/keel-engine/keel-host-tools.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

describe("卡片类工具只能顶层调用（#1189）", () => {
	it("登记表本身就是判据：三个卡片工具都在，其它工具不在", () => {
		expect([...TRANSCRIPT_CARD_TOOL_NAMES].sort()).toEqual(["agent_bot", "ask_user_question", "present_files"]);
		expect(isTranscriptCardTool("present_files")).toBe(true);
		// `plan_update` 的效果走 `plan_updated` 帧，嵌套调用照样更新界面：它**不是**卡片类。
		expect(isTranscriptCardTool("plan_update")).toBe(false);
		expect(isTranscriptCardTool("bash")).toBe(false);
	});

	it("pi 通道：三个卡片工具的 exposure 都是 model-only", () => {
		const present = makePresentFilesTool("/tmp");
		const ask = makeAskUserQuestionTool({ askUser: async () => null });
		const bot = makeAgentBotTool();
		for (const tool of [present, ask, bot]) {
			expect(tool.exposure, `tool ${tool.name}`).toBe("model-only");
		}
	});

	it("keel 通道：宿主内置工具按登记表给 model-only，外部工具原样透传不折叠", () => {
		expect(
			internalToolEntry({
				name: "present_files",
				description: "show",
				inputSchema: { type: "object", properties: {} },
				execute: async () => ({ output: "ok" }),
			}).exposure,
		).toBe("model-only");

		// `model-only` 曾经在这里被折成 `direct`（= 放宽），这一条钉住「五个取值一一对应」。
		const entry = externalToolEntry({
			name: "ask_user_question",
			description: "ask",
			exposure: "model-only",
			execute: () => ({ content: [{ type: "text", text: "ok" }] }),
		});
		expect(entry.exposure).toBe("model-only");
	});

	it("keel 的 codemode 插件不把 model-only 交给脚本", () => {
		const src = read("keel-engine/src/plugins/codemode.ts");
		const start = src.indexOf("const codemodeTools: CodemodeTool[]");
		expect(start).toBeGreaterThan(0);
		const filter = src.slice(start, src.indexOf(".map(", start));
		expect(filter).toContain('"model-only"');
	});

	it("前端卡片分派只认登记表导出的常量（禁裸字符串）", () => {
		const files = [
			"web/src/features/messages/blocks/ContentBlock.tsx",
			"web/src/components/ToolCallBlock.tsx",
			"web/src/features/inspector/GenericInspectorDialog.tsx",
			"web/src/quiet-fold.ts",
		];
		for (const file of files) {
			const src = read(file);
			expect(src, `${file} 应使用登记表`).toContain("transcript-cards");
			for (const name of TRANSCRIPT_CARD_TOOL_NAMES) {
				// 只禁「比较式」裸字符串；图标表 / i18n key 里的字面量不算比较。
				expect(src, `${file} 里的 ${name} 比较应改用常量`).not.toContain(`name === "${name}"`);
			}
		}
	});
});
