/** 插件诊断与日志：运行期/清单诊断的合并与插件日志缓冲；只依赖传入的最小宿主视图。 */
import { PLUGIN_LOG_CAP, PLUGIN_LOG_TEXT_MAX, type PluginLogEntry, type PluginLogLevel } from "../plugin-logs.js";
import { ID_RE } from "../plugin-ui.js";
import type { LoadedPlugin } from "./contracts.js";

/** 诊断与日志需要的最小宿主视图（由事件面/管理器装配）。 */
export interface PluginDiagnosticsHost {
	runtimeDiags: Map<string, string[]>;
	manifestDiags: Map<string, string[]>;
	pluginLogs: Map<string, PluginLogEntry[]>;
	loaded: Map<string, LoadedPlugin>;
}

export function pushRuntimeDiag(host: PluginDiagnosticsHost, pluginId: string, msg: string): void {
	if (!ID_RE.test(pluginId)) return;
	let arr = host.runtimeDiags.get(pluginId);
	if (!arr) host.runtimeDiags.set(pluginId, (arr = []));
	if (arr.includes(msg)) return;
	if (arr.length < 100) arr.push(msg);
	const p = host.loaded.get(pluginId);
	if (p) {
		const combined = diagnosticsOf(host, pluginId);
		if (combined) p.info.diagnostics = combined;
		else delete p.info.diagnostics;
	}
}
export function diagnosticsOf(host: PluginDiagnosticsHost, pluginId: string): string[] | undefined {
	const m = host.manifestDiags.get(pluginId) ?? [];
	const r = host.runtimeDiags.get(pluginId) ?? [];
	if (!m.length && !r.length) return undefined;
	return [...m, ...r].slice(0, 100);
}
export function appendPluginLog(
	host: PluginDiagnosticsHost,
	pluginId: string,
	level: PluginLogLevel,
	text: string,
): void {
	if (!ID_RE.test(pluginId)) return;
	let arr = host.pluginLogs.get(pluginId);
	if (!arr) host.pluginLogs.set(pluginId, (arr = []));
	arr.push({
		ts: Date.now(),
		level,
		text: text.length > PLUGIN_LOG_TEXT_MAX ? text.slice(0, PLUGIN_LOG_TEXT_MAX) : text,
	});
	if (arr.length > PLUGIN_LOG_CAP) arr.splice(0, arr.length - PLUGIN_LOG_CAP);
}
export function getPluginLogs(host: PluginDiagnosticsHost, pluginId: string): PluginLogEntry[] {
	return (host.pluginLogs.get(pluginId) ?? []).map((e) => ({ ...e }));
}
export function clearPluginLogs(host: PluginDiagnosticsHost, pluginId: string): void {
	if (!ID_RE.test(pluginId)) return;
	host.pluginLogs.set(pluginId, []);
}
