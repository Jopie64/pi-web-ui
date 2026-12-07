import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

export const DRAFT_TEXT_MAX = 20_000;
export const DRAFT_TTL_MS = 30 * 24 * 3600 * 1000;

export interface ComposerDraft {
	text: string;
	ts: number;
	updatedAt: number;
}

export function sessionIdFromTranscriptPath(p: string): string | undefined {
	const base = basename(p);
	if (!base.endsWith(".jsonl")) return undefined;
	const noExt = base.slice(0, -".jsonl".length);
	const i = noExt.indexOf("_");
	if (i < 0 || i + 1 >= noExt.length) return undefined;
	return noExt.slice(i + 1);
}

export function normalizeDraftText(text: string): string | undefined {
	const t = (text ?? "").slice(0, DRAFT_TEXT_MAX);
	return t.trim() ? t : undefined;
}

function isValidDraft(d: unknown): d is ComposerDraft {
	if (!d || typeof d !== "object") return false;
	const o = d as Record<string, unknown>;
	return typeof o.text === "string" && typeof o.ts === "number" && typeof o.updatedAt === "number";
}

function toDraftDbPath(filePath: string): string {
	const abs = resolve(filePath);
	if (/\.db$/i.test(abs)) return abs;
	return `${abs.replace(/\.json$/i, "")}.db`;
}

function openDraftsDb(dbPath: string): DatabaseSync {
	mkdirSync(dirname(dbPath), { recursive: true });
	const { DatabaseSync: NodeDatabaseSync } = createRequire(import.meta.url)(
		"node:sqlite",
	) as typeof import("node:sqlite");
	const db = new NodeDatabaseSync(dbPath);
	db.exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA synchronous = NORMAL;
		CREATE TABLE IF NOT EXISTS composer_drafts (
			session_id TEXT PRIMARY KEY,
			text TEXT NOT NULL,
			ts INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);
	`);
	return db;
}

interface DraftFileState {
	cache: Record<string, ComposerDraft> | null;
	clearedAt: Map<string, number>;
	/** 同一库只允许一条串行写链（多个 store 实例共用这份 state）。 */
	chain: Promise<unknown>;
}
const draftFiles = new Map<string, DraftFileState>();

export class ComposerDraftsStore {
	private readonly filePath: string;
	private readonly dbPath: string;
	private readonly state: DraftFileState;

	constructor(filePath: string) {
		this.filePath = resolve(filePath);
		this.dbPath = toDraftDbPath(this.filePath);
		const key = process.platform === "win32" ? this.dbPath.toLowerCase() : this.dbPath;
		let state = draftFiles.get(key);
		if (!state) {
			state = { cache: null, clearedAt: new Map(), chain: Promise.resolve() };
			draftFiles.set(key, state);
		}
		this.state = state;
	}

	private enqueue<T>(fn: () => T): Promise<T> {
		const next = this.state.chain.then(fn, fn);
		this.state.chain = next.catch(() => {});
		return next;
	}

	private readLegacyJson(now: number): Record<string, ComposerDraft> {
		let raw: Record<string, unknown> = {};
		try {
			raw = JSON.parse(readFileSync(this.filePath, "utf8")) as Record<string, unknown>;
		} catch (error) {
			if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			try {
				renameSync(this.filePath, `${this.filePath}.corrupt-${Date.now()}`);
				console.warn(`[composer-drafts] 草稿文件解析失败，已改名留存：${this.filePath}（丢草稿可重打，不留坏副本）`);
			} catch (renameError) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw renameError;
			}
			return {};
		}
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid composer drafts file");
		const kept: Record<string, ComposerDraft> = {};
		for (const [k, v] of Object.entries(raw)) {
			if (!isValidDraft(v)) continue;
			if (now - v.updatedAt > DRAFT_TTL_MS) continue;
			kept[k] = v;
		}
		return kept;
	}

	private async load(): Promise<Record<string, ComposerDraft>> {
		if (this.state.cache) return this.state.cache;
		return this.enqueue(() => {
			if (this.state.cache) return this.state.cache;
			const now = Date.now();
			const hasDb = existsSync(this.dbPath);
			if (!hasDb && this.filePath !== this.dbPath && existsSync(this.filePath)) {
				const migrated = this.readLegacyJson(now);
				const db = openDraftsDb(this.dbPath);
				try {
					const stmt = db.prepare(
						"INSERT OR REPLACE INTO composer_drafts (session_id, text, ts, updated_at) VALUES (?, ?, ?, ?)",
					);
					db.exec("BEGIN IMMEDIATE");
					try {
						for (const [sid, d] of Object.entries(migrated)) {
							stmt.run(sid, d.text, d.ts, d.updatedAt);
						}
						db.exec("COMMIT");
					} catch (err) {
						try {
							db.exec("ROLLBACK");
						} catch {}
						throw err;
					}
				} finally {
					db.close();
				}
				if (existsSync(this.filePath)) {
					try {
						renameSync(this.filePath, `${this.filePath}.migrated`);
					} catch {}
				}
				this.state.cache = migrated;
				return migrated;
			}
			let db: DatabaseSync;
			try {
				db = openDraftsDb(this.dbPath);
			} catch {
				try {
					renameSync(this.dbPath, `${this.dbPath}.corrupt-${Date.now()}`);
				} catch {}
				db = openDraftsDb(this.dbPath);
			}
			try {
				db.prepare("DELETE FROM composer_drafts WHERE ? - updated_at > ?").run(now, DRAFT_TTL_MS);
				const rows = db.prepare("SELECT session_id, text, ts, updated_at FROM composer_drafts").all() as Array<{
					session_id: string;
					text: string;
					ts: number;
					updated_at: number;
				}>;
				const kept: Record<string, ComposerDraft> = {};
				for (const r of rows) {
					kept[r.session_id] = { text: r.text, ts: r.ts, updatedAt: r.updated_at };
				}
				this.state.cache = kept;
				return kept;
			} finally {
				db.close();
			}
		});
	}

	private writeRow(sessionId: string, draft: ComposerDraft | null): Promise<void> {
		return this.enqueue(() => {
			const db = openDraftsDb(this.dbPath);
			try {
				if (draft) {
					db.prepare(
						"INSERT OR REPLACE INTO composer_drafts (session_id, text, ts, updated_at) VALUES (?, ?, ?, ?)",
					).run(sessionId, draft.text, draft.ts, draft.updatedAt);
				} else {
					db.prepare("DELETE FROM composer_drafts WHERE session_id = ?").run(sessionId);
				}
			} finally {
				db.close();
			}
			const next = { ...(this.state.cache ?? {}) };
			if (draft) next[sessionId] = draft;
			else delete next[sessionId];
			this.state.cache = next;
		});
	}

	/** 同步读内存镜像：快照构建等同步路径用（不触发磁盘读）。 */
	peek(sessionId: string): { text: string; ts: number } | undefined {
		if (!sessionId) return undefined;
		const d = this.state.cache?.[sessionId];
		return d ? { text: d.text, ts: d.ts } : undefined;
	}

	/** 构造即预加载：`peek()` 在加载完成前返回空，避免首屏快照等待磁盘。 */
	warm(): void {
		void this.load().catch(() => {});
	}

	async get(sessionId: string): Promise<{ text: string; ts: number } | undefined> {
		if (!sessionId) return undefined;
		const d = (await this.load())[sessionId];
		return d ? { text: d.text, ts: d.ts } : undefined;
	}

	async save(sessionId: string, text: string, ts: number): Promise<void> {
		if (!sessionId || !Number.isFinite(ts)) return;
		const cut = this.state.clearedAt.get(sessionId);
		if (cut !== undefined && ts <= cut) return;
		const map = await this.load();
		const prev = map[sessionId];
		if (prev && prev.ts > ts) return;
		const norm = normalizeDraftText(text);
		if (norm === undefined) {
			if (map[sessionId] !== undefined) {
				await this.writeRow(sessionId, null);
			}
			this.state.clearedAt.set(sessionId, ts);
			return;
		}
		if (prev && prev.ts === ts && prev.text === norm) return;
		await this.writeRow(sessionId, { text: norm, ts, updatedAt: Date.now() });
	}

	async clear(sessionId: string): Promise<void> {
		if (!sessionId) return;
		const map = await this.load();
		const prevTs = map[sessionId]?.ts ?? 0;
		if (map[sessionId] !== undefined) {
			await this.writeRow(sessionId, null);
		}
		this.state.clearedAt.set(sessionId, Math.max(this.state.clearedAt.get(sessionId) ?? 0, prevTs, Date.now()));
	}

	async pruneSessionFile(sessionPath: string): Promise<void> {
		const id = sessionIdFromTranscriptPath(sessionPath);
		if (id) await this.clear(id);
	}
}
