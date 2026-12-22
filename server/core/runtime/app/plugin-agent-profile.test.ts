import { describe, expect, it, vi } from "vitest";
import { chatFromPlugin } from "./plugin-engine-hooks.js";

function makeConv(id: string, sessionFile: string) {
	return {
		id,
		meta: { id, clientId: "plugin:qq:acct", cwd: "/workspace", title: "", sessionFile } as Record<string, any>,
		phase: "idle",
		setSessionFile(file: string) {
			this.meta.sessionFile = file;
		},
		setAgentProfile(profile: any) {
			if (profile) this.meta.agentProfile = profile;
			else delete this.meta.agentProfile;
		},
	};
}

function makeHarness() {
	const conv = makeConv("c-1", "/tmp/s1.jsonl");
	const entries: unknown[] = [];
	const opened = {
		sessionFile: "/tmp/s1.jsonl",
		getEntries: () => entries,
		appendCustomEntry: (type: string, data?: unknown) => {
			entries.push({ type: "custom", customType: type, data });
		},
	};
	const submitPrompt = vi.fn();
	const handlers = {
		switchConversation: vi.fn(async () => {}),
		setThinking: vi.fn(),
		submitPrompt,
		prompt: vi.fn(),
	};
	const runtime = {
		clientId: "plugin:qq:acct",
		registry: {
			get: (id: string) => (id === conv.id ? conv : undefined),
			bySessionFile: (file: string) => (file === conv.meta.sessionFile ? conv : undefined),
			activeId: () => conv.id,
			activeConv: () => conv,
		},
		handlers: () => handlers,
		options: {
			sessions: {
				ensure: vi.fn(async () => opened),
				get: (id: string) => (id === conv.id ? opened : undefined),
				replayToolGating: vi.fn(),
			},
		},
	};
	const engine = {
		runtimes: new Map([[runtime.clientId, runtime]]) as any,
		attach: vi.fn(async () => {}),
		isQuiesced: () => false,
		notifyExternalRunning: vi.fn(),
	};
	return { engine, runtime, conv, entries, submitPrompt };
}

describe("插件 chat 的会话级 agentProfile", () => {
	it("应用档案并落 keel/agent-profile；重复相同档案不重复落盘；null 清空并写 null 标记", async () => {
		const { engine, runtime, conv, entries } = makeHarness();
		const base = { text: "hi", accountId: "acct", sessionId: "/tmp/s1.jsonl" };
		const profile = {
			promptPreset: "客服模板",
			systemPrompt: "QQ 人设",
			promptMode: "append",
			tools: ["read"],
			skills: [],
		};

		const profileEntries = () =>
			entries.filter((entry) => (entry as { customType?: string }).customType === "keel/agent-profile");

		await chatFromPlugin(engine as any, "qq", { ...base, agentProfile: profile } as any);
		expect(conv.meta.agentProfile).toEqual(profile);
		expect(profileEntries()).toHaveLength(1);
		expect((profileEntries()[0] as any).customType).toBe("keel/agent-profile");
		expect((profileEntries()[0] as any).data).toEqual({ profile });
		expect(runtime.options.sessions.replayToolGating).toHaveBeenCalledWith("c-1");

		// 同样的档案再来一轮：不重复追加标记 / 不重复重放
		await chatFromPlugin(engine as any, "qq", { ...base, agentProfile: profile } as any);
		expect(profileEntries()).toHaveLength(1);
		expect(runtime.options.sessions.replayToolGating).toHaveBeenCalledTimes(1);

		// 不传 agentProfile：保持现状
		await chatFromPlugin(engine as any, "qq", base as any);
		expect(conv.meta.agentProfile).toEqual(profile);
		expect(profileEntries()).toHaveLength(1);

		// 显式清空
		await chatFromPlugin(engine as any, "qq", { ...base, agentProfile: null } as any);
		expect(conv.meta.agentProfile).toBeUndefined();
		expect(profileEntries()).toHaveLength(2);
		expect((profileEntries()[1] as any).data).toEqual({ profile: null });
	});
});
