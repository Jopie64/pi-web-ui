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

	it("传入群聊或私聊场景元信息时，系统提示词额外追加对应渠道与对象说明", () => {
		const groupProfile = qqAgentProfileFromConfig(
			{},
			{
				scope: { key: "group:g1", title: "研发群" },
				replyTarget: { eventType: "GROUP_AT_MESSAGE_CREATE", groupOpenid: "g1", msgId: "m1" },
			},
		);
		expect(groupProfile?.promptMode).toBe("append");
		expect(groupProfile?.systemPrompt).toContain("QQ 群聊「研发群」");
		expect(groupProfile?.systemPrompt).toContain("group_openid: g1");

		const dmProfile = qqAgentProfileFromConfig(
			{},
			{
				scope: { key: "dm:u1", title: "QQ 私聊 小明" },
				replyTarget: { eventType: "C2C_MESSAGE_CREATE", userOpenid: "u1", msgId: "m2" },
			},
		);
		expect(dmProfile?.promptMode).toBe("append");
		expect(dmProfile?.systemPrompt).toContain("QQ 私聊（QQ 私聊 小明");
		expect(dmProfile?.systemPrompt).toContain("user_openid: u1");
	});
});
