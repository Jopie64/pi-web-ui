import { promises as fsPromises } from "node:fs";
import { join } from "node:path";
import type { NativeCliConfig } from "../../../../../shared/protocol.js";
import { mapSessionsConcurrent } from "../../session-scan.js";
import { scanSessionListInfo, type SessionListInfo, type SessionListScanState } from "../../session-list-scan.js";
import { compareText } from "./order.js";
import { normalizePathKey } from "../../projects-schema.js";

/** 磁盘历史条目：`SessionListInfo` 在域内的窄面，只留列表要用的字段。 */
export interface HistoryEntry {
	id: string;
	title: string;
	cwd: string;
	updatedAt: number;
	/** 用户创作时间（最后一条用户消息）：左栏排序只用它，引擎输出不算。缺省回落 `updatedAt`。 */
	editedAt?: number;
	sessionFile: string;
	/** 会话里的消息条数（`sessions` 帧要原样带着，老列表靠它判「空会话」）。 */
	messageCount: number;
	/** CLI 转录的引擎配置：左栏据此把这一行当 CLI 行（扫描时从转录条目里读出来）。 */
	nativeCli?: NativeCliConfig;
	/** 渠道插件 ID（`keel/channel` 转录标记）：渠道会话历史行显示 QQ 等标签。 */
	channel?: string;
	/** 子代理家谱（子会话转录里的 `keel/subagent-link`）：历史行也带父子边。 */
	subagentParentSessionFile?: string;
	subagentParentSessionId?: string;
	subagentDepth?: number;
	/** 父会话自己的子代理登记数（`keel/subagent-child`）：跨会话文件夹的子代理也统计得到。 */
	subagentChildCount?: number;
}

export interface ScanHistoryInput {
	/** 某个项目的会话目录（只读这一层里的 `*.jsonl`）。 */
	root: string;
	/** 上一轮留下的续扫状态（`sessionFile → state`），命中就只读新增部分；没有就整份扫。 */
	state?: ReadonlyMap<string, SessionListScanState>;
	/** 最多返回多少条（按 `updatedAt` 降序取前 N）；不给就全量。 */
	limit?: number;
	/**
	 * 按 mtime 排序后，在 `limit` 之外多看几条（补足「前 N 条里有一半 cwd 对不上」的情况）。
	 * 不给时按 4 条算。
	 */
	scanOverscan?: number;
	/**
	 * 只保留**属于这个 cwd** 的会话（按转录头里的 `cwd` 归属）。
	 * 扁平会话根（`PI_CODING_AGENT_SESSION_DIR`）下所有项目共用一个目录，不传它就会把别的项目的历史
	 * 当成这个项目的（更糟：按项目删除时会把别人的转录删了）。头里没写 cwd 的条目无法归属，一并丢弃。
	 */
	matchCwd?: string;
}

export interface ScanHistoryResult {
	entries: HistoryEntry[];
	/** 本轮每个文件的续扫状态，下次原样作为 `state` 传回来即可增量续扫。 */
	states: Map<string, SessionListScanState>;
	/** 归一化后、`limit` 截断前的条数（`hasMore` 只能拿它与 `entries.length` 比）。 */
	total: number;
	/** 目录不存在 / 不可读：调用方据此区分「真没有历史」与「这次没读到」。 */
	skipped: boolean;
}

interface ScannedFile {
	entry: HistoryEntry;
	state: SessionListScanState;
}

function entryOf(info: SessionListInfo): HistoryEntry {
	return {
		id: info.id,
		title: info.name?.trim() || info.firstMessage.trim() || info.id,
		cwd: info.cwd,
		updatedAt: info.modified.getTime(),
		...(info.editedAt ? { editedAt: info.editedAt } : {}),
		sessionFile: info.path,
		// 老索引里读回来的扫描状态可能没有这个字段：缺了就按 0 条算，别出 `undefined`。
		messageCount: info.messageCount ?? 0,
		...(info.nativeCli ? { nativeCli: info.nativeCli } : {}),
		...(info.channel ? { channel: info.channel } : {}),
		// 子代理家谱（`keel/subagent-link` 扫描所得）：历史行也带上父子边。
		...(info.subagentParentSessionFile ? { subagentParentSessionFile: info.subagentParentSessionFile } : {}),
		...(info.subagentParentSessionId ? { subagentParentSessionId: info.subagentParentSessionId } : {}),
		...(typeof info.subagentDepth === "number" ? { subagentDepth: info.subagentDepth } : {}),
		// 父会话自己的子代理登记数（`keel/subagent-child`）：跨会话文件夹的子代理也统计得到。
		...(typeof info.subagentChildCount === "number" && info.subagentChildCount > 0
			? { subagentChildCount: info.subagentChildCount }
			: {}),
	};
}

async function scanFile(file: string, prev?: SessionListScanState): Promise<ScannedFile | null> {
	let mtime: number;
	try {
		mtime = (await fsPromises.stat(file)).mtimeMs;
	} catch {
		return null;
	}
	const scanned = await scanSessionListInfo(file, mtime, prev);
	if (!scanned?.info) return null;
	return { entry: entryOf(scanned.info), state: scanned.state };
}

/**
 * 项目历史会话列表的薄封装：枚举目录 → 逐个 `scanSessionListInfo` → 映射成 `HistoryEntry`。
 * 扫描规则、增量续扫、坏行容错都在 `session-list-scan.ts`，这里只做枚举 / 映射 / 排序。
 */
export async function scanHistory(input: ScanHistoryInput): Promise<ScanHistoryResult> {
	const states = new Map<string, SessionListScanState>();
	let names: string[];
	try {
		names = await fsPromises.readdir(input.root);
	} catch {
		return { entries: [], states, total: 0, skipped: true };
	}
	const files = names
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => join(input.root, name))
		.sort();
	// 2026-12-18 (keel 审计周 A)：目录里 394 条转录 3.5GB → 全扫 7.5s。先 stat 按 mtime 排序，
	// 只对「要展示的前 N 条」+「有上一轮 prev 状态、可续扫的」做扫描；不限量（undefined）照旧全量。
	const metas = await Promise.all(
		files.map(async (file) => {
			try {
				const st = await fsPromises.stat(file);
				return { file, mtime: st.mtimeMs, size: st.size };
			} catch {
				return null;
			}
		}),
	);
	const listed = metas.filter((m): m is { file: string; mtime: number; size: number } => m !== null);
	listed.sort((a, b) => b.mtime - a.mtime);
	const wanted =
		input.limit === undefined
			? listed.length
			: Math.max(0, Math.floor(input.limit)) + Math.max(0, input.scanOverscan ?? 4);
	const picked = listed.filter((m, i) => i < wanted || input.state?.get(m.file));
	const scanned = await mapSessionsConcurrent(
		picked.map((m) => m.file),
		(file) => scanFile(file, input.state?.get(file)),
		16,
	);
	const entries: HistoryEntry[] = [];
	for (const item of scanned) {
		if (!item) continue;
		entries.push(item.entry);
		// 续扫状态不受 limit 影响：这一轮没返回的文件下一轮照样能续扫。
		states.set(item.entry.sessionFile, item.state);
	}
	// 归属过滤在截断之前：扁平根里先挑出本项目的，`limit` 才是「本项目的前 N 条」。
	const matchKey = input.matchCwd ? normalizePathKey(input.matchCwd) : "";
	const owned = matchKey
		? entries.filter((entry) => Boolean(entry.cwd) && normalizePathKey(entry.cwd) === matchKey)
		: entries;
	owned.sort((a, b) =>
		a.updatedAt === b.updatedAt ? compareText(a.sessionFile, b.sessionFile) : b.updatedAt - a.updatedAt,
	);
	const cap = input.limit === undefined ? owned.length : Math.max(0, Math.floor(input.limit));
	// hasMore 的口径：前两版只看 entries.length < total，会被「没扫的候选」骗到——
	//   - 未扫描的候选里 = 什么都没扫（cwd 对不上 / 扫描失败），不该算进「本项目还有更多」；
	//   - 真正未扫的（没进 picked）才计入：不然生造按钮又删不掉。
	// 这样 `total > entries.length` 只在「确实还有没扫的文件」时为真，按钮才不会丢。
	const unscanned = Math.max(0, listed.length - picked.length);
	const total = owned.length + unscanned;
	const byRank = (a: HistoryEntry, b: HistoryEntry) =>
		a.updatedAt === b.updatedAt ? compareText(a.sessionFile, b.sessionFile) : b.updatedAt - a.updatedAt;
	let finalEntries = owned.slice(0, cap);
	// 2026-12-20: 子代理家谱整族补全 —— 父会话一行落在 limit 窗口内，它的子代理不管 mtime 排第几、
	// 是否被 cap 截掉，整族一并带上（不然父行在、孩子被 limit 截掉：26 条只看见 6 条）。
	if (input.limit !== undefined) {
		try {
			const norm = (x: unknown) => (typeof x === "string" ? x.toLowerCase().replace(/\\/g, "/").trim() : "");
			const baseOf = (x: string) => norm(x).split("/").pop() ?? "";
			const listedByFile = new Map<string, { file: string }>();
			const listedByBase = new Map<string, { file: string }>();
			for (const m of listed) {
				listedByFile.set(norm(m.file), m);
				listedByBase.set(baseOf(m.file), m);
			}
			const have = new Set(finalEntries.map((e) => e.sessionFile));
			const pf = new Set<string>();
			const ids = new Set<string>();
			const take = (entry: HistoryEntry) => {
				pf.add(norm(entry.sessionFile));
				if (entry.id) ids.add(String(entry.id).toLowerCase());
				have.add(entry.sessionFile);
			};
			finalEntries.forEach(take);
			const stateOf = async (file: string): Promise<SessionListScanState | undefined> => {
				const hit = states.get(file) ?? input.state?.get(file);
				if (hit) return hit;
				const item = await scanFile(file, input.state?.get(file));
				if (!item) return undefined;
				states.set(item.entry.sessionFile, item.state);
				return item.state;
			};
			const childFilesOf = (st: SessionListScanState | undefined): string[] => {
				const out: string[] = [];
				for (const child of Array.isArray(st?.subagentChildren) ? st.subagentChildren : []) {
					if (!child || typeof child !== "object") continue;
					if (typeof child.childSessionFile === "string" && child.childSessionFile) {
						const hit =
							listedByFile.get(norm(child.childSessionFile)) ?? listedByBase.get(baseOf(child.childSessionFile));
						if (hit) out.push(hit.file);
					} else if (typeof child.childSessionId === "string" && child.childSessionId) {
						const needle = `_${child.childSessionId.toLowerCase()}.jsonl`;
						for (const [base, m] of listedByBase) if (base.endsWith(needle)) out.push(m.file);
					}
				}
				return out;
			};
			// 1) 父会话自己的子代理登记表（keel/subagent-child，扫描状态里已解析）：无需去猜每个转录的 link 位置。
			// 2) link 只作为已扫描状态里的兜底（老父会话没有登记表时）。
			const queue = [...finalEntries];
			const queued = new Set(queue.map((e) => e.sessionFile));
			while (queue.length > 0) {
				const parent = queue.shift()!;
				const st = await stateOf(parent.sessionFile);
				if (!st) continue;
				for (const file of childFilesOf(st)) {
					if (queued.has(file)) continue;
					queued.add(file);
					if (have.has(file)) continue;
					let entry = owned.find((e) => e.sessionFile === file);
					if (!entry) {
						const item = await scanFile(file, input.state?.get(file));
						if (!item) continue;
						entry = item.entry;
						states.set(entry.sessionFile, item.state);
					}
					if (matchKey && normalizePathKey(entry.cwd || "") !== matchKey) continue;
					take(entry);
					finalEntries.push(entry);
					queue.push(entry);
				}
			}
			let changed = true;
			while (changed) {
				changed = false;
				for (const [file, st] of states) {
					if (have.has(file)) continue;
					const L = st?.subagentLink;
					if (!L) continue;
					const lp = norm(L.parentSessionFile);
					const li = typeof L.parentSessionId === "string" ? L.parentSessionId.toLowerCase() : "";
					if (!((lp && pf.has(lp)) || (li && ids.has(li)))) continue;
					const m = listedByFile.get(norm(file));
					if (!m || have.has(m.file)) continue;
					let entry = owned.find((e) => e.sessionFile === m.file) ?? finalEntries.find((e) => e.sessionFile === m.file);
					if (!entry) {
						const item = await scanFile(m.file, input.state?.get(m.file));
						if (!item) continue;
						entry = item.entry;
						states.set(entry.sessionFile, item.state);
					}
					if (matchKey && normalizePathKey(entry.cwd || "") !== matchKey) continue;
					take(entry);
					finalEntries.push(entry);
					changed = true;
				}
			}
			if (finalEntries.length > cap) finalEntries = finalEntries.slice().sort(byRank);
		} catch {}
	}
	return { entries: finalEntries, states, total, skipped: false };
}
