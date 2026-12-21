import { describe, expect, it, vi } from "vitest";
import {
	applyUniversalPreset,
	createPresetSharePort,
	deleteUniversalPreset,
	saveUniversalPreset,
	type PresetOpsHost,
} from "./preset-ops.js";

function makeHost(initialPresets: any[] = [], initialSettings: Record<string, unknown> = {}) {
	let presets = [...initialPresets];
	let settings = {
		promptMode: "default",
		customSystemPrompt: "",
		promptTemplate: "",
		promptOverrides: { a: "1" },
		promptDisabled: ["x"],
		disabledSkills: ["s1"],
		disabledExtensions: [],
		reviewPrompt: "",
		reviewDisabledSkills: [],
		retryMaxAttempts: 3,
		softCapTokens: 1000,
		softCapByModel: {},
		autoCompactionInstructions: "",
		...initialSettings,
	};
	const notices: Array<{ level: string; text: string }> = [];
	const pushSettings = vi.fn();
	const send = vi.fn();

	const stateStore = {
		getSettings: () => settings,
		getPresets: () => presets,
		savePresets: (_id: string, next: any[]) => {
			presets = next;
		},
		saveSettings: (_id: string, next: any) => {
			settings = { ...settings, ...next };
		},
	} as any;

	const host: PresetOpsHost = {
		clientId: "c1",
		stateStore,
		lang: () => "zh",
		appVersion: () => "1.0.0",
		pushSettings,
		emitNotice: (level, text) => notices.push({ level, text }),
		send,
	};

	return { host, getPresets: () => presets, getSettings: () => settings, notices, pushSettings };
}

describe("preset-ops", () => {
	it("saves, applies, and deletes presets while pushing settings", async () => {
		const { host, getPresets, getSettings, notices, pushSettings } = makeHost();

		await saveUniversalPreset(host, "focus");
		expect(getPresets()).toHaveLength(1);
		expect(getPresets()[0].name).toBe("focus");
		expect(pushSettings).toHaveBeenCalledTimes(1);

		await applyUniversalPreset(host, "missing");
		expect(notices.at(-1)?.level).toBe("error");

		const sharePort = createPresetSharePort(host);
		sharePort.upsertPreset({ name: "imported", promptMode: "replace", customSystemPrompt: "hi" } as any);
		expect(getPresets()).toHaveLength(2);
		await sharePort.applyPreset("imported");
		expect(getSettings().promptMode).toBe("replace");

		await deleteUniversalPreset(host, "focus");
		expect(getPresets().map((p) => p.name)).toEqual(["imported"]);
	});
});
