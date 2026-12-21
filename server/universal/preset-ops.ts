/**
 * 设置预设操作与社区分享端口（从 `UniversalSession` 拆出）。
 */
import type { ServerMessage } from "../../shared/protocol.js";
import type { ClientStateStore } from "../client-state.js";
import type { ServerLang } from "../i18n.js";
import { sanitizePresetSettings, type PresetSharePort } from "../preset-share.js";

export interface PresetOpsHost {
	readonly clientId: string;
	readonly stateStore?: ClientStateStore;
	lang(): ServerLang;
	appVersion(): string;
	pushSettings(): void;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn: string): void;
	send(msg: ServerMessage): void;
}

export async function saveUniversalPreset(host: PresetOpsHost, name: string): Promise<void> {
	if (!host.stateStore) return;
	const s = host.stateStore.getSettings(host.clientId);
	const currentPresets = host.stateStore.getPresets(host.clientId);
	const filtered = currentPresets.filter((p) => p.name !== name);
	filtered.push({
		name,
		promptMode: s.promptMode,
		customSystemPrompt: s.customSystemPrompt,
		promptTemplate: s.promptTemplate,
		promptOverrides: s.promptOverrides ? { ...s.promptOverrides } : {},
		promptDisabled: [...(s.promptDisabled ?? [])],
		disabledSkills: [...(s?.disabledSkills ?? [])],
		disabledExtensions: [...(s?.disabledExtensions ?? [])],
		reviewPrompt: s.reviewPrompt ?? "",
		reviewDisabledSkills: [...(s?.reviewDisabledSkills ?? [])],
		retryMaxAttempts: s.retryMaxAttempts,
		softCapTokens: s.softCapTokens,
		softCapByModel: s.softCapByModel,
		autoCompactionInstructions: s.autoCompactionInstructions ?? "",
	});
	host.stateStore.savePresets(host.clientId, filtered);
	host.pushSettings();
	host.emitNotice("info", `已保存设置预设「${name}」`, `Settings preset "${name}" saved`);
}

export async function applyUniversalPreset(host: PresetOpsHost, name: string): Promise<void> {
	if (!host.stateStore) return;
	const currentPresets = host.stateStore.getPresets(host.clientId);
	const found = currentPresets.find((p) => p.name === name);
	if (!found) {
		host.emitNotice("error", `未找到名为「${name}」的设置预设`, `Settings preset "${name}" not found`);
		return;
	}
	const { settings } = sanitizePresetSettings(found);
	host.stateStore.saveSettings(host.clientId, settings);
	host.pushSettings();
	host.emitNotice("info", `已应用设置预设「${name}」`, `Settings preset "${name}" applied`);
}

export async function deleteUniversalPreset(host: PresetOpsHost, name: string): Promise<void> {
	if (!host.stateStore) return;
	const currentPresets = host.stateStore.getPresets(host.clientId);
	const filtered = currentPresets.filter((p) => p.name !== name);
	host.stateStore.savePresets(host.clientId, filtered);
	host.pushSettings();
	host.emitNotice("info", `已删除设置预设「${name}」`, `Settings preset "${name}" deleted`);
}

export function createPresetSharePort(host: PresetOpsHost): PresetSharePort {
	return {
		lang: () => host.lang() as any,
		appVersion: () => host.appVersion(),
		presets: () => host.stateStore?.getPresets(host.clientId) ?? [],
		currentSettings: () => (host.stateStore?.getSettings(host.clientId) as any) ?? {},
		upsertPreset: (preset) => {
			const presets = host.stateStore?.getPresets(host.clientId) ?? [];
			const filtered = presets.filter((p) => p.name !== preset.name);
			filtered.push(preset);
			host.stateStore?.savePresets(host.clientId, filtered);
		},
		applyPreset: async (name) => applyUniversalPreset(host, name),
		pushSettings: () => host.pushSettings(),
		emit: (msg) => host.send(msg),
	};
}
