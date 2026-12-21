/**
 * 插件日志：等级归一、文本截断、宿主日志请求 / 回包的线上类型。
 * 从 server/plugins.ts 拆出（纯函数与类型）。
 */

export type PluginLogLevel = "debug" | "info" | "warn" | "error";

export interface PluginLogEntry {
	ts: number;
	level: PluginLogLevel;
	text: string;
}

export const PLUGIN_LOG_CAP = 200;
export const PLUGIN_LOG_TEXT_MAX = 500;

const PLUGIN_LOG_LEVELS: ReadonlySet<string> = new Set(["debug", "info", "warn", "error"]);

export function normalizePluginLogLevel(first: unknown): PluginLogLevel {
	return typeof first === "string" && PLUGIN_LOG_LEVELS.has(first) ? (first as PluginLogLevel) : "info";
}

export function formatPluginLogText(args: unknown[]): string {
	const parts = args.map((a) => {
		if (typeof a === "string") return a;
		try {
			const s = JSON.stringify(a);
			return typeof s === "string" ? s : String(a);
		} catch {
			try {
				return String(a);
			} catch {
				return "[unprintable]";
			}
		}
	});
	const text = parts.join(" ");
	return text.length > PLUGIN_LOG_TEXT_MAX ? text.slice(0, PLUGIN_LOG_TEXT_MAX) : text;
}

export const PLUGIN_LOGS_HOST_KEY = "__host";

export interface PluginLogsWireUp {
	__host: "logs";
	op: "get" | "clear";
}

export interface PluginLogsWireDown {
	__host: "logs";
	logs: PluginLogEntry[];
	cleared?: boolean;
}

export function isPluginLogsRequest(p: unknown): p is PluginLogsWireUp {
	if (!p || typeof p !== "object") return false;
	const o = p as Record<string, unknown>;
	return o[PLUGIN_LOGS_HOST_KEY] === "logs" && (o.op === "get" || o.op === "clear" || o.op === undefined);
}
