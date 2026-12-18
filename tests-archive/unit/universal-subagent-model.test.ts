import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientStateStore } from "../../server/client-state.js";
import { MockAgentDriver, UniversalSession, UniversalSessionStore } from "../../server/universal/index.js";
import type { DriverModelInfo } from "../../server/universal/driver-base.js";
import type { ServerMessage } from "../../shared/protocol.js";

/**
 * 派给「本引擎没有的模型」必须失败得明明白白（issue #1079），
 * 同时对齐 `subagentDefaultModel`、跨引擎回退与 `"default"` 占位过滤（issue #1108）。
 */
class PickyModelDriver extends MockAgentDriver {
	readonly setModelCalls: string[] = [];

	override async setModel(id: string): Promise<void> {
		this.setModelCalls.push(id);
		if (id !== "ok/model" && id !== "parent/model") throw new Error(`unknown model: ${id}`);
	}

	override async listModels(): Promise<DriverModelInfo[]> {
		return [
			{ id: "ok/model", name: "OK Model", provider: "ok" },
			{ id: "parent/model", name: "Parent Model", provider: "parent" },
		];
	}
}

describe("子代理换模型失败要出声（#1079）", () => {
	let dataDir: string;
	let session: UniversalSession;
	let outbox: ServerMessage[];
	let spawnedDrivers: PickyModelDriver[];
	let stateStore: ClientStateStore;

	beforeEach(async () => {
		dataDir = mkdtempSync(join(tmpdir(), "pi-subagent-model-"));
		const store = new UniversalSessionStore(dataDir);
		outbox = [];
		spawnedDrivers = [];
		stateStore = new ClientStateStore(join(dataDir, "client-state.json"));
		session = new UniversalSession({
			clientId: "model-err-client",
			cwd: dataDir,
			dataDir,
			agentDir: dataDir,
			send: (msg) => outbox.push(msg),
			store,
			stateStore,
			driver: new PickyModelDriver(dataDir),
			driverFactory: (cwd) => {
				const d = new PickyModelDriver(cwd);
				spawnedDrivers.push(d);
				return d;
			},
			lang: "zh",
		});
		await session.newChat();
		outbox.length = 0;
	});

	afterEach(() => {
		session.dispose();
		if (existsSync(dataDir)) {
			try {
				rmSync(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
			} catch {}
		}
	});

	it("引擎目录里没有的模型：拒绝派发，并指出「同引擎」与可用出路", async () => {
		await expect(
			session.spawnSubagent("调研一下仓库结构", "general", dataDir, undefined, "liteLLM/H200ds"),
		).rejects.toThrow(/同.*引擎/);
		await expect(
			session.spawnSubagent("调研一下仓库结构", "general", dataDir, undefined, "liteLLM/H200ds"),
		).rejects.toThrow(/liteLLM\/H200ds/);
		// 半成品不能留在运行列表里（否则用户看到一条永远「运行中」的子代理）。
		expect(session.listSubagents("all")).toHaveLength(0);
	});

	it("引擎认得的模型照常派发", async () => {
		const { convId } = await session.spawnSubagent("调研一下仓库结构", "general", dataDir, undefined, "ok/model");
		expect(convId).toMatch(/^subconv-/);
		expect(spawnedDrivers[0]?.setModelCalls).toEqual(["ok/model"]);
	});

	it("未传 model 且模板为空时，读取设置面板的 subagentDefaultModel（#1108）", async () => {
		stateStore.saveSettings("model-err-client", { subagentDefaultModel: "ok/model" });
		const { convId } = await session.spawnSubagent("用默认模型调研", "general", dataDir);
		expect(convId).toMatch(/^subconv-/);
		expect(spawnedDrivers[0]?.setModelCalls).toEqual(["ok/model"]);
	});

	it("subagentDefaultModel 属于其他引擎时：发告警并回退到主对话模型，不阻断派发（#1108）", async () => {
		await session.setModel("parent/model");
		stateStore.saveSettings("model-err-client", { subagentDefaultModel: "liteLLM/other-engine" });
		outbox.length = 0;

		const { convId } = await session.spawnSubagent("跨引擎兜底测试", "general", dataDir);
		expect(convId).toMatch(/^subconv-/);
		expect(spawnedDrivers[0]?.setModelCalls).toEqual(["liteLLM/other-engine", "parent/model"]);
		const notices = outbox.filter((m) => m.type === "notice");
		expect(notices.some((n: any) => n.level === "warning" && String(n.text).includes("liteLLM/other-engine"))).toBe(
			true,
		);
	});

	it("主对话未显式选模型（currentModel === 'default'）且无默认模型时：不把 'default' 传给 setModel（#1108）", async () => {
		const { convId } = await session.spawnSubagent("默认空跑回归", "general", dataDir);
		expect(convId).toMatch(/^subconv-/);
		expect(spawnedDrivers[0]?.setModelCalls).toEqual([]);
	});

	it("pushSettings 返回真实的 subagentDefaultModel 与当前引擎的 subagentModels（#1108）", async () => {
		stateStore.saveSettings("model-err-client", { subagentDefaultModel: "ok/model" });
		await session.listModels();
		outbox.length = 0;

		session.pushSettings();
		const msg = outbox.find((m) => m.type === "settings_state") as any;
		expect(msg).toBeDefined();
		expect(msg.settings.subagentDefaultModel).toBe("ok/model");
		expect(msg.settings.subagentModels.map((m: any) => `${m.provider}/${m.id}`)).toEqual(["ok/model", "parent/model"]);
	});

	it("对话测试：通过 setSettings 修改默认模型后，/subagent 对话派发完整跑通并产出结果", async () => {
		await session.setSettings({ subagentDefaultModel: "ok/model" });
		const settingsMsg = outbox.find((m) => m.type === "settings_state") as any;
		expect(settingsMsg?.settings?.subagentDefaultModel).toBe("ok/model");

		outbox.length = 0;
		await session.prompt("/subagent 请帮我梳理项目结构");

		const subs = session.listSubagents("all");
		expect(subs).toHaveLength(1);
		const subId = subs[0].convId;
		expect(spawnedDrivers[0]?.setModelCalls).toEqual(["ok/model"]);

		const results = await session.waitSubagents(5, [subId]);
		expect(results).toHaveLength(1);
		expect(results[0].state).toBe("done");
		expect(results[0].output).toContain("I have processed your request");

		const subSnap = session.subagentHost.getSubagent(subId);
		expect(subSnap?.model).toBe("ok/model");
		expect(subSnap?.state).toBe("done");
	});

	it("对话测试：模板 model 优先于 subagentDefaultModel，显式 model 优先于模板，模板无效模型显式报错", async () => {
		await session.setSettings({ subagentDefaultModel: "ok/model" });
		(session as any).subagentTemplates.upsert({
			name: "tpl-parent",
			description: "Use parent/model",
			promptMode: "append",
			systemPrompt: "focus on tests",
			model: "parent/model",
			enabled: true,
		});
		(session as any).subagentTemplates.upsert({
			name: "tpl-bad",
			description: "Use invalid model",
			promptMode: "append",
			systemPrompt: "focus on tests",
			model: "liteLLM/missing",
			enabled: true,
		});

		// 1) 未传 model + 指定模板 -> 用模板的 parent/model（高于 subagentDefaultModel）
		const sub1 = await session.subagentHost.spawnSubagent("检查日志", "general", dataDir, "tpl-parent");
		expect(spawnedDrivers[0]?.setModelCalls).toEqual(["parent/model"]);
		expect(session.subagentHost.getSubagent(sub1)?.model).toBe("parent/model");
		await session.waitSubagents(5, [sub1]);

		// 2) 显式 model + 指定模板 -> 显式 ok/model 覆盖模板
		const sub2 = await session.subagentHost.spawnSubagent("检查配置", "general", dataDir, "tpl-parent", "ok/model");
		expect(spawnedDrivers[1]?.setModelCalls).toEqual(["ok/model"]);
		expect(session.subagentHost.getSubagent(sub2)?.model).toBe("ok/model");
		await session.waitSubagents(5, [sub2]);

		// 3) 模板自带无效模型 -> fail-closed 报错且不留运行中记录
		await expect(session.subagentHost.spawnSubagent("检查构建", "general", dataDir, "tpl-bad")).rejects.toThrow(
			/liteLLM\/missing/,
		);
		expect(session.listSubagents("all").map((s) => s.convId)).toEqual([sub1, sub2]);
	});

	it("对话测试：/subagent 指定无效模型时，主对话不崩溃并给出明确错误提示", async () => {
		outbox.length = 0;
		await session.prompt("/subagent --model liteLLM/bad 检查代码");

		expect(session.listSubagents("all")).toHaveLength(0);
		const errNotice = outbox.find((m) => m.type === "notice" && (m as any).level === "error") as any;
		expect(errNotice).toBeDefined();
		expect(String(errNotice.text)).toContain("liteLLM/bad");
	});

	it("对话测试：默认 'default' 状态派发并等待完成时，subagentModel 保持未指定而非 'default'", async () => {
		const { convId } = await session.spawnSubagent("无指定模型跑一轮", "general", dataDir);
		const results = await session.waitSubagents(5, [convId]);
		expect(results[0].state).toBe("done");
		expect(spawnedDrivers[0]?.setModelCalls).toEqual([]);
		expect(session.subagentHost.getSubagent(convId)?.model).toBeUndefined();
	});
});
