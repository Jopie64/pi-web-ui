import { promises as fsPromises } from "node:fs";
import { setImmediate } from "node:timers/promises";
import type { SessionInfo } from "@earendil-works/pi-coding-agent";
import type { NativeCliConfig } from "../../../shared/protocol.js";
import { NATIVE_CLI_ENTRY, parseNativeCliMetadata } from "./native-cli-meta.js";
import {
	SUBAGENT_CHILD_CUSTOM_TYPE,
	SUBAGENT_LINK_CUSTOM_TYPE,
	SUBAGENT_UNLINK_CUSTOM_TYPE,
	parseSubagentChildRecord,
	parseSubagentLink,
	type SubagentChildRecord,
	type SubagentLink,
} from "./subagent-link.js";
import { cleanTranscriptSessionName, cleanTranscriptUserText } from "./injected-prompt.js";
import { CHANNEL_CUSTOM_TYPE, parseChannelMarker } from "./channel-marker.js";

export interface SessionListInfo extends SessionInfo {
	nativeCli?: NativeCliConfig;
	/** 渠道插件 ID（`keel/channel` 转录标记）：渠道会话历史行显示 QQ 等标签。 */
	channel?: string;
	/** 最后一条用户消息的时刻（左栏排序的「用户创作时间」）；没有用户消息时缺省。 */
	editedAt?: number;
	/** 子代理家谱（子会话转录里的 `keel/subagent-link`）：历史行也带父子边。 */
	subagentParentSessionFile?: string;
	subagentParentSessionId?: string;
	subagentDepth?: number;
}

const CHUNK_BYTES = 64 * 1024;
const FAST_PATH_MIN_BYTES = 512;
const HEAD_SIG_BYTES = 128;
const TAIL_SIG_BYTES = 64;
const STRIP_DATA_MIN_CHARS = 64 * 1024;
const DATA_VALUE_RE = /"data"\s*:\s*"(?:[^"\\]|\\.)*"/g;

export interface SessionListScanState {
	offset: number;
	headSig: string;
	tailSig: string;
	id: string;
	cwd: string;
	name?: string;
	nativeCli?: NativeCliConfig;
	channel?: string;
	/** 子代理家谱（`keel/subagent-link`）；没有时缺省。 */
	subagentLink?: SubagentLink;
	/** 父会话的子代理登记（`keel/subagent-child`，兼容旧数据的导入源）：已删（removed）的从表里去掉。 */
	subagentChildren?: SubagentChildRecord[];
	parentSessionPath?: string;
	headerTime: number;
	firstMessage: string;
	messageCount: number;
	lastActivityTime: number;
	/** 最后一条**用户**消息的时刻（左栏排序用的「用户创作时间」）。旧索引里可能没有。 */
	lastUserMessageTime?: number;
}

const COLON = 0x3a;
const TIMESTAMP_KEY = Buffer.from('"timestamp"');
const SESSION_INFO_KEY = Buffer.from('"session_info"');
const NATIVE_CLI_KEY = Buffer.from(NATIVE_CLI_ENTRY);
const CHANNEL_KEY = Buffer.from(CHANNEL_CUSTOM_TYPE);
const SUBAGENT_LINK_KEY = Buffer.from(SUBAGENT_LINK_CUSTOM_TYPE);
const SUBAGENT_UNLINK_KEY = Buffer.from(SUBAGENT_UNLINK_CUSTOM_TYPE);
const SUBAGENT_CHILD_KEY = Buffer.from(SUBAGENT_CHILD_CUSTOM_TYPE);
const MESSAGE_TYPE_RE = /"type"\s*:\s*"message"/;
const USER_ROLE_RE = /"role"\s*:\s*"user"/;

function isWs(b: number): boolean {
	return b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a;
}

function firstNumericTimestamp(line: Buffer): number | null {
	let from = 0;
	for (;;) {
		const k = line.indexOf(TIMESTAMP_KEY, from);
		if (k < 0) return null;
		let i = k + TIMESTAMP_KEY.length;
		while (i < line.length && isWs(line[i]!)) i++;
		if (line[i] === COLON) {
			i++;
			while (i < line.length && isWs(line[i]!)) i++;
			let j = i;
			while (j < line.length && j - i < 16 && line[j]! >= 0x30 && line[j]! <= 0x39) j++;
			if (j - i >= 10) return Number(line.toString("latin1", i, j));
		}
		from = k + 1;
	}
}

function messageText(msg: Record<string, unknown>): string {
	if (typeof msg.content === "string") return msg.content;
	let text = "";
	if (Array.isArray(msg.content)) {
		for (const part of msg.content as { text?: unknown }[]) {
			if (part && typeof part.text === "string") text += (text ? " " : "") + part.text;
		}
	}
	return text;
}

function isBlank(line: Buffer): boolean {
	for (let i = 0; i < line.length; i++) if (!isWs(line[i]!)) return false;
	return true;
}

type Fields = Omit<SessionListScanState, "offset" | "headSig" | "tailSig">;

function applyLine(line: Buffer, st: Fields): void {
	if (line.length === 0 || isBlank(line)) return;
	if (
		st.id &&
		st.firstMessage &&
		line.length > FAST_PATH_MIN_BYTES &&
		line.indexOf(SESSION_INFO_KEY) < 0 &&
		line.indexOf(NATIVE_CLI_KEY) < 0 &&
		line.indexOf(CHANNEL_KEY) < 0 &&
		line.indexOf(SUBAGENT_LINK_KEY) < 0 &&
		line.indexOf(SUBAGENT_UNLINK_KEY) < 0 &&
		line.indexOf(SUBAGENT_CHILD_KEY) < 0
	) {
		const head = line.toString("utf8", 0, 180);
		if (MESSAGE_TYPE_RE.test(head)) {
			st.messageCount++;
			const ts = firstNumericTimestamp(line);
			if (ts !== null) {
				if (ts > st.lastActivityTime) st.lastActivityTime = ts;
				if (USER_ROLE_RE.test(head) && ts > (st.lastUserMessageTime ?? 0)) st.lastUserMessageTime = ts;
			}
		}
		return;
	}
	let text = line.toString("utf8");
	if (text.length > STRIP_DATA_MIN_CHARS) text = text.replace(DATA_VALUE_RE, '"data":""');
	let rec: Record<string, unknown> | null;
	try {
		rec = JSON.parse(text) as Record<string, unknown> | null;
	} catch {
		return;
	}
	if (!rec || typeof rec !== "object") return;
	if (rec.type === "session") {
		st.id = typeof rec.id === "string" ? rec.id : "";
		st.cwd = typeof rec.cwd === "string" ? rec.cwd : "";
		if (typeof rec.timestamp === "string") st.headerTime = new Date(rec.timestamp).getTime();
		if (typeof rec.parentSession === "string") st.parentSessionPath = rec.parentSession;
	} else if (rec.type === "session_info") {
		if (typeof rec.name === "string" && rec.name.trim()) st.name = rec.name.trim();
	} else if (rec.type === "custom" && rec.customType === CHANNEL_CUSTOM_TYPE) {
		const ch = parseChannelMarker(rec.data);
		if (ch) st.channel = ch;
	} else if (rec.type === "custom" && rec.customType === NATIVE_CLI_ENTRY) {
		try {
			st.nativeCli = parseNativeCliMetadata(rec.data);
		} catch {
			delete st.nativeCli;
		}
	} else if (rec.type === "custom" && rec.customType === SUBAGENT_LINK_CUSTOM_TYPE) {
		// 子代理家谱（`keel/subagent-link`）：父子边是落盘事实，扫描时读回来给历史行/重开用。
		const link = parseSubagentLink(rec.data);
		if (link) st.subagentLink = link;
	} else if (rec.type === "custom" && rec.customType === SUBAGENT_UNLINK_CUSTOM_TYPE) {
		// 脱离父子关系（append-only 墓碑）：最后一次写入者胜——清掉家谱，历史行不再当子代理。
		delete st.subagentLink;
	} else if (rec.type === "custom" && rec.customType === SUBAGENT_CHILD_CUSTOM_TYPE) {
		// 旧数据里的父会话登记表（`keel/subagent-child`）：**只当导入源**（家族补全时把旧子会话捞回来），
		// 不再写新条目、也不再当子代理计数——父子边只认子会话自己的 `keel/subagent-link`。
		const child = parseSubagentChildRecord(rec.data);
		if (child) {
			const list = Array.isArray(st.subagentChildren) ? st.subagentChildren : (st.subagentChildren = []);
			const key = child.childSessionFile || child.childSessionId;
			if (child.removed === true) {
				st.subagentChildren = list.filter((c) => (c.childSessionFile || c.childSessionId) !== key);
			} else {
				const dup = list.some((c) => (c.childSessionFile || c.childSessionId) === key);
				if (!dup) list.push(child);
			}
		}
	} else if (rec.type === "message") {
		st.messageCount++;
		const msg = rec.message as Record<string, unknown> | null;
		if (msg && typeof msg === "object") {
			if (typeof msg.timestamp === "number") {
				st.lastActivityTime = Math.max(st.lastActivityTime, msg.timestamp);
				// `assistant` / `toolResult` 是引擎自己的输出，不是用户编辑（见 `edited-at.ts`）。
				if (msg.role === "user") st.lastUserMessageTime = Math.max(st.lastUserMessageTime ?? 0, msg.timestamp);
			}
			if (!st.firstMessage && msg.role === "user") {
				const t = messageText(msg);
				if (t) st.firstMessage = t;
			}
		}
	}
}

function emptyFields(): Fields {
	return {
		id: "",
		cwd: "",
		headerTime: 0,
		firstMessage: "",
		messageCount: 0,
		lastActivityTime: 0,
		lastUserMessageTime: 0,
	};
}

async function readSig(fh: fsPromises.FileHandle, position: number, length: number): Promise<string> {
	if (length <= 0 || position < 0) return "";
	const buf = Buffer.allocUnsafe(length);
	const { bytesRead } = await fh.read(buf, 0, length, position);
	return buf.toString("base64", 0, bytesRead);
}

function toInfo(filePath: string, fileMtime: number, f: Fields): SessionListInfo | null {
	if (!f.id) return null;
	const modified = f.lastActivityTime > 0 ? f.lastActivityTime : f.headerTime > 0 ? f.headerTime : fileMtime;
	// 引擎会把「首条用户消息的头部」当会话名，而 turn-prefix 引擎的首条消息以宿主注入横幅开头：
	// 那种名字不是标题、横幅也不是用户说的话，投影时一律按注入内容处理（扫描状态仍留原文，可重算）。
	const firstMessage = cleanTranscriptUserText(f.firstMessage);
	return {
		path: filePath,
		id: f.id,
		cwd: f.cwd,
		name: cleanTranscriptSessionName(f.name),
		...(f.nativeCli ? { nativeCli: f.nativeCli } : {}),
		...(f.channel ? { channel: f.channel } : {}),
		...(f.subagentLink
			? {
					...(f.subagentLink.parentSessionFile ? { subagentParentSessionFile: f.subagentLink.parentSessionFile } : {}),
					...(f.subagentLink.parentSessionId ? { subagentParentSessionId: f.subagentLink.parentSessionId } : {}),
					...(typeof f.subagentLink.depth === "number" ? { subagentDepth: f.subagentLink.depth } : {}),
				}
			: {}),
		parentSessionPath: f.parentSessionPath,
		created: new Date(f.headerTime || fileMtime),
		modified: new Date(modified),
		...(f.lastUserMessageTime ? { editedAt: f.lastUserMessageTime } : {}),
		messageCount: f.messageCount,
		firstMessage: firstMessage || (f.nativeCli ? "" : "(no messages)"),
		allMessagesText: "",
	};
}

/** 由（可能是从磁盘索引里读回来的）扫描状态还原列表元信息；`toInfo` 的对外版本。 */
export function sessionListInfoFromScan(
	filePath: string,
	fileMtime: number,
	state: SessionListScanState,
): SessionListInfo | null {
	const { offset: _offset, headSig: _headSig, tailSig: _tailSig, ...fields } = state;
	return toInfo(filePath, fileMtime, fields);
}

export interface SessionListScanResult {
	info: SessionListInfo | null;
	state: SessionListScanState;
	resumedFrom: number;
}

export async function scanSessionListInfo(
	filePath: string,
	fileMtime: number,
	prev?: SessionListScanState,
): Promise<SessionListScanResult | null> {
	let fh: fsPromises.FileHandle;
	try {
		fh = await fsPromises.open(filePath, "r");
	} catch {
		return null;
	}
	try {
		const size = (await fh.stat()).size;
		const headSig = await readSig(fh, 0, Math.min(HEAD_SIG_BYTES, size));
		let start = 0;
		let fields = emptyFields();
		if (prev && prev.offset > 0 && prev.offset <= size && prev.headSig === headSig) {
			const tailLen = Math.min(TAIL_SIG_BYTES, prev.offset);
			const tailSig = await readSig(fh, prev.offset - tailLen, tailLen);
			if (tailSig === prev.tailSig) {
				start = prev.offset;
				const { offset: _o, headSig: _h, tailSig: _t, ...rest } = prev;
				fields = { ...rest };
			}
		}

		let pos = start;
		let committed = start;
		let pending: Buffer[] = [];
		for (;;) {
			const buf = Buffer.allocUnsafe(CHUNK_BYTES);
			const { bytesRead } = await fh.read(buf, 0, CHUNK_BYTES, pos);
			if (bytesRead === 0) break;
			const view = buf.subarray(0, bytesRead);
			let s = 0;
			let nl: number;
			while ((nl = view.indexOf(0x0a, s)) !== -1) {
				const piece = view.subarray(s, nl);
				const line = pending.length > 0 ? Buffer.concat([...pending, piece]) : piece;
				pending = [];
				applyLine(line, fields);
				committed = pos + nl + 1;
				s = nl + 1;
			}
			if (s < bytesRead) pending.push(view.subarray(s));
			pos += bytesRead;
			await setImmediate();
		}

		const tailLen = Math.min(TAIL_SIG_BYTES, committed);
		const state: SessionListScanState = {
			...fields,
			offset: committed,
			headSig,
			tailSig: await readSig(fh, committed - tailLen, tailLen),
		};
		let resultFields = fields;
		if (pending.length > 0) {
			resultFields = { ...fields };
			applyLine(Buffer.concat(pending), resultFields);
		}
		return { info: toInfo(filePath, fileMtime, resultFields), state, resumedFrom: start };
	} catch {
		return null;
	} finally {
		await fh.close().catch(() => {});
	}
}
