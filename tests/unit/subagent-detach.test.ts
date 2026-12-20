import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { detachSubagent, type DetachSubagentDeps } from "../../server/core/runtime/app/subagent-detach.js";
import { scanSessionListInfo } from "../../server/core/runtime/session-list-scan.js";
import {
	SUBAGENT_CHILD_CUSTOM_TYPE,
	appendSubagentCustomEntry,
	createSubagentChildRecord,
	createSubagentLink,
	readSubagentLinkFromFile,
} from "../../server/core/runtime/subagent-link.js";
import { getSubagentLedger, resetSubagentLedgersForTests } from "../../server/core/runtime/subagent-ledger.js";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
	resetSubagentLedgersForTests();
});

const parentUuid = "11111111-0000-7000-8000-000000000001";
const childUuid = "22222222-0000-7000-8000-000000000002";
const iso = () => new Date().toISOString();

async function setup() {
	const dir = await mkdtemp(join(tmpdir(), "keel-detach-"));
	dirs.push(dir);
	const parentFile = join(dir, `2026-12-20T00-00-00-000Z_${parentUuid}.jsonl`);
	const childFile = join(dir, `2026-12-20T00-01-00-000Z_${childUuid}.jsonl`);
	const runId = "sa-detach0001";
	await writeFile(
		parentFile,
		[
			JSON.stringify({ type: "session", id: parentUuid, cwd: dir, version: 3, timestamp: iso() }),
			JSON.stringify({ type: "message", id: "m1", timestamp: iso(), message: { role: "user", content: "hi" } }),
		].join("\n") + "\n",
		"utf8",
	);
	// parent registry row (what spawn writes)
	appendSubagentCustomEntry(
		parentFile,
		SUBAGENT_CHILD_CUSTOM_TYPE,
		createSubagentChildRecord({ childSessionFile: childFile, childSessionId: childUuid, runId, createdAt: 1 }),
	);
	// child link in the middle of a large transcript
	await writeFile(
		childFile,
		[
			JSON.stringify({ type: "session", id: childUuid, cwd: dir, version: 3, timestamp: iso() }),
			JSON.stringify({
				type: "message",
				id: "c1",
				timestamp: iso(),
				message: { role: "user", content: "x".repeat(300_000) },
			}),
			JSON.stringify({
				type: "custom",
				customType: "keel/subagent-link",
				data: createSubagentLink({ parentSessionFile: parentFile, parentSessionId: parentUuid, runId, depth: 1 }),
				id: "lnk1",
				parentId: "c1",
				timestamp: iso(),
			}),
			JSON.stringify({
				type: "message",
				id: "c2",
				parentId: "lnk1",
				timestamp: iso(),
				message: { role: "assistant", content: "done" },
			}),
		].join("\n") + "\n",
		"utf8",
	);
	const runsDir = join(dir, "subagent-runs", runId);
	await mkdir(runsDir, { recursive: true });
	await writeFile(
		join(runsDir, "status.json"),
		JSON.stringify({
			runId,
			parentRunId: "parent-id",
			parentSessionFile: parentFile,
			cwd: dir,
			type: "general",
			title: "child",
			prompt: "do",
			state: "done",
			bootId: "old-boot",
			persisted: true,
			sessionFile: childFile,
			createdAt: 100,
			updatedAt: 100,
			finishedAt: 200,
		}),
		"utf8",
	);
	resetSubagentLedgersForTests();
	const parentConv = {
		id: "parent-id",
		phase: "idle",
		meta: {
			id: "parent-id",
			clientId: "c",
			kind: "user",
			title: "parent",
			cwd: dir,
			createdAt: 1,
			lastActiveAt: 1,
			sessionFile: parentFile,
		},
	};
	const childConv = {
		id: "child-id",
		phase: "idle",
		meta: {
			id: "child-id",
			clientId: "c",
			kind: "child",
			title: "child",
			cwd: dir,
			createdAt: 1,
			lastActiveAt: 1,
			parentId: "parent-id",
			sessionFile: childFile,
		},
	};
	const notices: { level: string; text: string }[] = [];
	const calls = { refresh: 0, push: 0, flush: 0 };
	const deps = {
		registry: {
			get: (id: string) => (id === "child-id" ? childConv : id === "parent-id" ? parentConv : undefined),
			list: () => [parentConv, childConv],
		},
		transport: () => ({
			isClosed: () => false,
			send: (m: { level: string; text: string }) => notices.push(m),
		}),
		dataDir: () => dir,
		now: () => 1000,
		isBackgroundActive: () => false,
		flushSnapshot: () => calls.flush++,
		refreshSessions: async () => calls.refresh++,
		pushConversations: () => calls.push++,
	};
	return { dir, parentFile, childFile, runId, runsDir, parentConv, childConv, notices, calls, deps };
}

describe("detachSubagent", () => {
	it("detaches from transcript, parent registry, ledger and memory; rescans drop both edges", async () => {
		const env = await setup();
		const childScan = await scanSessionListInfo(env.childFile, statSync(env.childFile).mtimeMs);
		expect(childScan?.info?.subagentParentSessionId).toBe(parentUuid);
		const parentScan = await scanSessionListInfo(env.parentFile, statSync(env.parentFile).mtimeMs);
		expect(parentScan?.info?.subagentChildCount).toBe(1);

		const res = await detachSubagent(env.deps as unknown as DetachSubagentDeps, { path: env.childFile });
		expect(res.ok).toBe(true);
		expect(env.childConv.meta.parentId).toBeUndefined();
		expect(env.childConv.meta.kind).toBe("user");
		expect(readSubagentLinkFromFile(env.childFile)).toBeUndefined();
		expect(env.notices.some((n) => n.level === "info" && /脱离父子关系/.test(n.text))).toBe(true);
		expect(env.calls.refresh).toBe(1);
		expect(env.calls.push).toBeGreaterThanOrEqual(1);

		// entry tree: unlink line carries id/parentId/timestamp
		const childLines = (await readFile(env.childFile, "utf8"))
			.trim()
			.split("\n")
			.map(
				(l) =>
					JSON.parse(l) as { type?: string; customType?: string; id?: string; parentId?: string; timestamp?: string },
			);
		const unlink = childLines[childLines.length - 1]!;
		expect(unlink.customType).toBe("keel/subagent-unlink");
		expect(unlink.parentId).toBe("c2");
		expect(unlink.id).toBeTruthy();
		expect(unlink.timestamp).toBeTruthy();
		// parent tombstone
		const parentLines = (await readFile(env.parentFile, "utf8"))
			.trim()
			.split("\n")
			.map(
				(l) =>
					JSON.parse(l) as {
						type?: string;
						customType?: string;
						data?: { removed?: boolean; childSessionFile?: string };
					},
			);
		const tomb = parentLines.filter((l) => l.customType === "keel/subagent-child").at(-1);
		expect(tomb?.data?.removed).toBe(true);
		expect(tomb?.data?.childSessionFile).toBe(env.childFile);

		// rescans clear both counts
		const childScan2 = await scanSessionListInfo(env.childFile, statSync(env.childFile).mtimeMs, childScan?.state);
		expect(childScan2?.info?.subagentParentSessionId).toBeUndefined();
		const parentScan2 = await scanSessionListInfo(env.parentFile, statSync(env.parentFile).mtimeMs, parentScan?.state);
		expect(parentScan2?.info?.subagentChildCount).toBeUndefined();

		// ledger parent fields cleared
		const ledger = getSubagentLedger(env.dir);
		await ledger.ready();
		await ledger.flush();
		const status = JSON.parse(await readFile(join(env.runsDir, "status.json"), "utf8")) as {
			parentRunId?: string;
			parentSessionFile?: string;
		};
		expect(status.parentSessionFile).toBeUndefined();
		expect(status.parentRunId).toBe("");
	});

	it("rejects running children without writing unlink", async () => {
		const env = await setup();
		env.childConv.phase = "running";
		const res = await detachSubagent(env.deps as unknown as DetachSubagentDeps, { id: "child-id" });
		expect(res).toEqual({ ok: false, reason: "running" });
		expect(readSubagentLinkFromFile(env.childFile)?.parentSessionId).toBe(parentUuid);
	});

	it("returns not_subagent for ordinary sessions", async () => {
		const env = await setup();
		await writeFile(
			env.childFile,
			`${JSON.stringify({ type: "session", id: childUuid, cwd: env.dir, version: 3, timestamp: iso() })}\n`,
			"utf8",
		);
		const res = await detachSubagent(env.deps as unknown as DetachSubagentDeps, { path: env.childFile });
		expect(res).toEqual({ ok: false, reason: "not_subagent" });
	});
});
