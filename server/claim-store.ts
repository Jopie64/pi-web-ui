import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { normalizeTouchPath, type TouchedFile } from "./conversation-touches.js";

export const CLAIM_TTL_MS = 30 * 60 * 1000;
export const CLAIM_TTL_MIN_MS = 60 * 1000;
export const CLAIM_TTL_MAX_MS = 8 * 60 * 60 * 1000;
const CLAIMS_FILE_VERSION = 1;

export interface Claim {
	path: string;
	ownerConvId: string;
	ownerTitle: string;
	note?: string;
	claimedAt: number;
	expiresAt: number;
}

export interface ClaimView {
	path: string;
	ownerTitle: string;
	note?: string;
}

export interface ClaimInput {
	path: string;
	note?: string;
	ttlMs?: number;
}

function cwdKey(cwd: string): string {
	try {
		return resolve(cwd);
	} catch {
		return cwd;
	}
}

export function resolveClaimPath(raw: string, cwd: string): string | undefined {
	if (typeof raw !== "string" || !raw.trim()) return undefined;
	let abs: string;
	try {
		abs = resolve(cwd, normalizeTouchPath(raw));
	} catch {
		return undefined;
	}
	const root = cwdKey(cwd);
	if (abs !== root && !abs.startsWith(root + sep)) return undefined;
	return abs;
}

function isValidClaim(c: unknown): c is Claim {
	if (!c || typeof c !== "object") return false;
	const o = c as Record<string, unknown>;
	return (
		typeof o.path === "string" &&
		!!o.path &&
		typeof o.ownerConvId === "string" &&
		!!o.ownerConvId &&
		typeof o.ownerTitle === "string" &&
		typeof o.claimedAt === "number" &&
		typeof o.expiresAt === "number"
	);
}

function toClaimDbPath(filePath: string): string {
	const abs = resolve(filePath);
	if (/\.db$/i.test(abs)) return abs;
	return `${abs.replace(/\.json$/i, "")}.db`;
}

function openClaimsDb(dbPath: string): DatabaseSync {
	mkdirSync(dirname(dbPath), { recursive: true });
	const { DatabaseSync: NodeDatabaseSync } = createRequire(import.meta.url)(
		"node:sqlite",
	) as typeof import("node:sqlite");
	const db = new NodeDatabaseSync(dbPath);
	db.exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA synchronous = NORMAL;
		CREATE TABLE IF NOT EXISTS claims (
			cwd_key TEXT NOT NULL,
			path TEXT NOT NULL,
			owner_conv_id TEXT NOT NULL,
			owner_title TEXT NOT NULL,
			note TEXT,
			claimed_at INTEGER NOT NULL,
			expires_at INTEGER NOT NULL,
			PRIMARY KEY (cwd_key, path)
		);
		CREATE INDEX IF NOT EXISTS idx_claims_owner ON claims(owner_conv_id);
		CREATE INDEX IF NOT EXISTS idx_claims_expires ON claims(expires_at);
	`);
	return db;
}

export class ClaimStore {
	private tables = new Map<string, Claim[]>();
	private readonly dbPath: string;
	private chain: Promise<unknown> = Promise.resolve();

	constructor(private file: string) {
		this.dbPath = toClaimDbPath(file);
		this.load();
	}

	async claim(
		cwd: string,
		owner: { convId: string; title: string },
		inputs: ClaimInput[],
		now = Date.now(),
	): Promise<{ claimed: Claim[]; conflicts: { path: string; claim: Claim }[] }> {
		const key = cwdKey(cwd);
		this.sweepTable(key, now);
		const table = this.tables.get(key) ?? [];
		const claimed: Claim[] = [];
		const conflicts: { path: string; claim: Claim }[] = [];
		for (const input of inputs) {
			const abs = resolveClaimPath(input.path, cwd);
			if (!abs) continue;
			const ttl =
				typeof input.ttlMs === "number" && Number.isFinite(input.ttlMs)
					? Math.min(CLAIM_TTL_MAX_MS, Math.max(CLAIM_TTL_MIN_MS, Math.floor(input.ttlMs)))
					: CLAIM_TTL_MS;
			const existing = table.find((c) => c.path === abs);
			if (existing && existing.ownerConvId !== owner.convId) {
				conflicts.push({ path: abs, claim: { ...existing } });
				continue;
			}
			const row: Claim = {
				path: abs,
				ownerConvId: owner.convId,
				ownerTitle: owner.title,
				...(typeof input.note === "string" && input.note.trim() ? { note: input.note.trim().slice(0, 200) } : {}),
				claimedAt: existing?.claimedAt ?? now,
				expiresAt: now + ttl,
			};
			if (existing) Object.assign(existing, row);
			else table.push(row);
			claimed.push({ ...row });
		}
		this.tables.set(key, table);
		await this.save();
		return { claimed, conflicts };
	}

	async release(cwd: string, ownerConvId: string, paths?: string[], now = Date.now()): Promise<number> {
		const key = cwdKey(cwd);
		this.sweepTable(key, now);
		const table = this.tables.get(key) ?? [];
		let drop: Set<string> | null = null;
		if (Array.isArray(paths) && paths.length > 0) {
			drop = new Set();
			for (const p of paths) {
				const abs = resolveClaimPath(p, cwd);
				if (abs) drop.add(abs);
			}
		}
		const before = table.length;
		this.tables.set(
			key,
			table.filter((c) => c.ownerConvId !== ownerConvId || (drop !== null && !drop.has(c.path))),
		);
		const n = before - (this.tables.get(key)?.length ?? 0);
		if (n > 0) await this.save();
		return n;
	}

	async releaseByOwner(ownerConvId: string, now = Date.now()): Promise<number> {
		let n = 0;
		let swept = false;
		for (const [key, table] of this.tables) {
			swept = this.sweepTable(key, now) || swept;
			const kept = (this.tables.get(key) ?? table).filter((c) => c.ownerConvId !== ownerConvId);
			n += table.length - kept.length;
			this.tables.set(key, kept);
		}
		if (n > 0 || swept) await this.save();
		return n;
	}

	async touch(ownerConvId: string, now = Date.now()): Promise<number> {
		let n = 0;
		let swept = false;
		for (const [key, table] of this.tables) {
			swept = this.sweepTable(key, now) || swept;
			for (const c of this.tables.get(key) ?? table) {
				if (c.ownerConvId === ownerConvId) {
					c.expiresAt = now + CLAIM_TTL_MS;
					n++;
				}
			}
		}
		if (n > 0 || swept) await this.save();
		return n;
	}

	list(cwd: string, now = Date.now()): Claim[] {
		const key = cwdKey(cwd);
		// 读侧的过期清理改不了真相的内容（过期的本来就该消失）：排队写即可，不阻塞。
		if (this.sweepTable(key, now)) this.queueSave();
		return (this.tables.get(key) ?? []).map((c) => ({ ...c }));
	}

	/** 只做内存清理，返回「内存被改过」，由调用方按同步/异步路径决定怎么落盘。 */
	private sweepTable(key: string, now: number): boolean {
		const table = this.tables.get(key);
		if (!table || table.length === 0) return false;
		const kept = table.filter((c) => c.expiresAt > now);
		if (kept.length === table.length) return false;
		this.tables.set(key, kept);
		return true;
	}

	private load(): void {
		try {
			if (existsSync(this.dbPath)) {
				const db = openClaimsDb(this.dbPath);
				try {
					const rows = db
						.prepare("SELECT cwd_key, path, owner_conv_id, owner_title, note, claimed_at, expires_at FROM claims")
						.all() as Array<{
						cwd_key: string;
						path: string;
						owner_conv_id: string;
						owner_title: string;
						note: string | null;
						claimed_at: number;
						expires_at: number;
					}>;
					for (const r of rows) {
						let list = this.tables.get(r.cwd_key);
						if (!list) {
							list = [];
							this.tables.set(r.cwd_key, list);
						}
						list.push({
							path: r.path,
							ownerConvId: r.owner_conv_id,
							ownerTitle: r.owner_title,
							...(typeof r.note === "string" && r.note ? { note: r.note } : {}),
							claimedAt: r.claimed_at,
							expiresAt: r.expires_at,
						});
					}
				} finally {
					db.close();
				}
				return;
			}
		} catch {
			this.tables.clear();
			return;
		}
		let raw = "";
		try {
			raw = readFileSync(this.file, "utf8");
		} catch {
			return;
		}
		try {
			const data = JSON.parse(raw) as { version?: unknown; tables?: unknown };
			if (!data || typeof data !== "object" || data.version !== CLAIMS_FILE_VERSION) return;
			if (!data.tables || typeof data.tables !== "object") return;
			for (const [key, rows] of Object.entries(data.tables as Record<string, unknown>)) {
				if (!Array.isArray(rows)) continue;
				const valid = rows.filter(isValidClaim).map((c) => ({
					...c,
					note: typeof c.note === "string" ? c.note : undefined,
				}));
				if (valid.length > 0) this.tables.set(key, valid);
			}
			if (this.tables.size > 0 && this.file !== this.dbPath) {
				this.writeAllToDb(this.tables);
				try {
					renameSync(this.file, `${this.file}.migrated`);
				} catch {}
			}
		} catch {
			this.tables.clear();
		}
	}

	private writeAllToDb(snapshot: Map<string, Claim[]>): void {
		const db = openClaimsDb(this.dbPath);
		try {
			const ins = db.prepare(
				"INSERT INTO claims (cwd_key, path, owner_conv_id, owner_title, note, claimed_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
			);
			db.exec("BEGIN IMMEDIATE");
			try {
				db.exec("DELETE FROM claims");
				for (const [key, list] of snapshot) {
					for (const c of list) {
						ins.run(key, c.path, c.ownerConvId, c.ownerTitle, c.note ?? null, c.claimedAt, c.expiresAt);
					}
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
	}

	/** 真值落盘：等到写完才返回（失败静默，与原契约一致）。 */
	private save(): Promise<void> {
		const snapshot = new Map<string, Claim[]>();
		for (const [k, list] of this.tables) {
			snapshot.set(
				k,
				list.map((c) => ({ ...c })),
			);
		}
		const run = () => {
			try {
				this.writeAllToDb(snapshot);
			} catch {}
		};
		const chained = this.chain.then(run, run);
		this.chain = chained.catch(() => {});
		return chained;
	}

	/** 读侧触发的清理：排队写，不等待。 */
	private queueSave(): void {
		void this.save();
	}
}

export function matchClaims(
	touches: TouchedFile[],
	claims: Claim[],
	cwd: string,
): { touch: TouchedFile; claim: Claim }[] {
	if (!Array.isArray(touches) || !Array.isArray(claims) || touches.length === 0 || claims.length === 0) return [];
	const byPath = new Map(claims.map((c) => [c.path, c]));
	const out: { touch: TouchedFile; claim: Claim }[] = [];
	for (const t of touches) {
		let abs: string;
		try {
			abs = resolve(cwd, normalizeTouchPath(t.path));
		} catch {
			continue;
		}
		const hit = byPath.get(abs);
		if (hit) out.push({ touch: t, claim: hit });
	}
	return out;
}

function sidecarPath(sessionFile: string): string {
	return `${sessionFile}.touches.json`;
}

export function removeTouchSidecar(sessionFile: string | undefined): void {
	if (typeof sessionFile !== "string" || !sessionFile) return;
	try {
		unlinkSync(sidecarPath(sessionFile));
	} catch {}
}
