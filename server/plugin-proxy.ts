import { join, resolve } from "node:path";
import { isInsideRoots } from "./path-boundary.js";
import { ID_RE } from "./plugin-ui.js";

export function resolvePluginClientFile(pluginsDir: string, id: string, rest: string): string | null {
	if (!ID_RE.test(id)) return null;
	const root = resolve(join(pluginsDir, id, "client"));
	if (!isInsideRoots(rest, [root], root)) return null;
	return resolve(root, rest);
}

export function resolvePluginSharedFile(sharedDir: string, rest: string): string | null {
	const root = resolve(sharedDir);
	if (!isInsideRoots(rest, [root], root)) return null;
	return resolve(root, rest);
}

export const PROXY_RESERVED_PREFIXES = [
	"/api",
	"/ws",
	"/plugins",
	"/plugins-api",
	"/plugins-shared",
	"/assets",
	"/icons",
	"/themes",
] as const;

export interface PluginProxyTarget {
	host: string;
	port: number;
}

export function normalizeProxyPrefix(prefix: string): string | null {
	if (typeof prefix !== "string") return null;
	let p = prefix.trim();
	if (!p.startsWith("/") || p.length < 2) return null;
	while (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
	if (!/^[A-Za-z0-9/_-]+$/.test(p) || p.includes("//")) return null;
	const lower = p.toLowerCase();
	for (const r of PROXY_RESERVED_PREFIXES) {
		if (lower === r || lower.startsWith(`${r}/`)) return null;
	}
	return lower;
}

export function normalizeProxyTarget(target: unknown): PluginProxyTarget | null {
	const port = typeof target === "number" ? target : (target as { port?: unknown })?.port;
	const hostRaw =
		typeof target === "number" ? "127.0.0.1" : String((target as { host?: unknown })?.host ?? "127.0.0.1");
	const host = hostRaw.trim().toLowerCase();
	if (host !== "127.0.0.1" && host !== "localhost") return null;
	if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) return null;
	return { host: "127.0.0.1", port: port as number };
}

export function matchProxyPrefix(path: string, prefixes: Iterable<string>): string | undefined {
	let best: string | undefined;
	for (const p of prefixes) {
		if (path === p || path.startsWith(`${p}/`)) {
			if (!best || p.length > best.length) best = p;
		}
	}
	return best;
}
