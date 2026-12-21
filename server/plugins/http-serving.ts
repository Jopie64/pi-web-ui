/** 宿主请求面适配器：插件 HTTP 路由的请求上下文与派发、声明式设置的校验与落盘；只依赖宿主的公开视图。 */
import type { AsyncLocalStorage } from "node:async_hooks";
import { resolve } from "node:path";
import type { Request, Response } from "express";
import type { LoadedPlugin } from "./contracts.js";
import { ID_RE } from "../plugin-ui.js";
import { type ServerLang, pick } from "../i18n.js";
import { pluginStateDir } from "../plugin-paths.js";
import { saveSettingsValues } from "../plugin-settings-store.js";
import { PluginSecrets } from "../plugin-facilities.js";

/** 请求面需要的最小宿主视图（由入口装配）。 */
export interface PluginHttpHost {
	/** 每次 HTTP 请求的工作区上下文：cwd 与 roots 在插件处理函数里按请求生效。 */
	readonly httpWorkspace: AsyncLocalStorage<{ cwd: string; roots: string[] }>;
	/** 进程级默认工作目录（无请求上下文时使用）。 */
	readonly globalCwd: string;
	/** 进程级默认工作区根（无请求上下文、且调用方未传 workspace 时使用）。 */
	readonly globalWorkspaceRoots: string[];
	/** 当前已加载插件表（含各自的 httpRoutes）。 */
	readonly loaded: Map<string, LoadedPlugin>;
}
export function handlePluginHttp(
	host: PluginHttpHost,
	pluginId: string,
	method: string,
	pathIn: string,
	req: Request,
	res: Response,
	workspace?: { cwd: string; roots?: readonly string[] },
): void {
	const context = {
		cwd: resolve(workspace?.cwd ?? host.globalCwd),
		roots: [...(workspace?.roots ?? (workspace ? [] : host.globalWorkspaceRoots))],
	};
	host.httpWorkspace.run(context, () => handleHttpInWorkspace(host, pluginId, method, pathIn, req, res));
}
function handleHttpInWorkspace(
	host: PluginHttpHost,
	pluginId: string,
	method: string,
	pathIn: string,
	req: Request,
	res: Response,
): void {
	if (!ID_RE.test(pluginId)) {
		res.status(404).end("plugin not found");
		return;
	}
	const table = host.loaded.get(pluginId)?.httpRoutes;
	const path = "/" + pathIn.replace(/^\/+/, "");
	let handler = table?.get(`${method.toUpperCase()} ${path}`);
	if (!handler && table) {
		const m = method.toUpperCase();
		for (const [key, fn] of table.entries()) {
			if (!key.startsWith(`${m} `)) continue;
			const routePath = key.slice(m.length + 1);
			if (routePath.endsWith("/*")) {
				const prefix = routePath.slice(0, -2);
				if (path === prefix || path.startsWith(prefix + "/")) {
					handler = fn;
					break;
				}
			}
		}
	}
	if (!handler) {
		res.status(404).end("not found");
		return;
	}
	try {
		(req as unknown as { pluginPath?: string }).pluginPath = path;
		void Promise.resolve(handler(req, res)).catch((err: unknown) => {
			console.error(`[plugin:${pluginId}] http ${method} ${path} failed:`, err);
			if (!res.headersSent) res.status(500).end("internal error");
			else res.end();
		});
	} catch (err) {
		console.error(`[plugin:${pluginId}] http ${method} ${path} failed:`, err);
		if (!res.headersSent) res.status(500).end("internal error");
		else res.end();
	}
}

/** 声明式设置落盘所需的最小宿主视图（由入口装配）。 */
export interface PluginSettingsHost {
	readonly dataDir: string;
	readonly loaded: Map<string, LoadedPlugin>;
	pushToAll(): Promise<void>;
	notifyAll(level: "info" | "warning" | "error", text: string, textEn?: string): void;
}
export function savePluginSettings(
	host: PluginSettingsHost,
	pluginId: string,
	values: Record<string, unknown>,
	lang?: () => ServerLang,
): { error?: string } {
	const l = lang?.() ?? "en";
	if (!ID_RE.test(pluginId)) return { error: pick(l, "非法的插件 id", "Invalid plugin id", "plugins.id.invalid") };
	const stateDir = pluginStateDir(host.dataDir, pluginId);
	const info = host.loaded.get(pluginId)?.info;
	const schema = info?.settingsSchema ?? [];
	if (!schema.length)
		return {
			error: pick(
				l,
				"该插件没有声明式设置（manifest 未声明 settings）",
				"This plugin has no declarative settings (manifest declares no settings)",
				"plugins.settings.no.declarative",
			),
		};
	let result: ReturnType<typeof saveSettingsValues>;
	try {
		result = saveSettingsValues(stateDir, schema, values, lang, new PluginSecrets(host.dataDir, stateDir));
	} catch (err) {
		return { error: (err as Error).message };
	}
	const { error, clean, commit } = result;
	if (error) return { error };
	void (commit ?? Promise.resolve())
		.then(() => {
			// 落盘成功后才通知插件（失败不得伪装成成功）
			for (const h of host.loaded.get(pluginId)?.settingsHandlers ?? []) {
				try {
					h(clean);
				} catch (err) {
					console.error(`[plugin:${pluginId}] onSettingsChanged handler failed:`, err);
				}
			}
			void host.pushToAll().catch(() => {});
		})
		.catch((err: unknown) => {
			console.error(`[plugins] settings persist failed (${stateDir}):`, err);
			host.notifyAll(
				"error",
				`插件「${pluginId}」设置未能落盘：${(err as Error)?.message ?? err}`,
				`Plugin "${pluginId}" settings could not be persisted: ${(err as Error)?.message ?? err}`,
			);
		});
	return {};
}
