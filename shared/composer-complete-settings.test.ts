import { describe, expect, it } from "vitest";
import {
	DEFAULT_COMPOSER_COMPLETE_MIN_CHARS,
	DEFAULT_COMPOSER_COMPLETE_PROMPT,
	MAX_COMPOSER_COMPLETE_MIN_CHARS,
	MAX_COMPOSER_COMPLETE_PROMPT_LENGTH,
	isComposerCompleteModel,
	mergeComposerCompleteSettings,
	normalizeComposerCompleteSettings,
} from "./composer-complete-settings.js";

describe("composer-complete-settings", () => {
	it("模型 id 必须是 provider/model 且不超过 512 字符", () => {
		expect(isComposerCompleteModel("opencode-go/subq")).toBe(true);
		expect(isComposerCompleteModel("subq")).toBe(false);
		expect(isComposerCompleteModel("/subq")).toBe(false);
		expect(isComposerCompleteModel("opencode-go/")).toBe(false);
		expect(isComposerCompleteModel("a/b c")).toBe(false);
		expect(isComposerCompleteModel(`a/${"x".repeat(512)}`)).toBe(false);
	});

	it("空值得到文档化默认", () => {
		expect(normalizeComposerCompleteSettings({})).toEqual({
			composerCompleteEnabled: true,
			composerCompleteModel: null,
			composerCompleteMinChars: DEFAULT_COMPOSER_COMPLETE_MIN_CHARS,
			composerCompleteAutoContinue: false,
			composerCompletePrompt: DEFAULT_COMPOSER_COMPLETE_PROMPT,
			composerCompleteReference: "",
			composerCompleteContextScope: "recent",
			composerCompleteWorkspaceContext: true,
		});
	});

	it("非法值被逐个纠正，而不是整体丢弃", () => {
		const out = normalizeComposerCompleteSettings({
			composerCompleteModel: "bad model",
			composerCompleteMinChars: 999,
			composerCompletePrompt: "  ",
			composerCompleteReference: "x".repeat(20_000),
			composerCompleteContextScope: "everything",
			composerCompleteEnabled: "yes",
		});
		expect(out.composerCompleteModel).toBeNull();
		expect(out.composerCompleteMinChars).toBe(MAX_COMPOSER_COMPLETE_MIN_CHARS);
		expect(out.composerCompletePrompt).toBe(DEFAULT_COMPOSER_COMPLETE_PROMPT);
		expect(out.composerCompleteReference).toBe("");
		expect(out.composerCompleteContextScope).toBe("recent");
		expect(out.composerCompleteEnabled).toBe(true);
	});

	it("合法值原样保留（含小数字段取整与边界）", () => {
		const prompt = "p".repeat(MAX_COMPOSER_COMPLETE_PROMPT_LENGTH);
		const out = normalizeComposerCompleteSettings({
			composerCompleteEnabled: false,
			composerCompleteModel: " p/m ",
			composerCompleteMinChars: 2.6,
			composerCompleteAutoContinue: true,
			composerCompletePrompt: prompt,
			composerCompleteReference: "ref",
			composerCompleteContextScope: "last_assistant",
			composerCompleteWorkspaceContext: false,
		});
		expect(out).toMatchObject({
			composerCompleteEnabled: false,
			composerCompleteModel: "p/m",
			composerCompleteMinChars: 3,
			composerCompleteAutoContinue: true,
			composerCompletePrompt: prompt,
			composerCompleteReference: "ref",
			composerCompleteContextScope: "last_assistant",
			composerCompleteWorkspaceContext: false,
		});
	});

	it("merge 只覆盖显式给出的字段（undefined 不算）", () => {
		const current = normalizeComposerCompleteSettings({ composerCompleteEnabled: false, composerCompleteMinChars: 5 });
		const merged = mergeComposerCompleteSettings(current, {
			composerCompleteEnabled: undefined,
			composerCompleteReference: "r",
		});
		expect(merged.composerCompleteEnabled).toBe(false);
		expect(merged.composerCompleteMinChars).toBe(5);
		expect(merged.composerCompleteReference).toBe("r");
	});
});
