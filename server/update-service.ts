import { collectInstalledEngineTargets } from "./engine-probe.js";
import type { ServerLang } from "./i18n.js";
import { checkPluginUpdates, type PluginUpdateInfo } from "./plugin-updater.js";
import type { ServerMessage, UiPluginUpdateInfo } from "../shared/protocol.js";
import { isBundledInUse, sdkCopies } from "./sdk-origin.js";
import {
	WEBUI_PACKAGE,
	checkAll as checkAllUpdates,
	collectTargets,
	compareVersions,
	defaultFetcher,
	detectPiSdkSplit,
	fetchLatest,
	resolveNpmRegistry,
	sortUpdateItems,
	type Fetcher,
	type UpdateItem,
} from "./update-check.js";

/** 更新中心的整体缓存窗口（与 `ClientSession.UPDATE_ALL_CACHE_MS` 同口径）。 */
export const UPDATE_ALL_CACHE_MS = 30 * 60_000;

interface UpdateCheckerBaseOptions {
	agentDir: string;
	/** 插件根目录解析基准；空串时跳过插件更新检查。 */
	dataDir: string;
	/**
	 * **keel 自身（运行时）版本**：`update_status.current` 与 webui 行的 `current`。
	 * npm `latest` 比的是它，所以这里绝不能再塞 pi SDK 的版本（issue #1095：两者混用后
	 * `1.7.0 >= 0.129.0` 恒成立，0.x 的后续更新永远不提示）。
	 */
	getAppVersion(): string;
	getCwd(): string;
	getLang(): ServerLang;
	emit(msg: ServerMessage): void;
	fetcher?: Fetcher;
	now?: () => number;
}

/**
 * 通道与版本源的绑定：`pi-core` 通道（组件更新）与 `piSdk` 拆分读的是**pi SDK 运行版本**，
 * 与 webui 行的 keel 版本是两个维度。开 `includePiCore` 就必须显式交 `getSdkVersion`，
 * 类型上不给「拿 keel 版本顶替 SDK 版本」的机会。
 */
type UpdateCheckerChannelOptions =
	| {
			/** pi 引擎检测 `pi-core` 通道与 `piSdk` 拆分；非 pi 引擎（claude / codex / agy）传 `false`。 */
			includePiCore: true;
			/** **pi SDK 运行版本**（`piSdk.running` / 捆绑判定 / 版本拆分），不是 keel 版本。 */
			getSdkVersion(): string;
	  }
	| { includePiCore?: false; getSdkVersion?(): string };

export type UpdateCheckerOptions = UpdateCheckerBaseOptions & UpdateCheckerChannelOptions;

export interface UpdateChecker {
	/** `id` 给了就只查这一个插件，并把结果并进上一次的全量结果里（设置页单个插件「检查更新」）。 */
	checkPluginUpdates(manual?: boolean, id?: string): Promise<void>;
	checkUpdate(): Promise<void>;
	checkUpdatesAll(force?: boolean): Promise<void>;
}

function mapPluginUpdates(updates: PluginUpdateInfo[]): UiPluginUpdateInfo[] {
	return updates.map((p) => ({
		id: p.id,
		name: p.name,
		version: p.version,
		latestVersion: p.latestVersion ?? null,
		source: p.source,
		localSha: p.localSha,
		remoteSha: p.remoteSha,
		updatable: p.updatable,
		builtin: p.builtin,
		error: p.error,
	}));
}

function toPluginUpdateItems(updates: PluginUpdateInfo[]): UpdateItem[] {
	const versionLabel = (v?: string | null) => (v ? (/^[vV]/.test(v) ? v : `v${v}`) : null);
	return updates.map((p) => ({
		name: p.name ? `${p.name} (${p.id})` : p.id,
		kind: "plugin" as const,
		current: versionLabel(p.version) ?? p.localSha ?? "unknown",
		latest: versionLabel(p.latestVersion) ?? p.remoteSha ?? null,
		latestPublishedAt: null,
		upToDate: !p.updatable,
		error: p.error,
		source: p.source,
		pluginId: p.id,
		builtin: p.builtin,
	}));
}

/**
 * 统一的更新检查服务（pi 核心适配器与通用引擎 `UniversalSession` 共用同一份单源实现）：
 * 负责 npm 主包更新检查、插件更新扫描与全量组件更新矩阵（含缓存）。
 */
export function createUpdateChecker(options: UpdateCheckerOptions): UpdateChecker {
	const fetcher = options.fetcher ?? defaultFetcher;
	const now = options.now ?? (() => Date.now());
	const includePiCore = options.includePiCore !== false;
	const notifiedPluginUpdates = new Set<string>();
	let lastPluginUpdates: UiPluginUpdateInfo[] = [];
	let updatesAllCache: { at: number; items: UpdateItem[] } | null = null;

	const notice = (level: "info" | "warning" | "error", text: string, textEn: string): void => {
		options.emit({ type: "notice", level, text, textEn });
	};

	const notifyNewBuiltinUpdates = (list: UiPluginUpdateInfo[], manual: boolean): void => {
		const updatableBuiltins = list.filter((p) => p.builtin && p.updatable);
		if (manual) {
			const allUpdatable = list.filter((p) => p.updatable);
			const target = updatableBuiltins.length > 0 ? updatableBuiltins : allUpdatable;
			if (target.length === 0) {
				notice("info", "所有插件均为最新版本。", "All plugins are up to date.");
				return;
			}
			const names = target.map((p) => p.name || p.id).join(", ");
			notice(
				"info",
				`发现 ${target.length} 个插件有更新：${names}`,
				`Update available for ${target.length} plugin(s): ${names}`,
			);
			return;
		}
		const fresh = updatableBuiltins.filter((p) => {
			const key = `${p.id}@${p.latestVersion || p.remoteSha || "upd"}`;
			if (notifiedPluginUpdates.has(key)) return false;
			notifiedPluginUpdates.add(key);
			return true;
		});
		if (fresh.length === 0) return;
		const names = fresh.map((p) => p.name || p.id).join(", ");
		notice(
			"info",
			`发现 ${fresh.length} 个内置插件有更新可用：${names}，可前往设置或更新面板中更新。`,
			`Update available for ${fresh.length} built-in plugin(s): ${names}. You can update in Settings or the Updates panel.`,
		);
	};

	const collectPluginUpdateItems = async (): Promise<UpdateItem[]> => {
		if (!options.dataDir) return [];
		try {
			const updates = await checkPluginUpdates(options.dataDir, undefined, () => options.getLang());
			const list = mapPluginUpdates(updates);
			lastPluginUpdates = list;
			options.emit({ type: "plugin_updates", updates: list });
			notifyNewBuiltinUpdates(list, false);
			return toPluginUpdateItems(updates);
		} catch (err) {
			console.warn("[update-service] 检查插件更新失败:", err);
			return [];
		}
	};

	return {
		async checkPluginUpdates(manual = false, id?: string): Promise<void> {
			updatesAllCache = null;
			if (!options.dataDir) return;
			const targetId = typeof id === "string" ? id.trim() : "";
			try {
				const updates = await checkPluginUpdates(
					options.dataDir,
					undefined,
					() => options.getLang(),
					targetId ? { only: [targetId] } : undefined,
				);
				let list = mapPluginUpdates(updates);
				if (targetId) {
					// 单个插件的结果并进上一份列表：一帧 `plugin_updates` 始终是「全部插件的当前结论」，
					// 前端不用做合并，也不会把其它插件的更新徒抹掉。
					const merged = new Map(lastPluginUpdates.map((p) => [p.id, p] as const));
					for (const p of list) merged.set(p.id, p);
					list = [...merged.values()];
				}
				lastPluginUpdates = list;
				options.emit({ type: "plugin_updates", updates: list });
				if (!targetId) notifyNewBuiltinUpdates(list, manual);
			} catch (err) {
				// 无论成败都回一帧：前端靠它收起「检查中」（失败时保持上一份结果不变）。
				options.emit({ type: "plugin_updates", updates: lastPluginUpdates });
				if (!manual) return;
				const message = err instanceof Error ? err.message : String(err);
				notice("error", `检查插件更新失败：${message}`, `Failed to check plugin updates: ${message}`);
			}
		},

		async checkUpdate(): Promise<void> {
			const current = options.getAppVersion();
			try {
				const { registry, authHeader } = resolveNpmRegistry(options.agentDir);
				const { latest, latestPublishedAt } = await fetchLatest(fetcher, WEBUI_PACKAGE, registry, authHeader);
				const upToDate = latest === null || compareVersions(current, latest) >= 0;
				options.emit({ type: "update_status", current, latest, latestPublishedAt, upToDate });
			} catch (err) {
				options.emit({
					type: "update_status",
					current,
					latest: null,
					latestPublishedAt: null,
					upToDate: false,
					error: `检查更新失败：${(err as Error).message}`,
				});
			}
		},

		async checkUpdatesAll(force = false): Promise<void> {
			// webui 行比的是 keel 自身版本；`piSdk` 那三格比的是 pi SDK 运行版本（issue #1095）。
			const current = options.getAppVersion();
			const piSdk = options.includePiCore
				? (() => {
						const running = options.getSdkVersion();
						return {
							running,
							bundledInUse: isBundledInUse(sdkCopies(), running),
							newerInstalled: detectPiSdkSplit(running)?.installed ?? null,
						};
					})()
				: undefined;
			if (!force && updatesAllCache && now() - updatesAllCache.at < UPDATE_ALL_CACHE_MS) {
				options.emit({ type: "update_status_all", items: updatesAllCache.items, ...(piSdk ? { piSdk } : {}) });
				if (lastPluginUpdates.length > 0) options.emit({ type: "plugin_updates", updates: lastPluginUpdates });
				return;
			}
			try {
				let items: UpdateItem[] = [];
				try {
					const targets = collectTargets(options.agentDir, current, undefined, {
						projectCwd: options.getCwd(),
						extraTargets: collectInstalledEngineTargets(),
						includePiCore,
					});
					items = await checkAllUpdates(
						targets,
						fetcher,
						() => options.getLang(),
						resolveNpmRegistry(options.agentDir),
					);
				} catch (err) {
					// npm / 引擎这一半抛错不能连坐插件：插件那半照常查、照常上屏。
					items = [
						{
							name: WEBUI_PACKAGE,
							kind: "webui",
							current,
							latest: null,
							latestPublishedAt: null,
							upToDate: false,
							error: `检查更新失败：${(err as Error).message}`,
						},
					];
				}
				const pluginItems = await collectPluginUpdateItems();
				const allItems = sortUpdateItems([...items, ...pluginItems]);
				updatesAllCache = { at: now(), items: allItems };
				options.emit({ type: "update_status_all", items: allItems, ...(piSdk ? { piSdk } : {}) });
			} catch (err) {
				options.emit({
					type: "update_status_all",
					items: [
						{
							name: WEBUI_PACKAGE,
							kind: "webui",
							current,
							latest: null,
							latestPublishedAt: null,
							upToDate: false,
							error: `检查更新失败：${(err as Error).message}`,
						},
					],
					...(piSdk ? { piSdk } : {}),
				});
			}
		},
	};
}
