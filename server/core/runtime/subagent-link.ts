/**
 * 子代理家谱的落盘标记（对齐 DSH 的 `subagent/descriptor` / Codex 的 `thread_spawn_edges`）：
 * 父子关系是**磁盘事实**，不是进程内字段 —— 会话完成 / 切走 / keel 重启之后都还能读回来。
 *
 * 载体：子会话转录（JSONL）里的一条 `type:"custom"` 条目：
 *   `{ type: "custom", customType: "keel/subagent-link", data: SubagentLink, ... }`
 * 它是 log-only：不进模型历史、跨压缩保留（与 `webui/native-cli` 同一种写法）。
 *
 * 字段：
 * - `parentSessionFile` 父会话转录路径（若当时已落盘）
 * - `parentSessionId`   父会话的 session id（uuid —— 稳定身份；重启后父对话重开还是这个 id）
 * - `parentConvId`      派发当时的对话 id（进程内 `c-N` / `sa-x`，仅留档，**不可跨重启**）
 * - `depth`             树深度（根为 0，直接子代 1）
 * - `runId` / `type`    运行身份与派发类型（供账本/管理面用）
 *
 * 身份口径：对话有转录时，对话 id 就是它的 session id（见 `sessionIdFromSessionFile` 与
 * `ClientRuntime.newConversation`），所以 `parentSessionId` 能直接当 `parentId` 用。
 *
 * @module keel/subagent-link
 */
import { basename } from "node:path";
import { appendFileSync, closeSync, fstatSync, openSync, readSync } from "node:fs";
import { randomBytes } from "node:crypto";

export const SUBAGENT_LINK_CUSTOM_TYPE = "keel/subagent-link";
export const SUBAGENT_UNLINK_CUSTOM_TYPE = "keel/subagent-unlink";
export const SUBAGENT_LINK_VERSION = 1;

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const CONTROL_CHARACTERS = /[\x00-\x1f\x7f-\x9f]/;

export interface SubagentLink {
	version: number;
	depth: number;
	createdAt: number;
	parentSessionFile?: string;
	parentSessionId?: string;
	parentConvId?: string;
	runId?: string;
	type?: string;
}

function linkString(value: unknown, cap = 4096): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = value.trim();
	if (!text || text.length > cap || CONTROL_CHARACTERS.test(text)) return undefined;
	return text;
}

/**
 * 从转录文件名取稳定 session id：`<ISO 时间戳>_<uuid>.jsonl` → `<uuid>`。
 * 取不到就返回 `undefined`（调用方回落进程内序号，不编造 id）。
 */
export function sessionIdFromSessionFile(file: unknown): string | undefined {
	if (typeof file !== "string" || !file) return undefined;
	const name = basename(file);
	if (!name.endsWith(".jsonl")) return undefined;
	const stem = name.slice(0, -".jsonl".length);
	const idx = stem.lastIndexOf("_");
	const tail = idx >= 0 ? stem.slice(idx + 1) : "";
	return UUID_RE.test(tail) ? tail.toLowerCase() : undefined;
}

export function createSubagentLink(input: Partial<SubagentLink> = {}): SubagentLink {
	const link: SubagentLink = {
		version: SUBAGENT_LINK_VERSION,
		depth: Number.isFinite(input.depth) && (input.depth as number) >= 0 ? Math.floor(input.depth as number) : 1,
		createdAt: Number.isFinite(input.createdAt) ? (input.createdAt as number) : Date.now(),
	};
	const parentSessionFile = linkString(input.parentSessionFile);
	const parentSessionId = linkString(input.parentSessionId, 128);
	const parentConvId = linkString(input.parentConvId, 128);
	const runId = linkString(input.runId, 128);
	const type = linkString(input.type, 64);
	if (parentSessionFile) link.parentSessionFile = parentSessionFile;
	if (parentSessionId) link.parentSessionId = parentSessionId;
	if (parentConvId) link.parentConvId = parentConvId;
	if (runId) link.runId = runId;
	if (type) link.type = type;
	return link;
}

/** 校验并归一一条落盘的 link；不合版本或没有父标识一律 `undefined`（不猜）。 */
export function parseSubagentLink(data: unknown): SubagentLink | undefined {
	if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
	const raw = data as Record<string, unknown>;
	if (raw.version !== SUBAGENT_LINK_VERSION) return undefined;
	const link = createSubagentLink(raw as Partial<SubagentLink>);
	if (!link.parentSessionFile && !link.parentSessionId) return undefined;
	return link;
}

/** 父会话侧的「我有哪些子代理」登记条目（`keel/subagent-child`）：子会话那边的 link 是反查边，这条是父会话的正查表。 */
export const SUBAGENT_CHILD_CUSTOM_TYPE = "keel/subagent-child";
export const SUBAGENT_CHILD_VERSION = 1;

export interface SubagentChildRecord {
	version: number;
	createdAt: number;
	childSessionFile?: string;
	childSessionId?: string;
	runId?: string;
	title?: string;
	removed?: boolean;
}

export function createSubagentChildRecord(input: Partial<SubagentChildRecord> = {}): SubagentChildRecord {
	const rec: SubagentChildRecord = {
		version: SUBAGENT_CHILD_VERSION,
		createdAt: Number.isFinite(input.createdAt) ? (input.createdAt as number) : Date.now(),
	};
	const file = linkString(input.childSessionFile, 4096);
	const id = linkString(input.childSessionId, 128);
	const runId = linkString(input.runId, 128);
	const title = linkString(input.title, 4096);
	if (file) rec.childSessionFile = file;
	if (id) rec.childSessionId = id;
	if (runId) rec.runId = runId;
	if (title) rec.title = title;
	// 墓碑：子代理被删掉时往父会话补一条 removed=true（append-only，不改旧行）。
	if (input.removed === true) rec.removed = true;
	return rec;
}

export function parseSubagentChildRecord(data: unknown): SubagentChildRecord | undefined {
	if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
	const raw = data as Record<string, unknown>;
	if (raw.version !== SUBAGENT_CHILD_VERSION) return undefined;
	const rec = createSubagentChildRecord(raw as Partial<SubagentChildRecord>);
	if (!rec.childSessionFile && !rec.childSessionId) return undefined;
	return rec;
}

/**
 * 从已打开的会话条目树里找子代理家谱标记（最后写入者胜）。
 * `opened.getEntries()` 是 SDK `SessionManager.getEntries()`（已过滤 `session` 头）。
 */
export interface SubagentUnlinkRecord {
	version: number;
	detachedAt: number;
}

/** 脱离父子关系的 append-only 墓碑（`keel/subagent-unlink`）：最后一次写入者胜。 */
export function createSubagentUnlinkRecord(input: { detachedAt?: number } = {}): SubagentUnlinkRecord {
	return {
		version: SUBAGENT_LINK_VERSION,
		detachedAt: Number.isFinite(input.detachedAt) ? (input.detachedAt as number) : Date.now(),
	};
}

export function subagentLinkOfEntries(entries: unknown): SubagentLink | undefined {
	if (!Array.isArray(entries)) return undefined;
	let link: SubagentLink | undefined;
	for (const entry of entries) {
		const e = entry as { type?: unknown; customType?: unknown; data?: unknown } | undefined;
		if (!e || e.type !== "custom") continue;
		if (e.customType === SUBAGENT_UNLINK_CUSTOM_TYPE) {
			link = undefined;
			continue;
		}
		if (e.customType !== SUBAGENT_LINK_CUSTOM_TYPE) continue;
		const parsed = parseSubagentLink(e.data);
		if (parsed) link = parsed;
	}
	return link;
}

/**
 * 从磁盘转录文件里读这条子会话的家谱标记（不开 SDK 会话就能认亲：重启后按账本把子会话挂回父对话用）。
 * 文件不存在 / 没写过 link 都返回 `undefined`（不猜）。最后写入者胜（与 `subagentLinkOfEntries` 同口径）。
 *
 * link 是 log-only 条目，最早在开头，但认亲脚本追加 / 后续轮次继续写转录都会把它推到文件中段——
 * 只读头尾窗口会漏（实测 5 个 2–9MB 的子会话家谱落在中段，读成「无父」）。这里按行全文件流式扫描，
 * 不把整份文件读进内存，也不假设记录位置；遇到 `keel/subagent-unlink` 则清空（后写者胜）。
 */
const LINK_SCAN_CHUNK = 1024 * 1024;

export function readSubagentLinkFromFile(file: unknown): SubagentLink | undefined {
	if (typeof file !== "string" || !file) return undefined;
	let fd: number | undefined;
	let link: SubagentLink | undefined;
	const considerLine = (line: Buffer): void => {
		if (!line.length) return;
		const isLink = line.indexOf(SUBAGENT_LINK_CUSTOM_TYPE) >= 0;
		const isUnlink = line.indexOf(SUBAGENT_UNLINK_CUSTOM_TYPE) >= 0;
		if (!isLink && !isUnlink) return;
		try {
			const entry = JSON.parse(line.toString("utf8")) as
				{ type?: unknown; customType?: unknown; data?: unknown } | undefined;
			if (entry?.type !== "custom") return;
			if (entry.customType === SUBAGENT_UNLINK_CUSTOM_TYPE) {
				link = undefined;
				return;
			}
			if (entry.customType !== SUBAGENT_LINK_CUSTOM_TYPE) return;
			const parsed = parseSubagentLink(entry.data);
			if (parsed) link = parsed;
		} catch {
			// 半写的行直接跳过。
		}
	};
	try {
		fd = openSync(file, "r");
		const buf = Buffer.alloc(LINK_SCAN_CHUNK);
		let pending: Buffer = Buffer.alloc(0);
		let pos = 0;
		for (;;) {
			const n = readSync(fd, buf, 0, LINK_SCAN_CHUNK, pos);
			if (n <= 0) break;
			pos += n;
			const data = pending.length > 0 ? Buffer.concat([pending, buf.subarray(0, n)]) : buf.subarray(0, n);
			let start = 0;
			for (;;) {
				const nl = data.indexOf(0x0a, start);
				if (nl < 0) break;
				considerLine(data.subarray(start, nl));
				start = nl + 1;
			}
			pending = start < data.length ? Buffer.from(data.subarray(start)) : Buffer.alloc(0);
		}
		if (pending.length > 0) considerLine(pending);
	} catch {
		return link;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
	}
	return link;
}

/**
 * 往转录文件追加一条 log-only 的 custom 条目（SDK 条目树口径：带新 id / 接最后一条的 parentId / timestamp）。
 * 会话没打开时用；已经打开的会话优先走 `opened.appendCustomEntry`（SDK 自己维护 leaf）。
 */
export function appendSubagentCustomEntry(file: string, customType: string, data: unknown): string {
	let parentId: string | undefined;
	let endsWithNewline = true;
	try {
		const fd = openSync(file, "r");
		try {
			const st = fstatSync(fd);
			let window = Math.min(1024 * 1024, st.size);
			while (st.size > 0 && window > 0) {
				const buf = Buffer.alloc(window);
				readSync(fd, buf, 0, window, st.size - window);
				const raw = buf.toString("utf8");
				const lines = raw.split("\n");
				const lastByte = Buffer.alloc(1);
				readSync(fd, lastByte, 0, 1, st.size - 1);
				endsWithNewline = lastByte[0] === 0x0a;
				const skipFirst = st.size - window > 0 ? 1 : 0;
				for (let i = lines.length - 1; i >= skipFirst; i--) {
					const line = lines[i]!.trim();
					if (!line) continue;
					try {
						const o = JSON.parse(line) as { id?: unknown };
						if (o && typeof o.id === "string") {
							parentId = o.id;
							break;
						}
					} catch {}
				}
				if (parentId || window >= st.size) break;
				window = Math.min(st.size, window * 4);
			}
		} finally {
			closeSync(fd);
		}
	} catch {}
	const entry = {
		type: "custom",
		customType,
		data,
		id: randomBytes(4).toString("hex"),
		...(parentId ? { parentId } : {}),
		timestamp: new Date().toISOString(),
	};
	appendFileSync(file, `${endsWithNewline ? "" : "\n"}${JSON.stringify(entry)}\n`, "utf8");
	return entry.id;
}

interface RestorableConversation {
	meta: { parentId?: string; kind?: string };
}

/**
 * 重开历史子会话时把家谱装回对话对象（只在对话还没有 `parentId` 时做：运行中派发的路径自带）。
 * - `parentId` 用父 session id（稳定身份）；父对话重开后的 conversation id 正是它的 session id
 *   （`sessionIdFromSessionFile`）。
 * - 派生的落盘子会话 `kind` 从 `user` 还原成 `child`（和 spawn 时同一值；`isRun` 才认得出它）。
 */
export function restoreSubagentLink(
	conv: RestorableConversation | undefined,
	opened: { getEntries?(): readonly unknown[] } | undefined,
): SubagentLink | undefined {
	if (!conv || !opened || conv.meta?.parentId) return undefined;
	const link = subagentLinkOfEntries(opened.getEntries?.());
	if (!link) return undefined;
	const parentId = link.parentSessionId ?? sessionIdFromSessionFile(link.parentSessionFile) ?? link.parentSessionFile;
	if (!parentId) return undefined;
	conv.meta.parentId = parentId;
	if (conv.meta.kind === "user") conv.meta.kind = "child";
	return link;
}
