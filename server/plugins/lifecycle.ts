/** 插件生命周期：懒加载世代、常驻插件体检、单插件拆解与全量收摊；只依赖传入的宿主视图，不依赖 PluginManager 实例。 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { UiPluginAgentTool, UiPluginInfo, UiPluginUi } from "../../shared/protocol.js";
import { pick, type ServerLang } from "../i18n.js";
import type { MarkerTool } from "../markers/index.js";
import { flushPluginCatalog } from "../plugin-catalog.js";
import type { PluginInbox } from "../plugin-inbox.js";
import type { PluginLogEntry } from "../plugin-logs.js";
import { sortByRequires, type UiRuntimeUi } from "../plugin-manifest.js";
import { flushScheduleRecords } from "../plugin-schedule.js";
import { flushQueuedJson } from "../plugin-secrets.js";
import type { AgentToolTable, PluginBgTask, PluginCommandDef, PluginLoadScope } from "./contracts.js";
import { PluginEffectStack, type GateRecord, type LoadedPlugin } from "./contracts.js";
import type { PluginDeliveryEntry } from "./manager-delivery.js";
/** 生命周期需要的最小宿主视图（由入口装配）。 */
export interface PluginLifecycleHost {
	readonly loaded: Map<string, LoadedPlugin>;
	readonly attempted: Set<string>;
	readonly staleCodeWarned: Set<string>;
	readonly loadingByScope: Map<PluginLoadScope, Promise<UiPluginInfo[]>>;
	readonly pluginsDir: string;
	readonly proxyRoutes: Map<string, { pluginId: string; host: string; port: number }>;
	readonly pluginServices: Map<string, { pluginId: string; service: unknown }>;
	readonly serviceListeners: Map<string, Set<(service: unknown | undefined) => void>>;
	readonly messageHandlers: Map<string, Set<(payload: unknown, from?: string) => void>>;
	readonly uiRuntime: Map<string, UiRuntimeUi>;
	readonly uiBase: Map<string, UiPluginUi>;
	readonly manifestDiags: Map<string, string[]>;
	readonly runtimeDiags: Map<string, string[]>;
	readonly pluginLogs: Map<string, PluginLogEntry[]>;
	readonly ledgers: Map<string, PluginDeliveryEntry>;
	readonly inboxes: Map<string, PluginInbox>;
	readonly activatingGates: Map<string, GateRecord>;
	readonly activatingEffects: Set<PluginEffectStack>;
	readonly pluginBgTasks: Map<string, Map<string, PluginBgTask>>;
	readonly agentTools: Map<string, AgentToolTable>;
	readonly pluginMarkers: Map<string, Map<string, MarkerTool<unknown>>>;
	readonly pluginCommands: Map<string, Map<string, PluginCommandDef>>;
	readonly grants: { flush(): Promise<void> };
	readonly permGrants: { flush(): Promise<void> };
	/** 以下标量由入口用访问器转发，读写语义与类字段一致。 */
	epochCounter: number;
	lifecycleGeneration: number;
	reloading: Promise<UiPluginInfo[]> | undefined;
	panelPushTimer: ReturnType<typeof setTimeout> | null;
	panelSweepTimer: ReturnType<typeof setInterval> | null;
	scan(lang?: () => ServerLang): Promise<UiPluginInfo[]>;
	activate(info: UiPluginInfo, lang?: () => ServerLang): Promise<void>;
	setFrozenRefusal(info: UiPluginInfo, message: string, detail: string): void;
	cascadeRequiresRefusals(found: UiPluginInfo[], lang?: () => ServerLang): string[];
	agentToolsSnapshot(pluginId: string): UiPluginAgentTool[];
}
export function ensureLoaded(
	host: PluginLifecycleHost,
	lang?: () => ServerLang,
	opts?: { scope?: PluginLoadScope },
): Promise<UiPluginInfo[]> {
	const scope: PluginLoadScope = opts?.scope ?? "all";
	const running = host.loadingByScope.get(scope);
	if (running) return running;
	const pending = loadGeneration(host, host.lifecycleGeneration, lang, scope).finally(() => {
		if (host.loadingByScope.get(scope) === pending) host.loadingByScope.delete(scope);
	});
	host.loadingByScope.set(scope, pending);
	return pending;
}
/** 启动时（无 WS 连接）激活 manifest.alwaysOn 插件；未声明者保持懒激活，等首个客户端 attach，避免开机拉起上百个 UI 插件的副作用。 */
export function ensureAlwaysOnLoaded(host: PluginLifecycleHost, lang?: () => ServerLang): Promise<UiPluginInfo[]> {
	return ensureLoaded(host, lang, { scope: "alwaysOn" });
}
/** 重新激活失败的常驻插件（供后台执行者 on-failure 自愈）；已成功的保持不动，其余插件懒激活状态不受影响。 */
export async function rescanAlwaysOn(host: PluginLifecycleHost, lang?: () => ServerLang): Promise<UiPluginInfo[]> {
	// eslint-disable-next-line unicorn/no-useless-spread -- snapshot: deactivateEntry mutates this.loaded mid-loop
	for (const [id, p] of [...host.loaded]) {
		if (p.info.alwaysOn !== true || !p.info.error) continue;
		deactivateEntry(host, id, p);
		host.attempted.delete(id);
	}
	return ensureAlwaysOnLoaded(host, lang);
}
/** 常驻插件体检快照（供 /api/health 与后台执行者探针使用）。 */
export function alwaysOnSnapshot(host: PluginLifecycleHost): {
	id: string;
	version?: string;
	active: boolean;
	error?: string;
	diagnostics: string[];
}[] {
	const out: { id: string; version?: string; active: boolean; error?: string; diagnostics: string[] }[] = [];
	for (const [id, p] of host.loaded) {
		if (p.info.alwaysOn !== true) continue;
		out.push({
			id,
			...(p.info.version ? { version: p.info.version } : {}),
			active: !p.info.error,
			...(p.info.error ? { error: p.info.error } : {}),
			diagnostics: (p.info.diagnostics ?? []).slice(0, 10),
		});
	}
	return out;
}
export async function loadGeneration(
	host: PluginLifecycleHost,
	generation: number,
	lang?: () => ServerLang,
	scope: PluginLoadScope = "all",
): Promise<UiPluginInfo[]> {
	const l = lang?.() ?? "en";
	const found = await host.scan(lang);
	if (generation !== host.lifecycleGeneration) return [];
	const byId = new Map(found.map((f) => [f.id, f]));
	const scannedIds = new Set(byId.keys());
	const { order, cyclic } = sortByRequires(
		found.map((f) => f.id),
		(id) => (byId.get(id)?.requires?.plugins ?? []).filter((d) => scannedIds.has(d)),
	);
	for (const cycId of cyclic) {
		const info = byId.get(cycId)!;
		if (host.loaded.has(info.id) || host.attempted.has(info.id)) continue;
		const msg = pick(
			l,
			`插件 requires 存在循环依赖（${cycId}）—— 请先解环再激活`,
			`Plugin has cyclic requires (${cycId}) — break the cycle first`,
			"plugins.requires.cycle",
			{ id: cycId },
		);
		host.setFrozenRefusal(info, msg, `cyclic requires (${cycId})`);
	}
	for (const id of order) {
		const info = byId.get(id)!;
		if (host.loaded.has(info.id) || host.attempted.has(info.id)) continue;
		if (!existsSync(join(host.pluginsDir, info.id, "index.mjs"))) continue;
		if (scope === "alwaysOn" && info.alwaysOn !== true) continue;
		await host.activate(info, lang);
		if (generation !== host.lifecycleGeneration) return [];
	}
	// eslint-disable-next-line unicorn/no-useless-spread -- snapshot: handlers may unsubscribe mid-emit
	for (const [id, p] of [...host.loaded]) {
		if (!found.some((f) => f.id === id)) {
			deactivateEntry(host, id, p);
		}
	}
	host.cascadeRequiresRefusals(found, lang);
	return found.map((f) => {
		const loaded = host.loaded.get(f.id);
		const base = loaded?.info ?? f;
		const withPhase: UiPluginInfo = { ...base, active: Boolean(loaded) };
		// 磁盘 manifest 版本 ≠ 运行中版本 = 内核未重载；版本号是「代码变没变」的合约（plugin-version-bump-guard），比版本就够，不必算 hash。
		if (loaded && f.version && base.version && f.version !== base.version) {
			withPhase.staleVersion = f.version;
			const warnKey = `${f.id}@${base.version}->${f.version}`;
			if (!host.staleCodeWarned.has(warnKey)) {
				host.staleCodeWarned.add(warnKey);
				console.warn(`[plugin:${f.id}] 代码已更新到 v${f.version}（当前运行 v${base.version}）：重启服务后生效`);
			}
		}
		const agentTools = host.agentToolsSnapshot(f.id);
		if (agentTools.length) return { ...withPhase, agentTools };
		const { agentTools: _drop, ...rest } = withPhase as UiPluginInfo & { agentTools?: unknown };
		return rest;
	});
}
export function releaseEntry(host: PluginLifecycleHost, p: LoadedPlugin, opts?: { quiet?: boolean }): void {
	const failed = p.effects?.release() ?? [];
	if (failed.length > 0)
		console.warn(`[plugin:${p.info.id}] ${failed.length} effect(s) failed to clean up: ${failed.join(", ")}`);
	for (const [prefix, hit] of host.proxyRoutes) {
		if (hit.pluginId === p.info.id) host.proxyRoutes.delete(prefix);
	}
	for (const [name, hit] of host.pluginServices) {
		if (hit.pluginId === p.info.id) {
			host.pluginServices.delete(name);
			// quiet（全量收摊）保持历史语义：不向监听者广播「服务消失」，监听者本身也随宿主一起清掉。
			const listeners = opts?.quiet ? undefined : host.serviceListeners.get(name);
			if (listeners) {
				for (const fn of listeners) {
					try {
						fn(undefined);
					} catch {}
				}
			}
		}
	}
}
export function runDeactivate(id: string, deactivate?: () => void): void {
	if (!deactivate) return;
	// 清理期不需要「放行开关」：门面失效后只拒出站/会话/UI 类调用，登记类由副作用栈收口， 清理里的 off*/stop*/drop 一律照常执行（契约见 server/plugin-facade.ts）。
	try {
		void Promise.resolve(deactivate()).catch((err: unknown) => {
			console.error(`[plugin:${id}] deactivate failed:`, err);
		});
	} catch (err) {
		console.error(`[plugin:${id}] deactivate failed:`, err);
	}
}
/** 拆掉一个插件的**唯一路径**：deactivate → 副作用栈（releaseEntry）→ 宿主记账；入口每个插件只调一次，避免 8 张记账表各存清单而漂移。 */
export function deactivateEntry(
	host: PluginLifecycleHost,
	id: string,
	p: LoadedPlugin,
	opts?: { quiet?: boolean },
): void {
	runDeactivate(id, p.deactivate);
	releaseEntry(host, p, opts);
	host.loaded.delete(id);
	host.messageHandlers.delete(id);
	host.attempted.delete(id);
	host.uiRuntime.delete(id);
	host.uiBase.delete(id);
	host.manifestDiags.delete(id);
	host.runtimeDiags.delete(id);
	host.pluginLogs.delete(id);
	// quiet（来自 dispose 的全量收摊）不动 epoch：`reload()` 自己会加一次，
	// 逐个插件再加就把「一次重载」算成了 N 次变更。
	if (!opts?.quiet) {
		host.epochCounter += 1;
		console.log(`[plugin:${id}] removed`);
	}
}
export async function dispose(host: PluginLifecycleHost): Promise<void> {
	host.lifecycleGeneration += 1;
	host.loadingByScope.clear();
	host.reloading = undefined;
	await Promise.all([...host.ledgers.values()].map((entry) => entry.delivery.dispose()));
	host.ledgers.clear();
	host.inboxes.clear();
	host.activatingGates.clear();
	for (const effects of host.activatingEffects) effects.release();
	host.activatingEffects.clear();
	// 单插件拆解只走 `deactivateEntry`（插件自己的 deactivate → 副作用栈 → 宿主记账）。
	// 常驻后台任务先停一遍：它们是进程资源，不能等插件自己的清理钩子（可能压根没注册注销）。
	for (const [id, p] of [...host.loaded]) {
		for (const t of host.pluginBgTasks.get(id)?.values() ?? []) {
			try {
				t.stop?.();
			} catch {}
		}
		deactivateEntry(host, id, p, { quiet: true });
	}
	// 兜底（不承担正确性）：只兜「激活到一半就失败」的残片——那种插件从没进过 `loaded`。
	host.pluginServices.clear();
	host.serviceListeners.clear();
	host.agentTools.clear();
	host.pluginMarkers.clear();
	host.pluginCommands.clear();
	host.uiRuntime.clear();
	host.uiBase.clear();
	host.proxyRoutes.clear();
	host.pluginBgTasks.clear();
	host.messageHandlers.clear();
	host.attempted.clear();
	host.manifestDiags.clear();
	host.runtimeDiags.clear();
	host.pluginLogs.clear();
	if (host.panelPushTimer) {
		clearTimeout(host.panelPushTimer);
		host.panelPushTimer = null;
	}
	if (host.panelSweepTimer) {
		clearInterval(host.panelSweepTimer);
		host.panelSweepTimer = null;
	}
	// 清理全部做完后再等落盘：dispose() 的同步部分必须保持「立即释放」，否则卸载期间的宿主调用会被拖住。
	await flushPersistence(host);
}
/** 等所有排队中的持久化落地（关停与测试用）：授权/目录/定时任务/机密都是同步 API + 排队写，不等就会让刚授权的插件重启后退回旧状态。 */
export async function flushPersistence(host: PluginLifecycleHost): Promise<void> {
	await Promise.all([
		flushQueuedJson(),
		flushPluginCatalog(),
		flushScheduleRecords(),
		host.grants.flush(),
		host.permGrants.flush(),
	]);
}
