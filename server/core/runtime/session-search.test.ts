import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findSessionFileBySessionId } from "./session-search.js";

const dirs: string[] = [];
afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("findSessionFileBySessionId", () => {
	it("按 session uuid 在 sessions/<hash>/ 下找到转录文件", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "keel-sess-"));
		dirs.push(agentDir);
		const bucket = join(agentDir, "sessions", "--repo--app--");
		mkdirSync(bucket, { recursive: true });
		const uuid = "11111111-2222-3333-4444-555555555555";
		const file = join(bucket, `2026-12-24T00-00-00_${uuid}.jsonl`);
		writeFileSync(file, '{"type":"session","cwd":"/repo/app"}\n', "utf8");

		expect(await findSessionFileBySessionId(uuid, agentDir)).toBe(file);
		expect(await findSessionFileBySessionId(uuid.toUpperCase(), agentDir)).toBe(file);
	});

	it("不是 uuid 的 id 直接返回 undefined（不扫盘）", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "keel-sess-"));
		dirs.push(agentDir);
		expect(await findSessionFileBySessionId("c-1", agentDir)).toBeUndefined();
	});

	it("找不到时返回 undefined", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "keel-sess-"));
		dirs.push(agentDir);
		expect(await findSessionFileBySessionId("11111111-2222-3333-4444-555555555555", agentDir)).toBeUndefined();
	});
});
