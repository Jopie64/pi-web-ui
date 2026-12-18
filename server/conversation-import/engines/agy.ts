import { homedir } from "node:os";
import { join } from "node:path";
import type { UiContentBlock, UiMessage } from "../../../shared/protocol.js";
import { ImportedMessages, argumentsText, cleanImportedUserText } from "../messages.js";
import { asArray, asRecord, asString, pathKind, readJsonl, summarize, toMillis } from "../jsonl.js";
import { queryReadonly, sqlNumber, sqlString } from "../sqlite.js";
import type { ImportSessionMeta, ImportSource } from "../../../shared/conversation-import-types.js";

/**
 * Antigravity 有**两份**本地数据：桌面 App（`~/.gemini/antigravity`）与 CLI（`~/.gemini/antigravity-cli`）。
 * 两边的 `conversation_summaries.db` 同名同构，`brain/<id>/…/transcript_full.jsonl` 同名同构，
 * 但内容不是一回事：App 库是 CLI 库的超集（CLI 库里有 100+ 行只是 `app_data_dir = antigravity`
 * 的索引缓存，正文在 App 根的 brain 下）。只读 CLI 根会漏掉绝大多数对话，所以两根都扫。
 *
 * 顺序即优先级：App 根在前，同一个 `conversation_id` 以先命中的登记为准。
 */
export function agyHomes(): string[] {
	const app = process.env.ANTIGRAVITY_HOME?.trim();
	const cli = process.env.ANTIGRAVITY_CLI_HOME?.trim();
	// 只要显式指定了任一根，就只认显式的那几个：测试与被刻意收窄的部署都不能顺手读到真实 HOME。
	if (app || cli) return [...new Set([app, cli].filter((item): item is string => Boolean(item)))];
	const base = join(homedir(), ".gemini");
	return [join(base, "antigravity"), join(base, "antigravity-cli")];
}

/** 会话正文：`<root>/brain/<conversation_id>/.system_generated/logs/transcript_full.jsonl`。 */
export function agyTranscriptPath(conversationId: string, home?: string): string {
	const root = home ?? agyHomes()[0] ?? join(homedir(), ".gemini", "antigravity");
	return join(root, "brain", conversationId, ".system_generated", "logs", "transcript_full.jsonl");
}

/** `workspace_uris` 是 JSON 数组字符串：`["file:///Volumes/P/project/x"]`。 */
function cwdFromWorkspaceUris(raw: string): string {
	if (!raw.trim()) return "";
	try {
		const parsed = JSON.parse(raw) as unknown;
		const list = Array.isArray(parsed) ? parsed : [parsed];
		for (const item of list) {
			if (typeof item !== "string") continue;
			const path = item.startsWith("file://") ? item.slice("file://".length) : item;
			if (!path) continue;
			try {
				return decodeURIComponent(path);
			} catch {
				return path;
			}
		}
	} catch {}
	return "";
}

/**
 * agy 把用户输入包在 `<USER_REQUEST>…</USER_REQUEST>` 里，并追加
 * `<ADDITIONAL_METADATA>` / `<USER_SETTINGS_CHANGE>` 两段运行期噪声。
 * 导入要的是「人说的话」，所以只取信封内的正文。
 */
export function stripAgyUserEnvelope(content: string): string {
	const trimmed = content.trim();
	const match = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(trimmed);
	if (match) return match[1].trim();
	return trimmed
		.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
		.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
		.trim();
}

/** 工具结果正文前通用的 `Created At:/Completed At:` 记账行（每条结果重复两遍），导入时去掉。 */
const AGY_STEP_NOISE_LINE = /^(?:Created At|Completed At):\s.*$/;

export function stripAgyStepNoise(content: string): string {
	const lines = content.replace(/\r\n/g, "\n").split("\n");
	let index = 0;
	while (index < lines.length && AGY_STEP_NOISE_LINE.test(lines[index]!.trim())) index++;
	if (index === 0) return content.trim();
	return lines.slice(index).join("\n").trim();
}

interface AgyRow {
	id: string;
	title: string;
	cwd: string;
	updatedAt: number;
	messageCount: number;
	sourcePath: string;
}

/** 两根合并后的候选：先命中的 `conversation_id` 优先（App 根在前），并要求正文文件确实在该根下。 */
async function listRows(limit: number): Promise<AgyRow[]> {
	const out: AgyRow[] = [];
	const seen = new Set<string>();
	for (const home of agyHomes()) {
		const dbFile = join(home, "conversation_summaries.db");
		if (pathKind(dbFile) !== "file") continue;
		const rows = await queryReadonly(
			dbFile,
			`select conversation_id, title, workspace_uris, last_modified_time, step_count, parent_conversation_id
			 from conversation_summaries order by last_modified_time desc limit ?`,
			[Math.max(1, Math.min(limit * 2, 500))],
		);
		if (!rows) continue;
		for (const row of rows) {
			const id = sqlString(row, "conversation_id");
			if (!id || seen.has(id)) continue;
			// 子对话（battle / 嵌套 agent）不是用户在终端里开的那个会话，不导成顶层对话。
			if (sqlString(row, "parent_conversation_id")) continue;
			const cwd = cwdFromWorkspaceUris(sqlString(row, "workspace_uris"));
			if (!cwd) continue;
			const sourcePath = agyTranscriptPath(id, home);
			if (pathKind(sourcePath) !== "file") continue;
			seen.add(id);
			out.push({
				id,
				title: sqlString(row, "title"),
				cwd,
				updatedAt: toMillis(sqlString(row, "last_modified_time")),
				messageCount: sqlNumber(row, "step_count"),
				sourcePath,
			});
		}
	}
	return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 只读到第一条 USER_INPUT 就停（列表预览/标题用）。 */
async function peekFirstUser(file: string): Promise<{ text: string; at: number }> {
	let text = "";
	let at = 0;
	await readJsonl(
		file,
		(entry) => {
			if (asString(entry.type) !== "USER_INPUT") return undefined;
			const candidate = cleanImportedUserText(stripAgyUserEnvelope(asString(entry.content)));
			if (!candidate) return undefined;
			text = candidate;
			at = toMillis(entry.created_at);
			return false;
		},
		{ maxBytes: 2 * 1024 * 1024 },
	);
	return { text, at };
}

/** `tool_calls` 没有 id（agy 只给 name/args），导入侧按「会话 id + 步序 + 序号」自己造一个稳定 id。 */
function synthesizedCallId(conversationId: string, step: unknown, index: number): string {
	const at = typeof step === "number" && Number.isFinite(step) ? String(step) : "x";
	return `${conversationId}:${at}:${index}`;
}

export const agyImportSource: ImportSource = {
	engine: "agy",

	available(): boolean {
		return agyHomes().some((home) => pathKind(join(home, "conversation_summaries.db")) === "file");
	},

	async list(limit: number): Promise<ImportSessionMeta[]> {
		const rows = await listRows(limit);
		const out: ImportSessionMeta[] = [];
		for (const row of rows) {
			const first = await peekFirstUser(row.sourcePath);
			if (!first.text) continue;
			out.push({
				engine: "agy",
				externalId: row.id,
				title: summarize(row.title || first.text, 80),
				cwd: row.cwd,
				createdAt: first.at || row.updatedAt,
				updatedAt: row.updatedAt,
				messageCount: row.messageCount || undefined,
				preview: summarize(first.text),
				sourcePath: row.sourcePath,
			});
			if (out.length >= limit) break;
		}
		return out;
	},

	/**
	 * transcript 的六种记录里，只有三种是「对话正文」：
	 * - `USER_INPUT`：人说的话（含 `<USER_REQUEST>` 信封）
	 * - `PLANNER_RESPONSE`：模型这一轮的想法 + 说的话 + **要调用的工具**（`tool_calls`，无 id）
	 * - `GENERIC`：一次工具调用的结果（命令输出、文件内容…），按步序与上面的调用 FIFO 配对
	 * `SYSTEM_MESSAGE`（系统注入）、`CHECKPOINT`（压缩摘要）、`ERROR_MESSAGE`（模型 API 重试噪声，
	 * 一次失败能连出 8 条）都不是对话内容，跳过——不跳过就等于把 App 里看不到的噪声导进来。
	 */
	async read(meta: ImportSessionMeta): Promise<UiMessage[]> {
		const messages = new ImportedMessages(`imp-agy-${meta.externalId}`);
		/** 已发出但还没收到结果的工具调用 id（FIFO）。 */
		const pending: string[] = [];
		await readJsonl(meta.sourcePath, (entry) => {
			const type = asString(entry.type);
			const timestamp = toMillis(entry.created_at);
			if (type === "USER_INPUT") {
				pending.length = 0;
				messages.userText([stripAgyUserEnvelope(asString(entry.content))], timestamp);
				return;
			}
			if (type === "PLANNER_RESPONSE") {
				const content: UiContentBlock[] = [];
				const thinking = asString(entry.thinking).trim();
				if (thinking) content.push({ type: "thinking", thinking });
				const text = asString(entry.content).trim();
				if (text) content.push({ type: "text", text });
				asArray(entry.tool_calls).forEach((raw, index) => {
					const call = asRecord(raw);
					if (!call) return;
					const id = synthesizedCallId(meta.externalId, entry.step_index, index);
					pending.push(id);
					content.push({
						type: "toolCall",
						id,
						name: asString(call.name) || "tool",
						argumentsText: argumentsText(call.args),
					});
				});
				const model = asString(entry.model);
				if (content.length > 0) messages.push("assistant", content, timestamp, model ? { model } : undefined);
				return;
			}
			if (type === "GENERIC") {
				// 没有待配对调用（用户打断 / 结果比调用先到）时宁可丢掉这一条，也不凭空造一条孤立结果。
				const callId = pending.shift();
				if (!callId) return;
				const output = stripAgyStepNoise(asString(entry.content));
				messages.toolResult(callId, output, asString(entry.error).length > 0, timestamp);
			}
		});
		return messages.toArray();
	},
};
