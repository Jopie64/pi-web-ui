/**
 * 插件的三类注册表：AI 工具 / 行内标记 / 斜杠命令。
 * 从 server/plugins.ts 拆出；表本身仍归 PluginManager（端口 PluginRegistriesHost）。
 */
import { isBuiltinMarker, registerMarker, unregisterMarker, type MarkerTool } from "./markers/index.js";
import type { UiPluginAgentTool } from "../shared/protocol.js";
import type { PluginAgentTool, PluginCommandDef, PluginMarkerDef } from "./plugins.js";

export interface PluginRegistriesHost {
	agentTools(): Map<string, Map<string, PluginAgentTool>>;
	pluginMarkers(): Map<string, Map<string, MarkerTool<unknown>>>;
	pluginCommands(): Map<string, Map<string, PluginCommandDef>>;
	pushRuntimeDiag(pluginId: string, msg: string): void;
	notifyAgentToolsChanged(): void;
	notifyMarkersChanged(): void;
	notifyCommandsChanged(): void;
}

export function pluginAgentToolsSnapshot(host: PluginRegistriesHost, pluginId: string): UiPluginAgentTool[] {
	const table = host.agentTools().get(pluginId);
	if (!table) return [];
	return [...table.values()]
		.map((t) => ({
			name: t.name,
			...(t.label ? { label: t.label } : {}),
			...(t.description ? { description: t.description } : {}),
		}))
		.sort((a, b) => a.name.localeCompare(b.name));
}

export function pluginAgentToolsGrouped(
	host: PluginRegistriesHost,
): { pluginId: string; tools: UiPluginAgentTool[] }[] {
	const out: { pluginId: string; tools: UiPluginAgentTool[] }[] = [];
	for (const pid of [...host.agentTools().keys()].sort()) {
		const tools = pluginAgentToolsSnapshot(host, pid);
		if (tools.length) out.push({ pluginId: pid, tools });
	}
	return out;
}

export function pluginAgentTools(host: PluginRegistriesHost): PluginAgentTool[] {
	const out: PluginAgentTool[] = [];
	for (const [pid, table] of [...host.agentTools().entries()].sort(([a], [b]) => a.localeCompare(b))) {
		for (const tool of table.values()) {
			out.push({ ...tool, pluginId: pid });
		}
	}
	return out;
}
export function registerPluginAgentTool(
	host: PluginRegistriesHost,
	pluginId: string,
	tool: PluginAgentTool,
): () => void {
	if (!tool || typeof tool.execute !== "function" || !tool.name || !tool.description) {
		console.error(`[plugin:${pluginId}] registerAgentTool: 缺少 name/description/execute，忽略`);
		host.pushRuntimeDiag(pluginId, "registerAgentTool: missing name/description/execute, ignored");
		return () => {};
	}
	for (const [pid, other] of host.agentTools()) {
		if (pid !== pluginId && other.has(tool.name)) {
			console.error(`[plugin:${pluginId}] AI 工具 "${tool.name}" 已被插件 ${pid} 注册，忽略重复`);
			host.pushRuntimeDiag(pluginId, `agent tool "${tool.name}": already registered by plugin ${pid}, ignored`);
			return () => {};
		}
	}
	let table = host.agentTools().get(pluginId);
	if (!table) host.agentTools().set(pluginId, (table = new Map()));
	if (table.has(tool.name)) {
		console.error(`[plugin:${pluginId}] AI 工具 "${tool.name}" 重复注册，忽略`);
		host.pushRuntimeDiag(pluginId, `agent tool "${tool.name}": duplicate registration, ignored`);
		return () => {};
	}
	table.set(tool.name, tool);
	console.log(`[plugin:${pluginId}] registered AI tool: ${tool.name}`);
	try {
		host.notifyAgentToolsChanged();
	} catch (err) {
		console.error("[plugins] onAgentToolsChanged failed:", err);
	}
	return () => {
		if (table.delete(tool.name)) {
			if (table.size === 0) host.agentTools().delete(pluginId);
			try {
				host.notifyAgentToolsChanged();
			} catch {}
		}
	};
}

export function registerPluginMarker(
	host: PluginRegistriesHost,
	pluginId: string,
	marker: PluginMarkerDef<unknown>,
): () => void {
	if (!marker || typeof marker !== "object") {
		console.error(`[plugin:${pluginId}] registerMarker: 缺少 marker 参数，忽略`);
		host.pushRuntimeDiag(pluginId, "registerMarker: missing marker parameter, ignored");
		return () => {};
	}
	const name = String(marker.name ?? "").trim();
	if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) {
		console.error(
			`[plugin:${pluginId}] registerMarker: 非法名称「${marker.name}」（需英文字母开头，只允许字母数字_-），忽略`,
		);
		host.pushRuntimeDiag(pluginId, `registerMarker: invalid name "${String(marker.name ?? "").slice(0, 32)}", ignored`);
		return () => {};
	}
	if (isBuiltinMarker(name)) {
		console.error(`[plugin:${pluginId}] registerMarker: 名称「${name}」为系统内置标记保留名称，忽略冲突注册`);
		host.pushRuntimeDiag(pluginId, `registerMarker: "${name}" conflicts with built-in marker, ignored`);
		return () => {};
	}
	if (typeof marker.apply !== "function") {
		console.error(`[plugin:${pluginId}] registerMarker: ${name} 缺少 apply 函数，忽略`);
		host.pushRuntimeDiag(pluginId, `marker "${name}": missing apply function, ignored`);
		return () => {};
	}
	if (!Array.isArray(marker.guidance) || marker.guidance.length === 0) {
		console.error(`[plugin:${pluginId}] registerMarker: ${name} 缺少 guidance 引导说明，忽略`);
		host.pushRuntimeDiag(pluginId, `marker "${name}": missing guidance, ignored`);
		return () => {};
	}
	for (const [pid, other] of host.pluginMarkers()) {
		if (pid !== pluginId && other.has(name)) {
			console.error(`[plugin:${pluginId}] 标记 "${name}" 已被插件 ${pid} 注册，忽略重复`);
			host.pushRuntimeDiag(pluginId, `marker "${name}": already registered by plugin ${pid}, ignored`);
			return () => {};
		}
	}
	let table = host.pluginMarkers().get(pluginId);
	if (!table) host.pluginMarkers().set(pluginId, (table = new Map()));
	if (table.has(name)) {
		console.error(`[plugin:${pluginId}] 标记 "${name}" 重复注册，忽略`);
		host.pushRuntimeDiag(pluginId, `marker "${name}": duplicate registration, ignored`);
		return () => {};
	}

	const markerTool: MarkerTool = {
		name,
		label: marker.label ? String(marker.label).slice(0, 80) : undefined,
		pluginId,
		guidance: [...marker.guidance],
		getGuidance: marker.getGuidance,
		apply: marker.apply as MarkerTool["apply"],
		overlay: marker.overlay,
		init: marker.init,
	};

	table.set(name, markerTool);
	registerMarker(markerTool);
	console.log(`[plugin:${pluginId}] registered inline marker: ${name}`);

	try {
		host.notifyMarkersChanged();
	} catch (err) {
		console.error("[plugins] onMarkersChanged failed:", err);
	}

	return () => {
		if (table.delete(name)) {
			if (table.size === 0) host.pluginMarkers().delete(pluginId);
			unregisterMarker(name);
			try {
				host.notifyMarkersChanged();
			} catch {}
		}
	};
}

export function registerPluginCommand(host: PluginRegistriesHost, pluginId: string, cmd: PluginCommandDef): () => void {
	const name = String(cmd?.name ?? "").replace(/^\/+/, "");
	if (!/^[a-zA-Z][a-zA-Z0-9:_-]*$/.test(name)) {
		console.error(
			`[plugin:${pluginId}] registerCommand: 非法名称「${cmd?.name}」（需字母开头，允许字母数字:_-），忽略`,
		);
		host.pushRuntimeDiag(pluginId, `registerCommand: invalid name "${String(cmd?.name ?? "").slice(0, 32)}", ignored`);
		return () => {};
	}
	if (typeof cmd?.run !== "function") {
		console.error(`[plugin:${pluginId}] registerCommand: ${name} 缺少 run，忽略`);
		host.pushRuntimeDiag(pluginId, `command "/${name}": missing run, ignored`);
		return () => {};
	}
	for (const [pid, table] of host.pluginCommands()) {
		if (table.has(name) && pid !== pluginId) {
			console.error(`[plugin:${pluginId}] 命令 /${name} 已被插件 ${pid} 注册，忽略重复`);
			host.pushRuntimeDiag(pluginId, `command "/${name}": already registered by plugin ${pid}, ignored`);
			return () => {};
		}
	}
	let table = host.pluginCommands().get(pluginId);
	if (!table) host.pluginCommands().set(pluginId, (table = new Map()));
	if (table.has(name)) {
		console.error(`[plugin:${pluginId}] 命令 /${name} 重复注册，忽略`);
		host.pushRuntimeDiag(pluginId, `command "/${name}": duplicate registration, ignored`);
		return () => {};
	}
	const def: PluginCommandDef = { ...cmd, name };
	table.set(name, def);
	console.log(`[plugin:${pluginId}] registered command: /${name}`);
	try {
		host.notifyCommandsChanged();
	} catch (err) {
		console.error("[plugins] onCommandsChanged failed:", err);
	}
	return () => {
		if (table!.delete(name)) {
			if (table!.size === 0) host.pluginCommands().delete(pluginId);
			try {
				host.notifyCommandsChanged();
			} catch {}
		}
	};
}
