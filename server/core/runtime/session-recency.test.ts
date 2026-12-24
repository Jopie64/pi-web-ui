import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClientStateStore } from "../../client-state.js";
import { SessionListDiskIndex } from "../../session-list-index.js";
import { scanSessionListInfo } from "./session-list-scan.js";
import { discoverRecentProjectsFromDisk } from "./session-parser.js";

const scratchDirs: string[] = [];

function scratch(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratchDirs.push(dir);
	return dir;
}

function jsonl(rows: unknown[]): string {
	return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

afterEach(() => {
	for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("session recency metadata", () => {
	it("tracks the user timestamp on the long-message fast path", async () => {
		const dir = scratch("keel-recency-scan-");
		const file = join(dir, "session.jsonl");
		const day1 = Date.parse("2026-12-16T08:00:00.000Z");
		const userTime = Date.parse("2026-12-21T07:30:00.000Z");
		const assistantTime = Date.parse("2026-12-21T07:31:00.000Z");
		writeFileSync(
			file,
			jsonl([
				{ type: "session", id: "s1", cwd: dir, timestamp: new Date(day1).toISOString() },
				{
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: new Date(day1).toISOString(),
					message: { role: "user", content: "Initial short message", timestamp: day1 },
				},
				{
					type: "message",
					id: "m2",
					parentId: "m1",
					timestamp: new Date(userTime).toISOString(),
					message: { role: "user", content: `Long prompt: ${"x".repeat(1200)}`, timestamp: userTime },
				},
				{
					type: "message",
					id: "m3",
					parentId: "m2",
					timestamp: new Date(assistantTime).toISOString(),
					message: { role: "assistant", content: "a".repeat(800), timestamp: assistantTime },
				},
			]),
		);

		const scanned = await scanSessionListInfo(file, assistantTime);
		expect(scanned?.info?.messageCount).toBe(3);
		expect(scanned?.info?.editedAt).toBe(userTime);
		expect(scanned?.info?.modified.getTime()).toBe(assistantTime);
	});

	it("backfills stale project recency from real chats without promoting blank sessions", async () => {
		const dir = scratch("keel-recency-discovery-");
		const sessionsRoot = join(dir, "sessions");
		const projectA = join(dir, "project-a");
		const projectB = join(dir, "project-b");
		mkdirSync(join(sessionsRoot, "a"), { recursive: true });
		mkdirSync(join(sessionsRoot, "b"), { recursive: true });
		mkdirSync(projectA);
		mkdirSync(projectB);
		const day1 = Date.parse("2026-12-15T10:00:00.000Z");
		const day3 = Date.parse("2026-12-18T10:00:00.000Z");
		const day5 = Date.parse("2026-12-20T10:00:00.000Z");
		const day6 = Date.parse("2026-12-21T10:00:00.000Z");

		const fileA = join(sessionsRoot, "a", "chat.jsonl");
		writeFileSync(
			fileA,
			jsonl([
				{ type: "session", id: "a1", cwd: projectA, timestamp: new Date(day1).toISOString() },
				{
					type: "message",
					id: "a2",
					timestamp: new Date(day5).toISOString(),
					message: { role: "user", content: "p".repeat(900), timestamp: day5 },
				},
			]),
		);
		utimesSync(fileA, new Date(day5), new Date(day5));
		const fileB = join(sessionsRoot, "b", "blank.jsonl");
		writeFileSync(
			fileB,
			jsonl([{ type: "session", id: "b1", cwd: projectB, timestamp: new Date(day6).toISOString() }]),
		);
		utimesSync(fileB, new Date(day6), new Date(day6));

		const stateFile = join(dir, "client-state.json");
		writeFileSync(
			stateFile,
			JSON.stringify({
				__settings__: {
					projects: [
						{ path: projectB, lastUsed: day3 },
						{ path: projectA, lastUsed: day1 },
					],
				},
			}),
		);
		const store = new ClientStateStore(stateFile);
		store.mergeDiscoveredProjects(await discoverRecentProjectsFromDisk([sessionsRoot]));

		expect(await store.getRecentProjects("client-1")).toEqual([
			{ path: projectA, lastUsed: day5 },
			{ path: projectB, lastUsed: day3 },
		]);
		const persisted = JSON.parse(readFileSync(stateFile, "utf8"));
		for (const project of persisted.__settings__.projects) expect(project).not.toHaveProperty("hasRealChat");
	});

	it("invalidates version-1 disk indexes that lack long-message user timestamps", async () => {
		const dir = scratch("keel-recency-index-");
		const projectDir = join(dir, "project");
		mkdirSync(projectDir);
		const index = SessionListDiskIndex.open(dir, projectDir);
		expect(index).toBeDefined();
		const indexFile = (index as unknown as { file: string }).file;
		mkdirSync(dirname(indexFile), { recursive: true });
		const sessionFile = join(projectDir, "session.jsonl");
		writeFileSync(
			indexFile,
			JSON.stringify({
				v: 1,
				entries: {
					[sessionFile]: {
						mtime: 1000,
						size: 500,
						state: {
							offset: 500,
							headSig: "head",
							tailSig: "tail",
							id: "s1",
							cwd: projectDir,
							headerTime: 1000,
							firstMessage: "hello",
							messageCount: 2,
							lastActivityTime: 2000,
						},
					},
				},
			}),
		);

		await index!.ensureLoaded();
		expect(index!.lookup({ path: sessionFile, mtime: 1000, size: 500 })).toBeUndefined();
	});
});

describe("PI runtime recency wiring", () => {
	it("promotes a conversation project at turn start and broadcasts the new order", () => {
		const source = readFileSync(new URL("./app/client-assembly.ts", import.meta.url), "utf8");
		const start = source.indexOf("onStreamingChanged:");
		const end = source.indexOf("onTurnSettled:", start);
		const hook = source.slice(start, end);
		expect(start).toBeGreaterThan(-1);
		expect(end).toBeGreaterThan(start);
		expect(hook).toMatch(/stateStore\.remember\(runtime\.clientId,\s*conv\.meta\.cwd\)/);
		expect(hook).toContain("pushProjects");
	});

	it("registers workspace switches without promoting passive browsing", () => {
		const source = readFileSync(new URL("./app/host-faces.ts", import.meta.url), "utf8");
		expect(source).toMatch(/stateStore\.remember\(runtime\.clientId,\s*nextCwd,\s*\{\s*promote:\s*false\s*\}/);
	});
});
