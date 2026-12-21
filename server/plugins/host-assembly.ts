/** 单插件激活编排（组合根）：预检 → 工作区/宿主装配 → 模块加载与登记 → 回滚；具体职责在 activation-preflight / activation-host。 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Request, Response } from "express";
import type { ServerLang } from "../i18n.js";
import { PluginSecrets, PluginStorage } from "../plugin-facilities.js";
import { migratePluginState, pluginCodeDir, pluginStateDir } from "../plugin-paths.js";
import type { ToolPostHandler, ToolPreHandler } from "../plugin-tool-guard.js";
import type { UiPluginInfo } from "../../shared/protocol.js";
import {
	type PluginBgTask,
	type PluginConversationSnapshot,
	type PluginRunEvent,
	type PluginToolEvent,
} from "./contracts.js";
import { PluginEffectStack, type PluginHost } from "./contracts.js";
import { createActivationHost, type PluginActivationHost } from "./activation-host.js";
import { preflightCapabilities, preflightManifest } from "./activation-preflight.js";
import { createActivationWorkspace } from "./activation-workspace.js";

export type { PluginActivationHost } from "./activation-host.js";

export async function activatePlugin(
	this: PluginActivationHost,
	info: UiPluginInfo,
	lang?: () => ServerLang,
): Promise<void> {
	const l = lang?.() ?? "en";
	this.attempted.add(info.id);
	const dir = pluginCodeDir(this.dataDir, info.id);
	const stateDir = pluginStateDir(this.dataDir, info.id);
	migratePluginState(this.dataDir, info.id);
	if (!preflightManifest(this, info, dir, l)) return;
	const handlers = new Set<(payload: unknown) => void>();
	this.messageHandlers.set(info.id, handlers);
	const toolHandlers = new Set<(ev: PluginToolEvent) => void>();
	const preGuards = new Set<ToolPreHandler>();
	const postGuards = new Set<ToolPostHandler>();
	const runHandlers = new Set<(ev: PluginRunEvent) => void>();
	const convChangeHandlers = new Set<() => void>();
	const modelChangeHandlers = new Set<(snap: PluginConversationSnapshot) => void>();
	const attachHandlers = new Set<(clientId: string) => void>();
	const cwdHandlers = new Set<(cwd: string) => void>();
	const httpRoutes = new Map<string, (req: Request, res: Response) => void>();
	const bgTaskTable = new Map<string, PluginBgTask>();
	const settingsHandlers = new Set<(values: Record<string, unknown>) => void>();
	const generation = this.lifecycleGeneration;
	const effects = new PluginEffectStack(info.id, (m) => {
		if (generation === this.lifecycleGeneration) this.pushRuntimeDiag(info.id, m);
	});
	const isCurrent = () => generation === this.lifecycleGeneration && !effects.isReleased;
	const recordFailure = (msg: string): void => {
		this.loaded.set(info.id, {
			info: { ...info, error: msg, diagnostics: this.diagnosticsOf(info.id) },
			toolHandlers,
			runHandlers,
			convChangeHandlers,
			attachHandlers,
			cwdHandlers,
			httpRoutes,
			settingsHandlers: new Set(),
		});
	};
	const preflight = preflightCapabilities(this, info, dir, l, recordFailure);
	if (!preflight) return;
	const { permsDeclared, permFamilies, strict } = preflight;
	const netAllow = info.netAllowlist ?? [];
	const storage = new PluginStorage(join(stateDir, "storage.json"));
	const secrets = new PluginSecrets(this.dataDir, stateDir);
	const { workspaceFs, crossDirFs } = createActivationWorkspace(this, info.id);
	this.activatingGates.set(info.id, { permsDeclared, permFamilies, strictMode: strict, legacyWarned: false });
	const { guardedHost } = createActivationHost(this, {
		info,
		dir,
		stateDir,
		storage,
		secrets,
		workspaceFs,
		crossDirFs,
		netAllow,
		effects,
		isCurrent,
		handlers,
		toolHandlers,
		preGuards,
		postGuards,
		runHandlers,
		convChangeHandlers,
		modelChangeHandlers,
		attachHandlers,
		cwdHandlers,
		httpRoutes,
		bgTaskTable,
		settingsHandlers,
	});
	this.activatingEffects.add(effects);
	try {
		const mod = (await import(pathToFileURL(join(dir, "index.mjs")).href + `?e=${this.epochCounter}`)) as {
			default?:
				| ((host: PluginHost) => void | (() => void) | Promise<void | (() => void)>)
				| {
						activate?: (host: PluginHost) => void | (() => void) | Promise<void | (() => void)>;
				  };
		};
		if (!isCurrent()) return;
		const activateFn = typeof mod.default === "function" ? mod.default : mod.default?.activate;
		const ret = await activateFn?.(guardedHost);
		if (!isCurrent()) {
			if (typeof ret === "function") this.runDeactivate(info.id, ret);
			return;
		}
		const gateWarned = this.activatingGates.get(info.id)?.legacyWarned;
		this.activatingGates.delete(info.id);
		const combined = this.diagnosticsOf(info.id);
		this.loaded.set(info.id, {
			info: { ...info, ...(combined ? { diagnostics: combined } : {}) },
			deactivate: typeof ret === "function" ? ret : undefined,
			toolHandlers,
			preGuards,
			postGuards,
			runHandlers,
			convChangeHandlers,
			modelChangeHandlers,
			attachHandlers,
			cwdHandlers,
			effects,
			httpRoutes,
			permsDeclared,
			permFamilies,
			strictMode: strict,
			legacyWarned: gateWarned,
			settingsHandlers,
		});
		console.log(`[plugin:${info.id}] activated (v${info.version ?? "?"})`);
		void this.maybeConsentNotice(info, stateDir, permsDeclared);
	} catch (err) {
		const failed = effects.release();
		httpRoutes.clear();
		if (generation !== this.lifecycleGeneration) return;
		this.activatingGates.delete(info.id);
		this.pushRuntimeDiag(info.id, `activate failed: ${(err as Error).message}`);
		if (failed.length > 0)
			this.pushRuntimeDiag(
				info.id,
				`activate failed with ${failed.length} effect(s) not cleaned: ${failed.join(", ")}`,
			);
		recordFailure((err as Error).message);
		console.error(`[plugin:${info.id}] activate failed:`, err);
	} finally {
		this.activatingEffects.delete(effects);
	}
}
