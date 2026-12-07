import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Cron } from "croner";
import { createSerializedJsonWriter, type SerializedJsonWriter } from "./serialized-json-writer.js";

export interface CronParts {
	minute: number[];
	hour: number[];
	dom: number[];
	month: number[];
	dow: number[];
	/** 归一化后的 5 字段表达式（供 croner O(1) 跳算使用）。 */
	spec?: string;
}

const MONTH_NAMES: Record<string, number> = {
	jan: 1,
	feb: 2,
	mar: 3,
	apr: 4,
	may: 5,
	jun: 6,
	jul: 7,
	aug: 8,
	sep: 9,
	oct: 10,
	nov: 11,
	dec: 12,
};
const DOW_NAMES: Record<string, number> = {
	sun: 0,
	mon: 1,
	tue: 2,
	wed: 3,
	thu: 4,
	fri: 5,
	sat: 6,
};

export function parseCronField(raw: string, min: number, max: number, names?: Record<string, number>): number[] | null {
	const src = String(raw ?? "")
		.trim()
		.toLowerCase();
	if (!src) return null;
	const out = new Set<number>();
	const num = (tok: string): number | null => {
		const t = tok.trim();
		if (!t) return null;
		if (names && t in names) return names[t]!;
		if (!/^\d+$/.test(t)) return null;
		let n = Number(t);
		if (n === 7 && min === 0 && max === 6) n = 0;
		if (!Number.isInteger(n) || n < min || n > max) return null;
		return n;
	};
	for (const part of src.split(",")) {
		const p = part.trim();
		if (!p) return null;
		const step = p.split("/");
		if (step.length === 2) {
			const every = num(step[1]!);
			if (every === null || every <= 0) return null;
			let lo = min;
			let hi = max;
			if (step[0] !== "" && step[0] !== "*") {
				const range = step[0]!.split("-");
				if (range.length > 2) return null;
				const a = num(range[0]!);
				if (a === null) return null;
				lo = a;
				if (range.length === 2) {
					const b = num(range[1]!);
					if (b === null || b < a) return null;
					hi = b;
				}
			}
			for (let v = lo; v <= hi; v += every) out.add(v);
			continue;
		}
		if (step.length > 2) return null;
		if (p === "*") {
			for (let v = min; v <= max; v++) out.add(v);
			continue;
		}
		if (p.includes("-")) {
			const range = p.split("-");
			if (range.length !== 2) return null;
			const a = num(range[0]!);
			const b = num(range[1]!);
			if (a === null || b === null || b < a) return null;
			for (let v = a; v <= b; v++) out.add(v);
			continue;
		}
		const n = num(p);
		if (n === null) return null;
		out.add(n);
	}
	if (out.size === 0) return null;
	return [...out].sort((a, b) => a - b);
}

export function isValidTimeZone(tz: string): boolean {
	const s = String(tz ?? "").trim();
	if (!s) return false;
	try {
		new Intl.DateTimeFormat(undefined, { timeZone: s });
		return true;
	} catch {
		return false;
	}
}

export function parseCronSpec(spec: string): CronParts | null {
	const fields = String(spec ?? "")
		.trim()
		.split(/\s+/);
	if (fields.length !== 5) return null;
	const minute = parseCronField(fields[0]!, 0, 59);
	const hour = parseCronField(fields[1]!, 0, 23);
	const dom = parseCronField(fields[2]!, 1, 31);
	const month = parseCronField(fields[3]!, 1, 12, MONTH_NAMES);
	const dow = parseCronField(fields[4]!, 0, 6, DOW_NAMES);
	if (!minute || !hour || !dom || !month || !dow) return null;
	return { minute, hour, dom, month, dow, spec: fields.join(" ") };
}

function cronSpecFromParts(parts: CronParts): string {
	if (parts.spec) return parts.spec;
	const fmt = (vals: number[], min: number, max: number) => (vals.length === max - min + 1 ? "*" : vals.join(","));
	return [
		fmt(parts.minute, 0, 59),
		fmt(parts.hour, 0, 23),
		fmt(parts.dom, 1, 31),
		fmt(parts.month, 1, 12),
		fmt(parts.dow, 0, 6),
	].join(" ");
}

export function nextCronFire(parts: CronParts, fromMs: number, timezone?: string): number | null {
	const base = Number(fromMs);
	if (!Number.isFinite(base)) return null;
	try {
		const tz = timezone?.trim() || undefined;
		const expr = cronSpecFromParts(parts);
		const job = new Cron(expr, {
			paused: true,
			...(tz ? { timezone: tz } : {}),
		});
		// 保持「严格下一分钟起算」语义：对齐到当前分钟末尾再让 croner 跳算。
		const anchor = Math.floor(base / 60000) * 60000 + 59999;
		const next = job.nextRun(new Date(anchor));
		return next ? next.getTime() : null;
	} catch {
		return null;
	}
}

export const MAX_TIMEOUT_MS = 2_147_483_647;

export function armDelay(nextAtMs: number, nowMs: number, maxChunkMs = 6 * 60 * 60 * 1000): number {
	const raw = Math.max(0, Number(nextAtMs) - Number(nowMs));
	if (!Number.isFinite(raw)) return 0;
	return Math.min(raw, Math.max(1, Math.min(maxChunkMs, MAX_TIMEOUT_MS)));
}

export interface PersistentScheduleRecord {
	spec: string;
	catchUp: "skip" | "once";
	label?: string;
	lastRun?: number;
	createdAt: number;
}

/** 状态目录里的持久任务表（代码目录可重建，定时任务的 lastRun 不能丢） */
export function scheduleFile(stateDir: string): string {
	return join(stateDir, "schedules.json");
}

/**
 * `host.schedule()` 是同步 API（返回 `off`），保存只能排队：同文件有序、不阻塞，
 * 并保留「已登记未落盘」视图，让紧跟 `save()` 的 `load()` 不会读到旧表。
 * 关停与测试用 `flushScheduleRecords()` 等落定。
 */
const writers = new Map<string, SerializedJsonWriter>();
const queuedRecords = new Map<string, Record<string, PersistentScheduleRecord>>();

function writerFor(file: string): SerializedJsonWriter {
	let writer = writers.get(file);
	if (!writer) {
		writer = createSerializedJsonWriter(file, { label: "schedules.json" });
		writers.set(file, writer);
	}
	return writer;
}

/** 等排队中的任务表写落地。 */
export async function flushScheduleRecords(stateDir?: string): Promise<void> {
	const files = stateDir ? [scheduleFile(stateDir)] : [...writers.keys()];
	await Promise.all(files.map((file) => writers.get(file)?.flush() ?? Promise.resolve()));
}

export function loadScheduleRecords(stateDir: string): Record<string, PersistentScheduleRecord> {
	const file = scheduleFile(stateDir);
	const queued = queuedRecords.get(file);
	if (queued) return JSON.parse(JSON.stringify(queued)) as Record<string, PersistentScheduleRecord>;
	try {
		const parsed = JSON.parse(readFileSync(scheduleFile(stateDir), "utf8")) as {
			v?: unknown;
			schedules?: unknown;
		};
		if (!parsed || typeof parsed !== "object" || parsed.schedules === null || typeof parsed.schedules !== "object") {
			return {};
		}
		const out: Record<string, PersistentScheduleRecord> = {};
		for (const [id, r] of Object.entries(parsed.schedules as Record<string, unknown>)) {
			if (!r || typeof r !== "object") continue;
			const rec = r as Record<string, unknown>;
			if (typeof rec.spec !== "string" || !rec.spec) continue;
			out[id] = {
				spec: rec.spec,
				catchUp: rec.catchUp === "once" ? "once" : "skip",
				...(typeof rec.label === "string" && rec.label ? { label: rec.label } : {}),
				...(typeof rec.lastRun === "number" && Number.isFinite(rec.lastRun) ? { lastRun: rec.lastRun } : {}),
				createdAt: typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : Date.now(),
			};
		}
		return out;
	} catch {
		return {};
	}
}

export function saveScheduleRecords(stateDir: string, records: Record<string, PersistentScheduleRecord>): void {
	const file = scheduleFile(stateDir);
	try {
		const snapshot = JSON.parse(JSON.stringify(records)) as Record<string, PersistentScheduleRecord>;
		queuedRecords.set(file, snapshot);
		const settled = writerFor(file).writeNow({ v: 1, schedules: snapshot });
		const clear = (): void => {
			if (queuedRecords.get(file) === snapshot) queuedRecords.delete(file);
		};
		settled.then(clear, (err: unknown) => {
			clear();
			console.error(`[plugin-schedule] persist failed (${stateDir}):`, err);
		});
	} catch (err) {
		console.error(`[plugin-schedule] persist failed (${stateDir}):`, err);
	}
}
