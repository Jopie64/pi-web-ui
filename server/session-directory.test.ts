import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	mergeSessionSearchResults,
	SessionDirectory,
	SessionFrameView,
	type HistoryRootResolver,
} from "./session-directory.js";
import type {
	ConversationSummary,
	ProjectSummary,
	SessionRow,
	SessionSearchResult,
	SessionSummary,
} from "../shared/protocol.js";
import { UniversalSessionStore } from "./universal/session-store.js";
import type { UniversalConversation } from "./universal/universal-types.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function conv(id: string, over: Partial<UniversalConversation> = {}): UniversalConversation {
	return {
		engine: "claude",
		cwd: "/repo/app",
		id,
		title: `会话 ${id}`,
		createdAt: 1_000,
		updatedAt: 2_000,
		messages: [{ id: `m-${id}`, role: "user", content: [{ type: "text", text: "你好" }] }],
		...over,
	};
}

/** 写一份 pi 转录（`.jsonl`）：header + 一条 user 消息。 */
function writePiTranscript(file: string, id: string, cwd: string, text: string, ts = 1_700_000_000_000): void {
	const header = {
		type: "session",
		id,
		cwd,
		version: 2,
		timestamp: new Date(ts).toISOString(),
	};
	const message = {
		type: "message",
		id: `m-${id}`,
		parentId: header.id,
		timestamp: new Date(ts + 1).toISOString(),
		message: { role: "user", content: [{ type: "text", text }], timestamp: ts + 1 },
	};
	writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`, "utf8");
}

describe("SessionDirectory（跨引擎冷启动目录，无落盘 index.json）", () => {
	function setup() {
		const dataDir = makeTempDir("keel-dir-data-");
		const agentDir = makeTempDir("keel-dir-agent-");
		const piDirA = join(agentDir, "sessions", "proj-a");
		const piDirB = join(agentDir, "sessions", "proj-b");
		mkdirSync(piDirA, { recursive: true });
		mkdirSync(piDirB, { recursive: true });
		const roots: HistoryRootResolver = {
			resolveFor: (cwd) => {
				const key = cwd.toLowerCase();
				if (key === "/repo/app") return { root: piDirA };
				if (key === "/repo/other") return { root: piDirB };
				return {};
			},
		};
		const directory = new SessionDirectory({
			dataDir,
			agentDir,
			engines: ["claude"],
			historyRoots: roots,
		});
		return { dataDir, agentDir, piDirA, piDirB, directory };
	}

	it("冷启动同时列出通用引擎与 pi 的磁盘会话（不依赖 index.json）", async () => {
		const { dataDir, piDirA, directory } = setup();
		const store = new UniversalSessionStore(dataDir, "claude");
		await store.saveConversation("/repo/app", conv("uconv-1", { updatedAt: 5_000 }));
		await store.saveConversation("/repo/other", conv("uconv-other", { cwd: "/repo/other" }));
		const piId = "11111111-1111-4111-8111-111111111111";
		writePiTranscript(join(piDirA, `2026-12-22T00-00-00_${piId}.jsonl`), piId, "/repo/app", "帮我修登录");

		const { sessions, hasMore } = await directory.listSessions("/repo/app");
		expect(hasMore).toBe(false);
		expect(sessions.map((s) => `${s.engine}:${s.sessionId}`).sort()).toEqual([`claude:uconv-1`, `pi:${piId}`].sort());
		// 别的项目的会话不会串进来
		expect(sessions.some((s) => s.sessionId === "uconv-other")).toBe(false);
	});

	it("置顶优先、其次最近活动；limit 截断时 hasMore 为真", async () => {
		const { dataDir, piDirA, directory } = setup();
		const store = new UniversalSessionStore(dataDir, "claude");
		await store.saveConversation("/repo/app", conv("uconv-old", { updatedAt: 1_000 }));
		await store.saveConversation("/repo/app", conv("uconv-new", { updatedAt: 3_000 }));
		await store.saveConversation("/repo/app", conv("uconv-pin", { updatedAt: 500, pinned: true }));
		const piId = "22222222-2222-4222-8222-222222222222";
		writePiTranscript(
			join(piDirA, `2026-12-22T00-00-00_${piId}.jsonl`),
			piId,
			"/repo/app",
			"pi 会话",
			1_700_000_000_000,
		);

		const all = await directory.listSessions("/repo/app");
		expect(all.sessions[0]?.sessionId).toBe("uconv-pin");
		const limited = await directory.listSessions("/repo/app", 2);
		expect(limited.sessions).toHaveLength(2);
		expect(limited.hasMore).toBe(true);
	});

	it("跨引擎检索：通用引擎与 pi 的元数据命中都返回", async () => {
		const { dataDir, piDirA, directory } = setup();
		const store = new UniversalSessionStore(dataDir, "claude");
		await store.saveConversation("/repo/app", conv("uconv-1", { title: "修复登录页" }));
		const piId = "33333333-3333-4333-8333-333333333333";
		writePiTranscript(join(piDirA, `2026-12-22T00-00-00_${piId}.jsonl`), piId, "/repo/app", "修复登录页的问题");

		const hits = await directory.searchSessions("登录页");
		expect(hits.map((h) => h.engine).sort()).toEqual(["claude", "pi"]);
	});

	it("resolveEngine：通用引擎会话 id 与 pi 转录路径/uuid 都能定位引擎", async () => {
		const { dataDir, piDirA, directory } = setup();
		const store = new UniversalSessionStore(dataDir, "claude");
		await store.saveConversation("/repo/app", conv("uconv-1"));
		const piId = "44444444-4444-4444-8444-444444444444";
		const piFile = join(piDirA, `2026-12-22T00-00-00_${piId}.jsonl`);
		writePiTranscript(piFile, piId, "/repo/app", "你好");

		expect(directory.resolveEngine("uconv-1")).toBe("claude");
		expect(directory.resolveEngine(piFile)).toBe("pi");
		expect(directory.resolveEngine("", piId)).toBe("pi");
		expect(directory.resolveEngine("uconv-missing")).toBeUndefined();
	});

	it("knownEnginesForProject：哪些引擎在这个项目下有历史会话", async () => {
		const { dataDir, piDirA, directory } = setup();
		const store = new UniversalSessionStore(dataDir, "claude");
		await store.saveConversation("/repo/app", conv("uconv-1"));
		writePiTranscript(
			join(piDirA, "2026-12-22T00-00-00_55555555-5555-4555-8555-555555555555.jsonl"),
			"55555555-5555-4555-8555-555555555555",
			"/repo/app",
			"你好",
		);
		const engines = await directory.knownEnginesForProject("/repo/app");
		expect(engines.sort()).toEqual(["claude", "pi"]);
		expect(await directory.knownEnginesForProject("/repo/none")).toEqual([]);
	});

	it("运行态只放内存：大小写不敏感地按 id / sessionId 找到正在跑的对话", () => {
		const { directory } = setup();
		directory.noteConversations("claude", [
			{
				id: "UConv-XYZ",
				title: "Test",
				cwd: "/repo/app",
				messageCount: 1,
				isStreaming: true,
				isSubagent: false,
				sessionId: "UConv-XYZ",
			},
		]);
		expect(directory.findRunningConversation("uconv-xyz", "claude")?.conv.id).toBe("UConv-XYZ");
		expect(directory.findRunningConversation("uconv-xyz", "codex")).toBeUndefined();
	});
});

describe("SessionFrameView（会话帧聚合：原 merge* + broker 帧缓存）", () => {
	const convo = (id: string, over: Partial<ConversationSummary> = {}): ConversationSummary => ({
		id,
		title: id,
		cwd: "/repo/app",
		messageCount: 1,
		isStreaming: false,
		isSubagent: false,
		...over,
	});
	const summary = (path: string, over: Partial<SessionSummary> = {}): SessionSummary => ({
		path,
		firstMessage: path,
		messageCount: 1,
		modified: 1_000,
		...over,
	});

	it("conversations：跨引擎合并 + 置顶优先 + elsewhere 汇总 + activeId 跟随当前引擎", () => {
		const view = new SessionFrameView(["pi", "claude"]);
		view.recordConversations("pi", {
			conversations: [convo("a", { modified: 3_000 }), convo("b", { modified: 100, pinned: true })],
			activeId: "a",
			elsewhere: [{ id: "x", engine: "pi", cwd: "/repo/app", owner: "other" } as never],
		});
		view.recordConversations("claude", {
			conversations: [convo("c", { modified: 2_000, engine: "claude" })],
			activeId: "c",
		});
		const plain = view.mergedConversations({ activeEngine: "claude", cliOverlay: false });
		expect(plain.conversations.map((c) => c.id)).toEqual(["b", "a", "c"]);
		expect(plain.elsewhere).toHaveLength(1);
		expect(plain.activeId).toBe("c");
		const overlay = view.mergedConversations({ activeEngine: "claude", cliOverlay: true });
		expect(overlay.activeId).toBe("a");
	});

	it("projects：同路径合并且取最近 lastUsed 与已有名称/沙盒；rename / remove 同步各引擎", () => {
		const view = new SessionFrameView(["pi", "claude"]);
		const p = (path: string, over: Partial<ProjectSummary> = {}): ProjectSummary => ({
			path,
			lastUsed: 1_000,
			...over,
		});
		view.recordProjects("pi", [p("/repo/app", { lastUsed: 5_000, name: "应用" })]);
		view.recordProjects("claude", [
			p("/repo/app", {
				lastUsed: 9_000,
				sandbox: { id: "s", name: "s", path: "/tmp/s", ephemeral: false, createdAt: 0 },
			}),
			p("/repo/b", { lastUsed: 2_000 }),
		]);
		const merged = view.mergedProjects();
		expect(merged.map((x) => x.path)).toEqual(["/repo/app", "/repo/b"]);
		expect(merged[0]?.lastUsed).toBe(9_000);
		expect(merged[0]?.name).toBe("应用");
		expect(merged[0]?.sandbox?.id).toBe("s");

		view.renameProject("/repo/b", "B 项目");
		expect(view.mergedProjects().find((x) => x.path === "/repo/b")?.name).toBe("B 项目");
		view.removeProject("/repo/b");
		expect(view.mergedProjects().map((x) => x.path)).toEqual(["/repo/app"]);
	});

	it("sessions：按项目合并各引擎列表（置顶优先、最近活动降序、hasMore 取或）", () => {
		const view = new SessionFrameView(["pi", "claude"]);
		view.recordSessions("pi", "/repo/app", "/repo/app", [summary("/s/pi-old.jsonl", { modified: 1_000 })], undefined);
		view.recordSessions(
			"claude",
			"/repo/app",
			"/repo/app",
			[summary("uconv-1", { modified: 3_000 }), summary("uconv-pin", { modified: 500, pinned: true })],
			true,
		);
		const merged = view.mergedSessions("/repo/app", "/repo/app");
		expect(merged.sessions.map((s) => s.path)).toEqual(["uconv-pin", "uconv-1", "/s/pi-old.jsonl"]);
		expect(merged.hasMore).toBe(true);
		expect(view.hasSessionsForCwd("/repo/app")).toBe(true);
	});

	it("sessions：session_patched 更新那一行，没有就补一条；prune / clearProjectSessions 生效", () => {
		const view = new SessionFrameView(["pi", "claude"]);
		view.recordSessions("pi", "/repo/app", "/repo/app", [summary("/s/a.jsonl", { name: "旧名" })], undefined);
		view.patchSession("pi", "/repo/app", { path: "/s/a.jsonl", name: "新名", pinned: true });
		expect(view.mergedSessions("/repo/app").sessions[0]).toMatchObject({ name: "新名", pinned: true });

		view.patchSession("pi", "/repo/app", { path: "/s/b.jsonl", session: summary("/s/b.jsonl", { engine: "pi" }) });
		expect(view.mergedSessions("/repo/app").sessions.map((s) => s.path)).toContain("/s/b.jsonl");

		view.pruneSessionPath("/s/a.jsonl", "pi");
		expect(view.mergedSessions("/repo/app").sessions.map((s) => s.path)).toEqual(["/s/b.jsonl"]);

		view.clearProjectSessions("/repo/app");
		expect(view.mergedSessions("/repo/app").sessions).toEqual([]);
		expect(view.hasSessionsForCwd("/repo/app")).toBe(true);
	});

	it("mergeSessionSearchResults：按引擎+路径去重、带锚点的胜出、按最近活动降序", () => {
		const r = (path: string, over: Partial<SessionSearchResult> = {}): SessionSearchResult => ({
			path,
			sessionId: path,
			firstMessage: path,
			messageCount: 1,
			modified: 1_000,
			anchors: [],
			...over,
		});
		const merged = mergeSessionSearchResults(
			[
				r("/s/a.jsonl", { modified: 1_000, anchors: [{ role: "user", timestamp: 1 }] }),
				r("uconv-1", { engine: "claude" }),
			],
			[r("/s/a.jsonl", { modified: 1_000 }), r("uconv-2", { engine: "claude", modified: 5_000 })],
			"pi",
		);
		expect(merged.map((x) => x.path)).toEqual(["uconv-2", "/s/a.jsonl", "uconv-1"]);
		expect(merged.find((x) => x.path === "/s/a.jsonl")?.anchors).toHaveLength(1);
	});
});

describe("SessionFrameView · 会话行（session_rows 跨引擎聚合）", () => {
	const row = (engine: "pi" | "codex", id: string, over: Partial<SessionRow> = {}): SessionRow => ({
		key: { engine, id },
		project: "/repo/app",
		title: id,
		displayName: id,
		firstMessage: id,
		messageCount: 1,
		modified: 1_000,
		pinned: false,
		persisted: true,
		resident: false,
		activity: {},
		...over,
	});

	it("按项目合并各引擎的行帧：去重、置顶优先、创作时间降序，hasMore 取或", () => {
		const view = new SessionFrameView(["pi", "codex"]);
		view.recordSessionRows(
			"pi",
			"/repo/app",
			[row("pi", "p1", { editedAt: 5_000 }), row("pi", "p2", { pinned: true, editedAt: 1 })],
			false,
		);
		view.recordSessionRows("codex", "/repo/app", [row("codex", "c1", { editedAt: 7_000 }), row("codex", "p1")], true);
		const merged = view.mergedSessionRows("/repo/app/");
		expect(merged?.rows.map((r) => `${r.key.engine}:${r.key.id}`)).toEqual(["pi:p2", "codex:c1", "pi:p1", "codex:p1"]);
		expect(merged?.hasMore).toBe(true);
		// 再发一帧没有 hasMore 的 pi 帧：codex 的 hasMore 仍在
		view.recordSessionRows("pi", "/repo/app", [row("pi", "p1")], undefined);
		expect(view.mergedSessionRows("/repo/app")?.hasMore).toBe(true);
		view.recordSessionRows("codex", "/repo/app", [row("codex", "c1")], undefined);
		expect(view.mergedSessionRows("/repo/app")?.hasMore).toBeUndefined();
	});

	it("pruneSessionRows 按转录地址 / 会话 id 摘行并返回受影响项目；clearProjectSessionRows 清空", () => {
		const view = new SessionFrameView(["pi", "codex"]);
		view.recordSessionRows("pi", "/p1", [
			row("pi", "p1", { address: "/s/a.jsonl" }),
			row("pi", "p2", { address: "/s/b.jsonl" }),
		]);
		view.recordSessionRows("codex", "/p2", [row("codex", "conv-9")]);

		expect(view.pruneSessionRows("/s/a.jsonl", "pi")).toEqual(["/p1"]);
		expect(view.mergedSessionRows("/p1")?.rows.map((r) => r.key.id)).toEqual(["p2"]);
		expect(view.pruneSessionRows("conv-9", "codex")).toEqual(["/p2"]);
		expect(view.mergedSessionRows("/p2")?.rows).toEqual([]);

		view.clearProjectSessionRows("/p1");
		expect(view.mergedSessionRows("/p1")).toBeUndefined();
	});

	it("行帧同时带跨引擎 elsewhere（打引擎标）与 activeId（CLI 覆盖期取 pi）", () => {
		const view = new SessionFrameView(["pi", "codex"]);
		const w = (owner: string) => ({ owner, convId: owner }) as never;
		view.recordSessionRows("pi", "/repo/app", [row("pi", "p1")], undefined, {
			elsewhere: [w("o1")],
			activeId: "c-1",
		});
		view.recordSessionRows("codex", "/repo/app", [row("codex", "c1")], undefined, {
			elsewhere: [w("o2")],
			activeId: "conv-2",
		});
		const plain = view.mergedSessionRows("/repo/app", { activeEngine: "codex", cliOverlay: false })!;
		expect(plain.activeId).toBe("conv-2");
		expect((plain.elsewhere as Array<{ owner: string; engine?: string }>).map((x) => `${x.engine}:${x.owner}`)).toEqual(
			["pi:o1", "codex:o2"],
		);
		const overlay = view.mergedSessionRows("/repo/app", { activeEngine: "codex", cliOverlay: true })!;
		expect(overlay.activeId).toBe("c-1");
		// 无 overlay 参数（旧调用口径）时 activeId 为空、elsewhere 仍合并
		expect(view.mergedSessionRows("/repo/app")?.activeId).toBe("");
	});

	it("clear 清掉行帧缓存", () => {
		const view = new SessionFrameView(["pi"]);
		view.recordSessionRows("pi", "/p1", [row("pi", "p1")]);
		view.clear();
		expect(view.mergedSessionRows("/p1")).toBeUndefined();
	});
});
