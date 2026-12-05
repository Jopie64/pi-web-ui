import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bridgeToolContext, buildKeelHostTools } from "../../server/tool-bridge-host.js";
import { SchedulerStore } from "../../server/scheduler-tasks.js";

/**
 * 工具桥接（Claude/Codex/DSH/Agy/Durable）装哪些宿主工具。
 *
 * 盯住三件事：
 * - **定时任务可被 AI 发现**：`schedule` 必须真的注册进桥接清单，`list` 看到的是调度器里
 *   已经存在的那批任务（面板建的、别的引擎建的，都是同一份存储）；
 * - **不许谎报投递**：任务绑定创建它的对话（引擎开着就能唤醒）；关掉时会转后台执行，
 *   描述与回执必须这么说——不能承诺按转录恢复，也不能说“永远只会无头执行”；
 * - **执行上下文不能丢**：桥调工具必须给 cwd，否则 `conversation` 派单在外部引擎上直接崩（#1111）。
 */

const store = (dir: string): SchedulerStore => new SchedulerStore(dir);

function withStore(fn: (storeDir: string, s: SchedulerStore) => Promise<void>): () => Promise<void> {
	return async () => {
		const storeDir = mkdtempSync(join(tmpdir(), "piweb-bridge-sched-"));
		const s = store(storeDir);
		try {
			await fn(storeDir, s);
		} finally {
			s.stop();
			rmSync(storeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	};
}

const tools = (storeDir: string, s: SchedulerStore) =>
	buildKeelHostTools({
		cwd: storeDir,
		ownerId: "client-1",
		conversationId: "conv-1",
		getLang: () => "zh",
		pageCall: async () => ({ ok: false, error: "no page" }),
		schedule: { store: () => s },
		skills: () => [],
		claimFiles: { store: () => undefined, title: () => "t" },
		canvas: { dataDir: storeDir },
	});

describe("工具桥接的宿主工具清单", () => {
	it("装了定时任务与技能（缺省不装，装了就能被模型看到）", () => {
		const storeDir = mkdtempSync(join(tmpdir(), "piweb-bridge-tools-"));
		try {
			const names = tools(storeDir, store(storeDir)).map((t) => t.name);
			expect(names).toContain("schedule");
			expect(names).toContain("skill");
			// 引擎无关的两件（与标准引擎共用同一份认领表 / 同一份画布数据）
			expect(names).toContain("claim_files");
			expect(names).toContain("canvas");
			// 没有宿主能力时不留空壳工具。
			const bare = buildKeelHostTools({
				cwd: storeDir,
				ownerId: "client-1",
				getLang: () => "en",
				pageCall: async () => ({ ok: false, error: "no page" }),
			}).map((t) => t.name);
			expect(bare).not.toContain("schedule");
			expect(bare).not.toContain("skill");
			expect(bare).not.toContain("claim_files");
			expect(bare).not.toContain("canvas");
		} finally {
			rmSync(storeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	});

	it("非标准引擎的会话把调度存储与技能目录接进桥接（漏接 = 桥接里看不到它们）", () => {
		for (const file of ["server/universal/universal-session.ts"]) {
			const src = readFileSync(join(__dirname, "../..", file), "utf8");
			expect(src, file).toContain("schedule: { store:");
			expect(src, file).toContain("skills: () => this.bridgeSkills(cwd)");
			expect(src, file).toContain("claimFiles: {");
			expect(src, file).toContain("canvas: { dataDir: this.dataDir }");
		}
	});

	it("工作树 / 沙盒 / 手机接进桥接；MCP 不接（Claude/Codex 由各自 CLI 管）", () => {
		const universal = readFileSync(join(__dirname, "../..", "server/universal/universal-session.ts"), "utf8");
		expect(universal).toContain("worktree: {");
		expect(universal).toContain("sandbox: {");
		expect(universal).toContain("phoneCall:");
		// universal = Claude / Codex / Agy：MCP 由各自 CLI 管，不能假装支持。
		expect(universal).not.toContain("mcpManage:");
	});

	it("派单（conversation）只在传了宿主子代理端口时挂载（issue #1079）", () => {
		const storeDir = mkdtempSync(join(tmpdir(), "piweb-bridge-subagents-"));
		try {
			const base = {
				cwd: storeDir,
				ownerId: "client-1",
				conversationId: "conv-1",
				getLang: () => "zh" as const,
				pageCall: async () => ({ ok: false as const, error: "no page" }),
			};
			expect(buildKeelHostTools(base).map((t) => t.name)).not.toContain("conversation");
			const host = {
				spawnSubagent: async () => "subconv-1",
				listTemplates: () => [],
				lang: () => "zh" as const,
			};
			const names = buildKeelHostTools({ ...base, subagents: host as never }).map((t) => t.name);
			expect(names).toContain("conversation");
			// 非标准引擎的会话必须真的把它接进来（漏接 = AI 看不到派单入口）。
			const universal = readFileSync(join(__dirname, "../..", "server/universal/universal-session.ts"), "utf8");
			expect(universal).toContain("subagents: this.subagentHost");
		} finally {
			rmSync(storeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	});

	it("传了宿主能力才装工具，没传不留空壳", () => {
		const storeDir = mkdtempSync(join(tmpdir(), "piweb-bridge-host-"));
		try {
			const base = {
				cwd: storeDir,
				ownerId: "client-1",
				conversationId: "conv-1",
				getLang: () => "zh" as const,
				pageCall: async () => ({ ok: false as const, error: "no page" }),
			};
			const bare = buildKeelHostTools(base).map((t) => t.name);
			for (const name of ["worktree", "sandbox", "mcp_manage", "phone"]) expect(bare).not.toContain(name);

			const withAll = buildKeelHostTools({
				...base,
				worktree: { getCwd: () => storeDir, setCwd: async () => {} },
				sandbox: {
					sandboxes: {
						list: () => [],
						get: () => undefined,
						getByCwd: () => undefined,
						create: async () => ({}) as never,
						persist: async () => ({}) as never,
						promote: async () => ({}) as never,
						diffWithSource: async () => ({}) as never,
					},
					getCwd: () => storeDir,
					setCwd: async () => {},
					onSandboxesChanged: async () => {},
					resetSandbox: async () => ({}) as never,
					destroySandbox: async () => undefined,
					applySandboxToSource: async () => ({}) as never,
				},
				mcpManage: {
					listServers: () => ({ servers: [], globalPath: "", projectPath: "" }),
					checkServer: () => ({}) as never,
					installServer: async () => ({ ok: true }) as never,
					removeServer: async () => ({ ok: true }),
					reloadServers: async () => ({ servers: [] }),
				},
				phoneCall: async () => ({ ok: false as const, error: "no phone" }),
			}).map((t) => t.name);
			for (const name of ["worktree", "sandbox", "mcp_manage", "phone"]) expect(withAll).toContain(name);
		} finally {
			rmSync(storeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	});
});

describe("桥接里的 schedule 工具", () => {
	it(
		"list 能看见调度器里已有的任务（AI 可发现现状）",
		withStore(async (storeDir, s) => {
			await s.upsert({
				name: "面板里建的任务",
				cwd: storeDir,
				kind: "interval",
				spec: String(3_600_000),
				prompt: "巡检",
			});
			const schedule = tools(storeDir, s).find((t) => t.name === "schedule")!;
			const res = (await schedule.execute(
				"call-1",
				{ action: "list" } as never,
				undefined,
				undefined,
				undefined as never,
			)) as { content: Array<{ type: string; text?: string }> };
			const text = res.content.map((c) => c.text ?? "").join("\n");
			expect(text).toContain("面板里建的任务");
			expect(text).toContain(s.list()[0]!.id);
		}),
	);

	it(
		"create 绑定创建它的对话，并如实说明「对话关着就转后台」（不谎报按转录恢复）",
		withStore(async (storeDir, s) => {
			const schedule = tools(storeDir, s).find((t) => t.name === "schedule")!;
			const res = (await schedule.execute(
				"call-2",
				{ action: "create", schedule: "in 30m", prompt: "看一眼构建" } as never,
				undefined,
				undefined,
				undefined as never,
			)) as { content: Array<{ type: string; text?: string }> };
			const text = res.content.map((c) => c.text ?? "").join("\n");
			const created = s.list()[0]!;
			expect(created.conversationId).toBe("conv-1");
			expect(created.sessionFile).toBe("");
			expect(created.cwd).toBe(storeDir);
			expect(text).toContain(created.id);
			expect(text).toContain("对话开着时");
			expect(text).not.toContain("按转录寻址");
		}),
	);

	it(
		"引擎真不能唤醒对话时（delivery=panel）不绑对话，描述也不承诺投回（+守卫）",
		withStore(async (storeDir) => {
			const { makeScheduleTool } = await import("../../server/schedule-agent-tool.js");
			const tool = makeScheduleTool(
				{
					store: () => undefined,
					cwd: () => storeDir,
					activeConversationId: () => "conv-1",
					delivery: "panel",
				},
				undefined,
				() => "zh",
			);
			expect(tool.description).toContain("background-tasks panel");
			expect(tool.description).not.toContain("a turn in this conversation");
			// 对照组：默认（conversation）描述说的就是实话。
			const convTool = makeScheduleTool(
				{ store: () => undefined, cwd: () => storeDir, activeConversationId: () => "conv-1" },
				undefined,
				() => "zh",
			);
			expect(convTool.description).toContain("a turn in this conversation");
		}),
	);

	it(
		"cancel 删掉已有任务",
		withStore(async (storeDir, s) => {
			const created = await s.upsert({
				name: "临时巡检",
				cwd: storeDir,
				kind: "interval",
				spec: String(3_600_000),
				prompt: "巡检",
			});
			const schedule = tools(storeDir, s).find((t) => t.name === "schedule")!;
			await schedule.execute(
				"call-3",
				{ action: "cancel", id: created.id } as never,
				undefined,
				undefined,
				undefined as never,
			);
			expect(s.list()).toHaveLength(0);
		}),
	);
});

describe("桥接工具的执行上下文（#1111）", () => {
	it("bridgeToolContext 给得出 cwd（桥后面没有 pi 会话，这是唯一真值）", () => {
		expect(bridgeToolContext("/proj").cwd).toBe("/proj");
	});

	const spawnHost = (spawned: { cwd: string }[]) => ({
		spawnSubagent: async (_prompt: string, _type: string, cwd: string) => {
			spawned.push({ cwd });
			return "subconv-1";
		},
		getSubagent: () => undefined,
		listTemplates: () => [],
		isTemplateUsable: () => true,
		getActiveConversationId: () => "conv-1",
		listSubagents: () => [],
		waitForSubagentSettle: async () => ({ settled: [], timedOut: [] }),
		stopSubagent: async () => {},
		steerSubagent: async () => ({ state: "queued" }),
		markSubagentsConsumed: () => {},
		lang: () => "zh" as const,
	});

	const spawnTool = (dir: string, spawned: { cwd: string }[]) =>
		buildKeelHostTools({
			cwd: dir,
			ownerId: "client-1",
			conversationId: "conv-1",
			getLang: () => "zh",
			pageCall: async () => ({ ok: false, error: "no page" }),
			subagents: spawnHost(spawned) as never,
		}).find((t) => t.name === "conversation")!;

	it("conversation 派单在桥接上下文里能跑：cwd 送达 host.spawnSubagent", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piweb-bridge-ctx-"));
		try {
			const spawned: { cwd: string }[] = [];
			const tool = spawnTool(dir, spawned);
			const res = (await tool.execute(
				"call-ctx",
				{ action: "spawn", prompt: "只回答 ok", type: "general" } as never,
				undefined,
				undefined,
				bridgeToolContext(dir),
			)) as { content: Array<{ text?: string }> };
			expect(spawned).toHaveLength(1);
			expect(spawned[0]!.cwd).toBe(dir);
			expect(res.content.map((c) => c.text ?? "").join("\n")).toContain("subconv-1");
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	});

	it("回归标记：丢 ctx 的旧写法当场报错（就是 #1111 那句 reading 'cwd'）", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piweb-bridge-noctx-"));
		try {
			const spawned: { cwd: string }[] = [];
			const tool = spawnTool(dir, spawned);
			const res = (await tool.execute(
				"call-noctx",
				{ action: "spawn", prompt: "只回答 ok", type: "general" } as never,
				undefined,
				undefined,
				undefined as never,
			)) as { content: Array<{ text?: string }> };
			// 派单失败会以工具回执（而不是抛错）回到模型：回执里必须看得到那句 cwd 崩溃。
			expect(res.content.map((c) => c.text ?? "").join("\n")).toContain("cwd");
			expect(spawned).toHaveLength(0);
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	});

	it("通用引擎的两条桥调用点都走 bridgeToolContext（守卫：不许传回 undefined）", () => {
		const src = readFileSync(join(__dirname, "../..", "server/universal/universal-session.ts"), "utf8");
		expect(src.match(/bridgeToolContext\(/g)?.length).toBe(2);
		expect(src).not.toMatch(/signal(?: as any)?,\s*undefined as any,\s*undefined as any/);
	});
});
