import { describe, expect, it } from "vitest";
import { normalizeAgentConfigFields, qqAgentProfileFromConfig } from "./index.mjs";

describe("QQ 专属智能体配置投影", () => {
	it("无配置 / 全空 = null（显式清空会话旧档案）", () => {
		expect(qqAgentProfileFromConfig({})).toBeNull();
		expect(qqAgentProfileFromConfig({ agentPromptPreset: " ", agentPrompt: "  " })).toBeNull();
	});

	it("提示词模板、自定义提示词方式与工具/技能白名单都进入 agentProfile（空白名单保留为 []）", () => {
		const profile = qqAgentProfileFromConfig({
			agentPromptPreset: "客服模板",
			agentPrompt: "你是 QQ 客服",
			agentPromptMode: "replace",
			agentTools: ["read", "read", "bash"],
			agentSkills: [],
		});
		expect(profile).toEqual({
			promptPreset: "客服模板",
			systemPrompt: "你是 QQ 客服",
			promptMode: "replace",
			tools: ["read", "bash"],
			skills: [],
		});
	});

	it("存盘前归一：去掉非数组的旧白名单（回到跟随全局），只留字符串并去重", () => {
		const normalized = normalizeAgentConfigFields({
			agentPromptMode: "weird",
			agentTools: "read",
			agentSkills: [" alpha ", "", "alpha", "beta"],
		});
		expect(normalized.agentPromptMode).toBe("append");
		expect("agentTools" in normalized).toBe(false);
		expect(normalized.agentSkills).toEqual(["alpha", "beta"]);
	});
});
