import { describe, expect, it } from "vitest";
import {
	AGENT_PROFILE_CUSTOM_TYPE,
	agentProfileMarkerOfEntries,
	normalizeConversationAgentProfile,
	restoreAgentProfile,
	sameConversationAgentProfile,
	syncAgentProfileMarker,
} from "./agent-profile.js";

function makeOpened(initial: unknown[] = []) {
	const entries = [...initial];
	return {
		entries,
		getEntries: () => entries,
		appendCustomEntry: (type: string, data?: unknown) => {
			entries.push({ type: "custom", customType: type, data });
		},
	};
}

function marker(profile: unknown) {
	return { type: "custom", customType: AGENT_PROFILE_CUSTOM_TYPE, data: { profile } };
}

describe("会话级智能体档案（keel/agent-profile）", () => {
	it("归一化：保留空白名单（= 全关），裁剪/去重并丢弃非法字段", () => {
		expect(
			normalizeConversationAgentProfile({
				promptPreset: "  客服模板  ",
				systemPrompt: "  你是 QQ 客服  ",
				promptMode: "replace",
				tools: ["read", "read", "", 42],
				skills: [],
			}),
		).toEqual({
			promptPreset: "客服模板",
			systemPrompt: "你是 QQ 客服",
			promptMode: "replace",
			tools: ["read"],
			skills: [],
		});
		expect(normalizeConversationAgentProfile(null)).toBeUndefined();
		expect(normalizeConversationAgentProfile({ promptPreset: "  ", systemPrompt: "", tools: "bad" })).toBeUndefined();
		// 没有自定义正文时模式不参与比较
		expect(normalizeConversationAgentProfile({ promptMode: "replace" })).toBeUndefined();
	});

	it("归一化结果可稳定比较（仅无关空字段不造成重复落盘）", () => {
		const a = normalizeConversationAgentProfile({ systemPrompt: "hi", promptMode: "append", tools: [] });
		const b = normalizeConversationAgentProfile({ systemPrompt: " hi ", tools: [] });
		expect(sameConversationAgentProfile(a, b)).toBe(true);
	});

	it("转录标记 last-wins；null 表示清空，恢复时不会把旧档案带回来", () => {
		const entries = [marker({ systemPrompt: "旧" }), marker({ tools: ["bash"] })];
		expect(agentProfileMarkerOfEntries(entries)).toEqual({ profile: { tools: ["bash"] } });
		expect(agentProfileMarkerOfEntries([...entries, marker(null)])).toEqual({ profile: null });

		const conv: { meta: { agentProfile?: any } } = { meta: {} };
		restoreAgentProfile(conv, { getEntries: () => [marker({ systemPrompt: "新" })] });
		expect(conv.meta.agentProfile).toEqual({ systemPrompt: "新", promptMode: "append" });

		// 调用方本次请求显式带档案时优先于转录里的旧档案
		conv.meta.agentProfile = { tools: ["read"] };
		restoreAgentProfile(conv, { getEntries: () => [marker({ systemPrompt: "旧" })] });
		expect(conv.meta.agentProfile).toEqual({ tools: ["read"] });

		restoreAgentProfile(conv, { getEntries: () => [marker(null)] });
		expect(conv.meta.agentProfile).toBeUndefined();
	});

	it("同步标记：只在档案变化时追加；清空写 {profile:null}，重复同步幂等", () => {
		const opened = makeOpened();
		const conv: { meta: { agentProfile?: any } } = {
			meta: { agentProfile: { systemPrompt: "hi", promptMode: "append" } },
		};
		syncAgentProfileMarker(conv, opened);
		expect(opened.entries).toHaveLength(1);
		expect(opened.entries[0]).toEqual(marker({ systemPrompt: "hi", promptMode: "append" }));
		syncAgentProfileMarker(conv, opened);
		expect(opened.entries).toHaveLength(1);

		delete conv.meta.agentProfile;
		syncAgentProfileMarker(conv, opened);
		expect(opened.entries).toHaveLength(2);
		expect(opened.entries[1]).toEqual(marker(null));
		syncAgentProfileMarker(conv, opened);
		expect(opened.entries).toHaveLength(2);
	});
});
