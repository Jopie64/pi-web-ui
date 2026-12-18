import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	findObservationObject,
	makeObsRecallTool,
	objectsDirOfSessionFile,
	sliceUtf8,
} from "../../server/obs-recall-tool.js";

const root = mkdtempSync(join(tmpdir(), "obs-recall-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const SID = "01a23b55-5b5c-774f-b0fd-90a9006e3095";

function seedProject(project: string, sid: string, id: string, content: string): { sessionFile: string; file: string } {
	const projectDir = join(root, project);
	mkdirSync(projectDir, { recursive: true });
	const objectsDir = join(projectDir, "sol-pi", sid, "observation-pack", "objects");
	mkdirSync(objectsDir, { recursive: true });
	const file = join(objectsDir, `${id}.txt`);
	writeFileSync(file, content);
	const sessionFile = join(projectDir, `2026-12-03T09-56-19-420Z_${sid}.jsonl`);
	return { sessionFile, file };
}

type ToolResult = { content: Array<{ type: string; text: string }>; details: Record<string, unknown> };

async function run(tool: unknown, params: unknown): Promise<ToolResult> {
	const exec = (tool as { execute: (id: string, p: unknown, s: AbortSignal) => Promise<unknown> }).execute;
	return (await exec("call-1", params, new AbortController().signal)) as ToolResult;
}

describe("obs_recall 定位", () => {
	it("会话转录路径能推出 objects 目录", () => {
		const sessionFile = join(root, "--p--", `2026-12-03T09-56-19-420Z_${SID}.jsonl`);
		expect(objectsDirOfSessionFile(sessionFile)).toBe(
			join(root, "--p--", "sol-pi", SID, "observation-pack", "objects"),
		);
		expect(objectsDirOfSessionFile(join(root, "--p--", "no-underscore.jsonl"))).toBeUndefined();
	});

	it("先走当前会话的快路径", () => {
		const id = "obs_fastpath0001";
		const { sessionFile, file } = seedProject("--fast--", SID, id, "hello");
		expect(findObservationObject({ sessionsDir: root, sessionFile: () => sessionFile }, id)).toBe(file);
	});

	it("本会话没有时退到跨项目扫描", () => {
		const id = "obs_fallback0002";
		const { file } = seedProject("--other--", "sid-other", id, "fallback");
		expect(findObservationObject({ sessionsDir: root }, id)).toBe(file);
	});

	it("不存在的 id 返回 undefined（不抛）", () => {
		expect(findObservationObject({ sessionsDir: root }, "obs_missing9999")).toBeUndefined();
	});
});

describe("sliceUtf8", () => {
	it("不把多字节字符劈成半个", () => {
		// "标" = E6 A0 87；limit 只够 2 字节时应当退到 0，整块留到下一段读。
		const buffer = Buffer.from("标记", "utf8");
		expect(sliceUtf8(buffer, 0, 2)).toEqual({ text: "", end: 0 });
		expect(sliceUtf8(buffer, 0, 3)).toEqual({ text: "标", end: 3 });
		expect(sliceUtf8(buffer, 3, 3)).toEqual({ text: "记", end: 6 });
	});

	it("offset 超出长度时压回末尾", () => {
		const buffer = Buffer.from("abc", "utf8");
		expect(sliceUtf8(buffer, 99, 10)).toEqual({ text: "", end: 3 });
	});
});

describe("obs_recall 工具", () => {
	const body = `${"l".repeat(100)}标记${"z".repeat(100)}`;
	const id = "obs_toolbody0003";
	const { sessionFile } = seedProject("--tool--", SID, id, body);
	const tool = makeObsRecallTool({ sessionsDir: root, sessionFile: () => sessionFile });

	it("按 offset/limit 分页并给出 next_offset", async () => {
		const first = await run(tool, { id, limit: 40 });
		expect(first.details.has_more).toBe(true);
		expect(first.details.next_offset).toBe(40);
		expect(first.content[0].text).toContain("next_offset 40");

		const second = await run(tool, { id, offset: 40, limit: 40 });
		expect(second.details.offset).toBe(40);
		expect(second.details.next_offset).toBe(80);
	});

	it("读到最后一段时 next_offset 为 null", async () => {
		const tail = await run(tool, { id, offset: body.length - 10, limit: 100 });
		expect(tail.details.has_more).toBe(false);
		expect(tail.details.next_offset).toBeNull();
		expect(tail.content[0].text).toContain("end");
	});

	it("默认 8KB，且 limit 上限 32KB", async () => {
		const big = "x".repeat(100 * 1024);
		const bigId = "obs_big0000004";
		const seeded = seedProject("--big--", "sid-big", bigId, big);
		const bigTool = makeObsRecallTool({ sessionsDir: root, sessionFile: () => seeded.sessionFile });
		const dflt = await run(bigTool, { id: bigId });
		expect(dflt.details.next_offset).toBe(8 * 1024);
		const capped = await run(bigTool, { id: bigId, limit: 999999 });
		expect(capped.details.next_offset).toBe(32 * 1024);
	});

	it("非法 id 与不存在的 id 都报错（拒绝路径穿越）", async () => {
		await expect(run(tool, { id: "../../etc/passwd" })).rejects.toThrow(/invalid id/);
		await expect(run(tool, { id: "obs_不存在" })).rejects.toThrow(/invalid id/);
		await expect(run(tool, { id: "obs_absent12345" })).rejects.toThrow(/no packed object/);
	});
});
