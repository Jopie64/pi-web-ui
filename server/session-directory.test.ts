import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionDirectory, type HistoryRootResolver } from "./session-directory.js";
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
