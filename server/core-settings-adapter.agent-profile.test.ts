import { describe, expect, it } from "vitest";
import { computePromptSnapshot } from "./core-settings-adapter.js";
import { DEFAULT_CLIENT_SETTINGS } from "./core/runtime/settings-schema.js";

function makeSession() {
	const defs: Record<string, { description: string; parameters: unknown }> = {
		read: { description: "read file", parameters: { type: "object", properties: {} } },
		bash: { description: "run shell", parameters: { type: "object", properties: {} } },
	};
	let active = ["read", "bash"];
	const skills = [
		{ name: "alpha-skill", description: "alpha desc", filePath: "/skills/alpha/SKILL.md" },
		{ name: "beta-skill", description: "beta desc", filePath: "/skills/beta/SKILL.md" },
	];
	return {
		getActiveToolNames: () => [...active],
		setActiveToolsByName: (names: string[]) => {
			active = [...names];
		},
		getAllTools: () => Object.keys(defs).map((name) => ({ name })),
		getToolDefinition: (name: string) => defs[name],
		resourceLoader: {
			getSkills: () => ({ skills }),
			getAgentsFiles: () => ({ agentsFiles: [] }),
		},
		systemPrompt: "SDK_DEFAULT",
	};
}

function makeOptions(overrides: { settings?: Record<string, unknown>; presets?: unknown[] } = {}) {
	const session = makeSession();
	const settings = {
		...DEFAULT_CLIENT_SETTINGS,
		promptTemplate: "{{soul}}",
		promptOverrides: { soul: "GLOBAL_SOUL" },
		promptDisabled: [],
		toolPromptOverrides: {},
		skillsFullText: [],
		disabledAgentTools: [],
		...overrides.settings,
	};
	const stateStore = {
		dataDir: "",
		getSettings: () => settings,
		getSettingsSnapshot: () => settings,
		getPresets: () => overrides.presets ?? [],
	};
	const options = {
		stateStore,
		clientId: "plugin:qq:acct",
		cwd: "/workspace/qq",
		agentDir: "/agent",
		lang: { get: () => "en", set: () => {} },
		emit: () => {},
		flushSnapshot: () => {},
		isDisposed: () => false,
		isClosed: () => false,
		getSession: () => session,
		getSessionOf: () => session,
		applySessionOverrides: () => {},
		applyRetryOverrides: () => {},
		applyQueueModes: () => {},
		applyCompactionOverrides: () => {},
		applyToolGating: () => {},
	} as any;
	return { options, session };
}

describe("会话级智能体档案 → 提示词组装", () => {
	it("未传档案时与全局提示词完全一致", () => {
		const { options } = makeOptions();
		const res = computePromptSnapshot(options, makeSession(), { cwd: "/workspace/qq" });
		expect(res.full).toContain("GLOBAL_SOUL");
		expect(res.full).not.toContain("QQ_ONLY");
	});

	it("自定义提示词 append 追加在全局提示词之后；replace 替换全局人格但保留工具/技能/目录段", () => {
		const { options } = makeOptions();
		const appended = computePromptSnapshot(options, makeSession(), {
			cwd: "/workspace/qq",
			agentProfile: { systemPrompt: "QQ_ONLY", promptMode: "append" },
		});
		expect(appended.full).toContain("GLOBAL_SOUL");
		expect(appended.full).toContain("QQ_ONLY");
		expect(appended.full.indexOf("GLOBAL_SOUL")).toBeLessThan(appended.full.indexOf("QQ_ONLY"));

		const replaced = computePromptSnapshot(options, makeSession(), {
			cwd: "/workspace/qq",
			agentProfile: { systemPrompt: "QQ_ONLY", promptMode: "replace" },
		});
		expect(replaced.full).toContain("QQ_ONLY");
		expect(replaced.full).not.toContain("GLOBAL_SOUL");
		expect(replaced.full).toContain("Current working directory");
	});

	it("promptPreset 按名称套用设置里保存的提示词模板，并可在其上追加自定义提示词", () => {
		const { options, session } = makeOptions({
			presets: [
				{
					name: "客服模板",
					promptTemplate: "{{soul}}",
					promptOverrides: { soul: "PRESET_SOUL" },
					promptDisabled: [],
				},
			],
		});
		const res = computePromptSnapshot(options, session, {
			cwd: "/workspace/qq",
			agentProfile: { promptPreset: "客服模板", systemPrompt: "QQ_EXTRA", promptMode: "append" },
		});
		expect(res.full).toContain("PRESET_SOUL");
		expect(res.full).not.toContain("GLOBAL_SOUL");
		expect(res.full).toContain("QQ_EXTRA");
	});

	it("技能白名单（含空数组）同时过滤提示词里的技能目录", () => {
		const { options } = makeOptions();
		const onlyBeta = computePromptSnapshot(options, makeSession(), {
			cwd: "/workspace/qq",
			agentProfile: { skills: ["beta-skill"] },
		});
		expect(onlyBeta.texts.skills).toContain("beta-skill");
		expect(onlyBeta.texts.skills).not.toContain("alpha-skill");

		const none = computePromptSnapshot(options, makeSession(), {
			cwd: "/workspace/qq",
			agentProfile: { skills: [] },
		});
		expect(none.texts.skills).toBe("");
	});

	it("按需加载开启时工具白名单仍限制提示词工具目录（空白名单不泄露工具）", () => {
		const { options } = makeOptions({
			settings: {
				toolLazyLoading: true,
				toolOnDemandTools: ["bash"],
				disabledAgentTools: [],
			},
		});
		const res = computePromptSnapshot(options, makeSession(), {
			cwd: "/workspace/qq",
			agentProfile: { tools: [] },
		});
		expect(res.texts.tools).not.toContain("bash");
		expect(res.texts.tools).not.toContain("read");
	});
});
