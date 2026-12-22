import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { refreshSessions } from "./frame.js";
import type { TransportPort } from "../../contracts/ports.js";
import type { ServerMessage } from "../../../../../shared/protocol.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function writePiTranscript(file: string, id: string, text: string): void {
	const header = {
		type: "session",
		id,
		cwd: "/proj",
		version: 2,
		timestamp: new Date(1_700_000_000_000).toISOString(),
	};
	const message = {
		type: "message",
		id: `m-${id}`,
		parentId: id,
		timestamp: new Date(1_700_000_001_000).toISOString(),
		message: { role: "user", content: [{ type: "text", text }], timestamp: 1_700_000_001_000 },
	};
	writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`, "utf8");
}

function transportOf(opts: { closed?: boolean } = {}) {
	const sent: ServerMessage[] = [];
	const transport = {
		isClosed: () => opts.closed === true,
		send: (m: ServerMessage) => {
			sent.push(m);
		},
	} as unknown as TransportPort;
	return { transport, sent };
}

describe("refreshSessions（不再发旧 sessions 帧）", () => {
	it("扫描有效时 sent=true 但一条 frames 都不发；hasMore 仍按 limit 算出", async () => {
		const root = makeTempDir("keel-frame-");
		writePiTranscript(join(root, "2026-12-22_a.jsonl"), "11111111-1111-4111-8111-111111111111", "旧");
		writePiTranscript(join(root, "2026-12-22_b.jsonl"), "22222222-2222-4222-8222-222222222222", "新");
		const { transport, sent } = transportOf();
		const result = await refreshSessions({ root, cwd: "/proj", transport, limit: 1 });
		expect(result.sent).toBe(true);
		expect(result.skipped).toBe(false);
		expect(result.entries).toHaveLength(1);
		expect(result.hasMore).toBe(true);
		expect(sent).toEqual([]);
	});

	it("目录读不到 / 通道关闭 / 被更新扫描顶掉：sent=false", async () => {
		const root = makeTempDir("keel-frame-");
		const missing = join(root, "missing");
		expect((await refreshSessions({ root: missing, cwd: "/proj", transport: transportOf().transport })).sent).toBe(
			false,
		);
		const closed = transportOf({ closed: true });
		expect((await refreshSessions({ root, cwd: "/proj", transport: closed.transport })).sent).toBe(false);
		const stale = transportOf();
		expect(
			(await refreshSessions({ root, cwd: "/proj", transport: stale.transport, isCurrent: () => false })).sent,
		).toBe(false);
		expect(stale.sent).toEqual([]);
	});
});

describe("refreshSessions（空目录是权威答案）", () => {
	it("空目录：skipped=false、sent=true、entries=[]", async () => {
		const root = makeTempDir("keel-frame-");
		mkdirSync(root, { recursive: true });
		const { transport, sent } = transportOf();
		const result = await refreshSessions({ root, cwd: "/proj", transport });
		expect(result.skipped).toBe(false);
		expect(result.sent).toBe(true);
		expect(result.entries).toEqual([]);
		expect(sent).toEqual([]);
	});
});
