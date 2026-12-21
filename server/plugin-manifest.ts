import type { PluginRequires, UiArrangeOp, UiContribution, UiPluginUi } from "../shared/protocol.js";
import { getAppVersion } from "./pkg-info.js";
import { ID_RE } from "./plugin-ui.js";
import { UI_SLOTS } from "./plugin-ui-slots.js";

function parseVer(v: string): [number, number, number] | null {
	const m = String(v ?? "")
		.trim()
		.match(/^(\d+)\.(\d+)\.(\d+)$/);
	if (!m) return null;
	return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function cmpVerTuple(a: [number, number, number], b: [number, number, number]): number {
	for (let i = 0; i < 3; i++) {
		if (a[i] !== b[i]) return a[i]! - b[i]!;
	}
	return 0;
}

export function satisfiesEnginesConstraint(constraint: string, current: string): boolean | null {
	const c = String(constraint ?? "").trim();
	let kind: ">=" | "^" | "=", req: string;
	if (c.startsWith(">=")) {
		kind = ">=";
		req = c.slice(2).trim();
	} else if (c.startsWith("^")) {
		kind = "^";
		req = c.slice(1).trim();
	} else if (c.startsWith("=")) {
		kind = "=";
		req = c.slice(1).trim();
	} else {
		kind = "=";
		req = c;
	}
	const r = parseVer(req);
	const cur = parseVer(current);
	if (!r || !cur) return null;
	if (kind === ">=") return cmpVerTuple(cur, r) >= 0;
	if (kind === "=") return cmpVerTuple(cur, r) === 0;
	return cur[0] === r[0] && cmpVerTuple(cur, r) >= 0;
}

export function readHostVersion(): string | null {
	const ver = getAppVersion();
	return ver ? ver : null;
}

/** 超过这个体积的 payload 不记指纹（避免超大载荷序列化/哈希开销）。 */
export const SETTING_TYPES = new Set(["text", "password", "number", "boolean", "select", "secret"]);

export const SETTING_OPTIONS_FROM = new Set(["models", "thinkingLevels"]);

export { UI_SLOTS };

export function parseRequires(raw: unknown): PluginRequires | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const o = raw as Record<string, unknown>;
	const out: PluginRequires = {};
	if (typeof o.hostApi === "number" && Number.isInteger(o.hostApi) && o.hostApi >= 1) out.hostApi = o.hostApi;
	if (Array.isArray(o.families)) {
		const fams = o.families
			.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
			.map((x) => x.trim())
			.slice(0, 8);
		if (fams.length) out.families = fams;
	}
	if (Array.isArray(o.plugins)) {
		const deps = o.plugins
			.filter((x): x is string => typeof x === "string" && ID_RE.test(x.trim()))
			.map((x) => x.trim())
			.slice(0, 16);
		if (deps.length) out.plugins = deps;
	}
	return out.hostApi !== undefined || out.families !== undefined || out.plugins !== undefined ? out : undefined;
}

export function sortByRequires(ids: string[], depsOf: (id: string) => string[]): { order: string[]; cyclic: string[] } {
	const indeg = new Map<string, number>();
	const edges = new Map<string, string[]>();
	const idSet = new Set(ids);
	for (const id of ids) {
		indeg.set(id, 0);
		edges.set(id, []);
	}
	for (const id of ids) {
		const seen = new Set<string>();
		for (const dep of depsOf(id)) {
			if (!idSet.has(dep) || dep === id || seen.has(dep)) continue;
			seen.add(dep);
			edges.get(dep)!.push(id);
			indeg.set(id, (indeg.get(id) ?? 0) + 1);
		}
	}
	const queue = ids.filter((id) => (indeg.get(id) ?? 0) === 0);
	const order: string[] = [];
	while (queue.length) {
		const cur = queue.shift()!;
		order.push(cur);
		for (const next of edges.get(cur) ?? []) {
			const d = (indeg.get(next) ?? 1) - 1;
			indeg.set(next, d);
			if (d === 0) queue.push(next);
		}
	}
	const ordered = new Set(order);
	return { order, cyclic: ids.filter((id) => !ordered.has(id)) };
}

export interface UiRuntimeUi {
	items: Map<string, UiContribution>;
	removed: Set<string>;
	arrange: UiArrangeOp[];
}

export function mergeUiPluginUi(base: UiPluginUi | undefined, rt: UiRuntimeUi | undefined): UiPluginUi | undefined {
	const items = new Map<string, UiContribution>();
	for (const it of base?.items ?? []) items.set(it.id, it);
	for (const it of rt?.items.values() ?? []) items.set(it.id, it);
	for (const id of rt?.removed ?? []) items.delete(id);
	const arrange = [...(base?.arrange ?? []), ...(rt?.arrange ?? [])];
	if (!items.size && !arrange.length) return undefined;
	return { items: [...items.values()], arrange };
}
