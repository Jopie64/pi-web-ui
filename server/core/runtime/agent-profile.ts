/**
 * 会话级智能体档案（`keel/agent-profile`）：归一化 + 转录标记读写。
 *
 * 载体与会话名 / 渠道路由 / 子代理家谱同一种写法：log-only 的 `custom` 条目，不进模型历史、
 * 跨压缩保留。append-only，最后一条说了算；`{ profile: null }` 表示显式清空。
 */
import type { ConversationAgentProfile } from "./contracts/agent-profile.js";

export type { ConversationAgentProfile };

export const AGENT_PROFILE_CUSTOM_TYPE = "keel/agent-profile";
export const AGENT_PROFILE_LIMITS = {
	systemPrompt: 32_000,
	promptPreset: 200,
	list: 512,
	item: 1024,
} as const;

function cleanString(value: unknown, max: number): string {
	if (typeof value !== "string") return "";
	const text = value.trim();
	return text ? text.slice(0, max) : "";
}

function cleanStringList(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const out: string[] = [];
	for (const raw of value) {
		const item = cleanString(raw, AGENT_PROFILE_LIMITS.item);
		if (item && !out.includes(item)) out.push(item);
		if (out.length >= AGENT_PROFILE_LIMITS.list) break;
	}
	return out;
}

/** 归一化；全空返回 `undefined`（= 清空 / 未配置）。非法字段丢弃而不是抛错。 */
export function normalizeConversationAgentProfile(value: unknown): ConversationAgentProfile | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	const profile: ConversationAgentProfile = {};
	const promptPreset = cleanString(raw.promptPreset, AGENT_PROFILE_LIMITS.promptPreset);
	if (promptPreset) profile.promptPreset = promptPreset;
	const systemPrompt = cleanString(raw.systemPrompt, AGENT_PROFILE_LIMITS.systemPrompt);
	if (systemPrompt) {
		profile.systemPrompt = systemPrompt;
		profile.promptMode = raw.promptMode === "replace" ? "replace" : "append";
	}
	// 无自定义正文时 promptMode 没有意义，不进入归一化结果。
	const tools = cleanStringList(raw.tools);
	if (tools !== undefined) profile.tools = tools;
	const skills = cleanStringList(raw.skills);
	if (skills !== undefined) profile.skills = skills;
	return Object.keys(profile).length > 0 ? profile : undefined;
}

export function sameConversationAgentProfile(
	a: ConversationAgentProfile | undefined,
	b: ConversationAgentProfile | undefined,
): boolean {
	return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

interface EntryLike {
	type?: unknown;
	customType?: unknown;
	data?: unknown;
}

export interface AgentProfileMarker {
	/** `null` = 显式清空。 */
	profile: ConversationAgentProfile | null;
}

/** 读最后一条 `keel/agent-profile` 标记；没有标记返回 `undefined`。 */
export function agentProfileMarkerOfEntries(entries: readonly unknown[] | undefined): AgentProfileMarker | undefined {
	if (!Array.isArray(entries)) return undefined;
	let marker: AgentProfileMarker | undefined;
	for (const item of entries) {
		const entry = item as EntryLike | undefined;
		if (!entry || entry.type !== "custom" || entry.customType !== AGENT_PROFILE_CUSTOM_TYPE) continue;
		const data = entry.data as { profile?: unknown } | null | undefined;
		if (!data || typeof data !== "object" || !("profile" in data)) continue;
		marker = { profile: data.profile === null ? null : (normalizeConversationAgentProfile(data.profile) ?? null) };
	}
	return marker;
}

interface ProfileConversation {
	meta: { agentProfile?: ConversationAgentProfile };
}

/**
 * 打开转录时把档案装回对话对象。
 * - 没有标记：不动（保持调用方传入的初始值）。
 * - 最后标记 `{profile:null}`：清掉内存里的旧档案。
 * - 最后标记为对象：仅在内存没有显式档案时装入（调用方本次请求带来的档案优先）。
 */
export function restoreAgentProfile(
	conv: ProfileConversation | undefined,
	opened: { getEntries?(): readonly unknown[] } | undefined,
): ConversationAgentProfile | undefined {
	if (!conv || !opened) return undefined;
	const marker = agentProfileMarkerOfEntries(opened.getEntries?.());
	if (!marker) return conv.meta.agentProfile;
	if (marker.profile === null) {
		delete conv.meta.agentProfile;
		return undefined;
	}
	if (!conv.meta.agentProfile) conv.meta.agentProfile = marker.profile;
	return conv.meta.agentProfile;
}

/** 把对话当前档案写成转录标记（仅在和最后一条标记不一致时追加）。 */
export function syncAgentProfileMarker(
	conv: ProfileConversation,
	opened: { getEntries?(): readonly unknown[]; appendCustomEntry?(type: string, data?: unknown): void } | undefined,
): void {
	if (!opened?.appendCustomEntry) return;
	const current = conv.meta.agentProfile;
	const marker = agentProfileMarkerOfEntries(opened.getEntries?.());
	const markerProfile = marker?.profile ?? undefined;
	if (sameConversationAgentProfile(current, markerProfile) && (marker || current === undefined)) return;
	opened.appendCustomEntry(AGENT_PROFILE_CUSTOM_TYPE, { profile: current ?? null });
}
