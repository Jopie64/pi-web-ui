import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyConversationImport, scanImportCandidates } from "../../server/conversation-import/index.js";
import { agyImportSource } from "../../server/conversation-import/engines/agy.js";
import { opencodeImportSource } from "../../server/conversation-import/engines/opencode.js";

/**
 * agy / opencode 的会话索引存在 SQLite 里，扫描只能走 `node:sqlite`（Node ≥22.13 免 flag）。
 * 运行时没有这个模块时整组跳过——不是「测试失败」，而是这台机器确实读不到这种存储。
 */
const sqlite = await import("node:sqlite").catch(() => null);

const AGY_SESSION = "66666666-6666-4666-8666-666666666666";
const AGY_TOOL_SESSION = "77777777-7777-4777-8777-777777777777";
const AGY_SHARED_SESSION = "88888888-8888-4888-8888-888888888888";
const AGY_CLI_ONLY_SESSION = "99999999-9999-4999-8999-999999999999";
const OC_SESSION = "ses_demo0000000000000000000";
const PROJECT = "/proj/demo";

let root: string;
let dataDir: string;

function sqliteFile(file: string, statements: string[]): void {
	mkdirSync(join(file, ".."), { recursive: true });
	const db = new (sqlite as typeof import("node:sqlite")).DatabaseSync(file);
	try {
		for (const statement of statements) db.exec(statement);
	} finally {
		db.close();
	}
}

const AGY_SCHEMA = `create table conversation_summaries (
	conversation_id text primary key,
	title text not null default '',
	step_count integer not null default 0,
	last_modified_time datetime not null,
	workspace_uris text not null,
	parent_conversation_id text not null default ''
)`;

/** agy 的六种记录里，导入只认 USER_INPUT / PLANNER_RESPONSE / GENERIC 三种。 */
function agyTranscript(home: string, id: string, entries: unknown[]): string {
	const file = join(home, "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
	return file;
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "keel-import-sqlite-"));
	dataDir = join(root, "data");
	mkdirSync(dataDir, { recursive: true });
	process.env.ANTIGRAVITY_CLI_HOME = join(root, "agy");
	process.env.XDG_DATA_HOME = join(root, "xdg");
});

afterEach(() => {
	delete process.env.ANTIGRAVITY_CLI_HOME;
	delete process.env.ANTIGRAVITY_HOME;
	delete process.env.XDG_DATA_HOME;
	try {
		rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
	} catch {}
});

describe.skipIf(!sqlite)("conversation-import · Antigravity (SQLite 索引 + transcript_full.jsonl)", () => {
	beforeEach(() => {
		const home = join(root, "agy");
		sqliteFile(join(home, "conversation_summaries.db"), [
			AGY_SCHEMA,
			`insert into conversation_summaries values
				('${AGY_SESSION}', '示例会话', 2, '2026-05-01 10:00:06.123456+00:00', '["file://${PROJECT}"]', '')`,
			`insert into conversation_summaries values
				('${AGY_TOOL_SESSION}', '工具会话', 4, '2026-05-01 10:00:05+00:00', '["file://${PROJECT}"]', '')`,
			`insert into conversation_summaries values
				('nested-session', '子会话', 1, '2026-05-01 09:00:00+00:00', '["file://${PROJECT}"]', '${AGY_SESSION}')`,
		]);
		const transcript = join(home, "brain", AGY_SESSION, ".system_generated", "logs", "transcript_full.jsonl");
		mkdirSync(join(transcript, ".."), { recursive: true });
		writeFileSync(
			transcript,
			[
				{
					step_index: 0,
					type: "USER_INPUT",
					created_at: "2026-05-01T10:00:00Z",
					content: "<USER_REQUEST>\n你好呀\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n时间\n</ADDITIONAL_METADATA>",
				},
				{
					step_index: 1,
					type: "PLANNER_RESPONSE",
					created_at: "2026-05-01T10:00:02Z",
					thinking: "想一想",
					content: "你好！",
					model: "gemini-x",
				},
				{ step_index: 2, type: "GENERIC", created_at: "2026-05-01T10:00:03Z", content: "工具输出" },
			]
				.map((entry) => JSON.stringify(entry))
				.join("\n") + "\n",
		);
		agyTranscript(home, AGY_TOOL_SESSION, [
			{
				step_index: 0,
				type: "USER_INPUT",
				created_at: "2026-05-01T10:00:00Z",
				content: "<USER_REQUEST>\n看看文件\n</USER_REQUEST>",
			},
			{
				step_index: 1,
				type: "PLANNER_RESPONSE",
				created_at: "2026-05-01T10:00:01Z",
				thinking: "先读两份",
				tool_calls: [
					{ name: "read_file", args: { AbsolutePath: "/proj/demo/a.ts" } },
					{ name: "run_command", args: { CommandLine: "ls" } },
				],
			},
			{
				step_index: 2,
				type: "GENERIC",
				created_at: "2026-05-01T10:00:02Z",
				content: "Created At: 2026-05-01T18:00:02+08:00\nCompleted At: 2026-05-01T18:00:02+08:00\n文件正文",
			},
			{
				step_index: 3,
				type: "GENERIC",
				created_at: "2026-05-01T10:00:03Z",
				content: "命令输出",
				error: "exit status 1",
			},
			// 系统注入 / 压缩摘要 / 模型 API 重试噪声：都不是对话正文，导入要跳过。
			{ step_index: 4, type: "SYSTEM_MESSAGE", created_at: "2026-05-01T10:00:04Z", content: "系统注入" },
			{ step_index: 5, type: "CHECKPOINT", created_at: "2026-05-01T10:00:05Z", content: "摘要" },
			{ step_index: 6, type: "ERROR_MESSAGE", created_at: "2026-05-01T10:00:06Z", content: "API error" },
		]);
	});

	it("从 workspace_uris 取 cwd，剥掉 <USER_REQUEST> 信封，跳过子会话", async () => {
		const scanned = await scanImportCandidates({ dataDir, engine: "agy" });
		expect(scanned.candidates.map((item) => item.externalId)).toEqual([AGY_SESSION, AGY_TOOL_SESSION]);
		expect(scanned.candidates[0]).toMatchObject({
			engine: "agy",
			externalId: AGY_SESSION,
			cwd: PROJECT,
			title: "示例会话",
			preview: "你好呀",
		});
		const messages = await agyImportSource.read(scanned.candidates[0]!);
		expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
		expect(messages[0]!.content).toEqual([{ type: "text", text: "你好呀" }]);
		expect(messages[1]!.content.map((b) => b.type)).toEqual(["thinking", "text"]);
	});

	it("tool_calls 落成 toolCall，GENERIC 按步序 FIFO 配对成 toolResult", async () => {
		const scanned = await scanImportCandidates({ dataDir, engine: "agy" });
		const meta = scanned.candidates.find((item) => item.externalId === AGY_TOOL_SESSION)!;
		const messages = await agyImportSource.read(meta);
		expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "toolResult"]);

		const calls = messages[1]!.content.filter((block) => block.type === "toolCall");
		expect(messages[1]!.content.map((block) => block.type)).toEqual(["thinking", "toolCall", "toolCall"]);
		expect(calls.map((call) => (call.type === "toolCall" ? call.name : ""))).toEqual(["read_file", "run_command"]);
		expect(calls[0]).toMatchObject({
			type: "toolCall",
			argumentsText: JSON.stringify({ AbsolutePath: "/proj/demo/a.ts" }),
		});

		// 结果按调用顺序配对，并去掉 Created At/Completed At 记账行
		expect(messages[2]).toMatchObject({
			toolCallId: calls[0]!.type === "toolCall" ? calls[0]!.id : "",
			isError: false,
		});
		expect(messages[2]!.content).toEqual([{ type: "text", text: "文件正文" }]);
		expect(messages[3]).toMatchObject({ toolCallId: calls[1]!.type === "toolCall" ? calls[1]!.id : "", isError: true });
		expect(messages[3]!.content).toEqual([{ type: "text", text: "命令输出" }]);
	});

	it("导入后落进 keel 的 agy 会话存储", async () => {
		const result = await applyConversationImport({ dataDir, engine: "agy", externalIds: [AGY_SESSION] });
		expect(result.applied[0]).toMatchObject({ externalId: AGY_SESSION, cwd: PROJECT, messages: 2 });
	});
});

describe.skipIf(!sqlite)("conversation-import · Antigravity 双数据根（App + CLI）", () => {
	const appHome = () => join(root, "app");
	const cliHome = () => join(root, "agy");

	beforeEach(() => {
		process.env.ANTIGRAVITY_HOME = appHome();
		// App 库是 CLI 库的超集：同一条会话两边都有，正文各在自己的 brain 下。
		sqliteFile(join(appHome(), "conversation_summaries.db"), [
			AGY_SCHEMA,
			`insert into conversation_summaries values
				('${AGY_SHARED_SESSION}', 'App 里的标题', 2, '2026-05-02 10:00:00+00:00', '["file://${PROJECT}"]', '')`,
		]);
		sqliteFile(join(cliHome(), "conversation_summaries.db"), [
			AGY_SCHEMA,
			`insert into conversation_summaries values
				('${AGY_SHARED_SESSION}', 'CLI 里的标题', 2, '2026-05-02 10:00:00+00:00', '["file://${PROJECT}"]', '')`,
			`insert into conversation_summaries values
				('${AGY_CLI_ONLY_SESSION}', '只有 CLI 有', 2, '2026-05-01 10:00:00+00:00', '["file://${PROJECT}"]', '')`,
		]);
		agyTranscript(appHome(), AGY_SHARED_SESSION, [
			{ step_index: 0, type: "USER_INPUT", created_at: "2026-05-02T10:00:00Z", content: "来自 App" },
		]);
		agyTranscript(cliHome(), AGY_SHARED_SESSION, [
			{ step_index: 0, type: "USER_INPUT", created_at: "2026-05-02T10:00:00Z", content: "来自 CLI" },
		]);
		agyTranscript(cliHome(), AGY_CLI_ONLY_SESSION, [
			{ step_index: 0, type: "USER_INPUT", created_at: "2026-05-01T10:00:00Z", content: "CLI 独有" },
		]);
	});

	it("两根都扫：同 id 以 App 根为准，CLI 独有的会话不漏", async () => {
		const scanned = await scanImportCandidates({ dataDir, engine: "agy" });
		expect(scanned.available).toBe(true);
		expect(scanned.candidates.map((item) => item.externalId)).toEqual([AGY_SHARED_SESSION, AGY_CLI_ONLY_SESSION]);
		expect(scanned.candidates[0]!.title).toBe("App 里的标题");
		const messages = await agyImportSource.read(scanned.candidates[0]!);
		expect(messages[0]!.content).toEqual([{ type: "text", text: "来自 App" }]);
	});

	it("只有一个根存在时照样可用（App 装了、CLI 没装，反之亦然）", async () => {
		rmSync(cliHome(), { recursive: true, force: true });
		expect(agyImportSource.available()).toBe(true);
		const scanned = await scanImportCandidates({ dataDir, engine: "agy" });
		expect(scanned.candidates.map((item) => item.externalId)).toEqual([AGY_SHARED_SESSION]);
	});
});

describe.skipIf(!sqlite)("conversation-import · OpenCode (SQLite session/message/part)", () => {
	beforeEach(() => {
		const dbFile = join(root, "xdg", "opencode", "opencode.db");
		sqliteFile(dbFile, [
			"create table session (id text primary key, parent_id text, directory text not null, title text not null, time_created integer, time_updated integer)",
			"create table message (id text primary key, session_id text, time_created integer, data text)",
			"create table part (id text primary key, message_id text, session_id text, time_created integer, data text)",
			`insert into session values ('${OC_SESSION}', null, '${PROJECT}', '问候', 1778000000000, 1778000005000)`,
			`insert into message values ('msg-1', '${OC_SESSION}', 1778000000000, '{"role":"user"}')`,
			`insert into message values ('msg-2', '${OC_SESSION}', 1778000001000, '{"role":"assistant","model":{"modelID":"big-pickle"}}')`,
			`insert into part values ('p1', 'msg-1', '${OC_SESSION}', 1778000000001, '{"type":"text","text":"你好"}')`,
			`insert into part values ('p2', 'msg-2', '${OC_SESSION}', 1778000001001, '{"type":"reasoning","text":"想一下"}')`,
			`insert into part values ('p3', 'msg-2', '${OC_SESSION}', 1778000001002, '{"type":"text","text":"你好呀"}')`,
			`insert into part values ('p4', 'msg-2', '${OC_SESSION}', 1778000001003, '{"type":"tool","tool":"bash","callID":"c-1","state":{"status":"completed","input":{"command":"ls"},"output":"a.ts"}}')`,
		]);
	});

	it("扫描父会话并把 part 映射成 keel 消息", async () => {
		const scanned = await scanImportCandidates({ dataDir, engine: "opencode" });
		expect(scanned.candidates).toHaveLength(1);
		expect(scanned.candidates[0]).toMatchObject({ externalId: OC_SESSION, cwd: PROJECT, title: "问候" });
		const messages = await opencodeImportSource.read(scanned.candidates[0]!);
		expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult"]);
		expect(messages[1]!.content.map((b) => b.type)).toEqual(["thinking", "text", "toolCall"]);
		expect(messages[1]!.model).toBe("big-pickle");
		expect(messages[2]).toMatchObject({ toolCallId: "c-1", role: "toolResult" });
	});
});
