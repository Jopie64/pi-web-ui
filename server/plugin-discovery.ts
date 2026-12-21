import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { normalizeChatDecorations } from "../shared/chat-decorations.js";
import { pick } from "./i18n.js";
import { normalizeIconSvg } from "./icon-svg.js";
import { declarationWantsDom, type PluginDomConsent } from "./plugin-dom.js";
import { PluginSecrets } from "./plugin-facilities.js";
import { formatManifestIssue, validatePluginManifest } from "./plugin-manifest-validate.js";
import { parseRequires } from "./plugin-manifest.js";
import { migratePluginState, pluginCodeDir, pluginStateDir } from "./plugin-paths.js";
import {
	cleanOverlaySettings,
	parseSettingsSchema,
	readSettingsOverlayFile,
	readStoredSettings,
	resolveSettingsValues,
} from "./plugin-settings-store.js";
import { ID_RE, parseUiContributions } from "./plugin-ui.js";
import type { ServerLang } from "./i18n.js";
import type { UiPluginAgentTool, UiPluginInfo, UiPluginUi } from "../shared/protocol.js";
import type { LoadedPlugin } from "./plugins.js";

export interface PluginDiscoveryHost {
	agentToolsSnapshot(pluginId: string): UiPluginAgentTool[];
	dataDir(): string;
	deactivateEntry(id: string, p: LoadedPlugin, opts?: { quiet?: boolean }): void;
	diagnosticsOf(pluginId: string): string[] | undefined;
	domConsentStore(): PluginDomConsent;
	domWants(): Map<string, boolean>;
	lifecycleGeneration(): number;
	loaded(): Map<string, LoadedPlugin>;
	manifestDiags(): Map<string, string[]>;
	pluginLogs(): Map<string, unknown>;
	pluginsDir(): string;
	pushRuntimeDiag(pluginId: string, msg: string): void;
	runtimeDiags(): Map<string, string[]>;
	syncBuiltinPlugins(): Promise<void>;
	uiBase(): Map<string, UiPluginUi>;
	uiOf(pluginId: string): UiPluginUi | undefined;
}

export async function scanPlugins(host: PluginDiscoveryHost, lang?: () => ServerLang): Promise<UiPluginInfo[]> {
	const generation = host.lifecycleGeneration();
	await host.syncBuiltinPlugins();
	const l = lang?.() ?? "en";
	let names: string[];
	try {
		names = await readdir(host.pluginsDir());
		if (generation !== host.lifecycleGeneration()) return [];
	} catch {
		return [];
	}
	const out: UiPluginInfo[] = [];
	for (const name of names.sort()) {
		if (!ID_RE.test(name)) continue;
		const dir = pluginCodeDir(host.dataDir(), name);
		try {
			const st = await stat(dir);
			if (generation !== host.lifecycleGeneration()) return [];
			if (!st.isDirectory()) continue;
		} catch {
			continue;
		}
		const stateDir = pluginStateDir(host.dataDir(), name);
		// 老布局（状态住在代码目录）→ 状态目录，幂等；从此代码目录可自由重放
		for (const movedFile of migratePluginState(host.dataDir(), name)) {
			console.log(`[plugins] 插件 ${name} 的状态文件 ${movedFile} 已迁到 plugin-data/${name}/`);
		}
		try {
			const raw = await readFile(join(dir, "manifest.json"), "utf8");
			if (generation !== host.lifecycleGeneration()) return [];
			const m = JSON.parse(raw) as {
				id?: string;
				name?: string;
				nameEn?: string;
				version?: string;
				description?: string;
				descriptionEn?: string;
				homepage?: string;
				icon?: string;
				iconSvg?: string;
				apiVersion?: number;
				permissions?: unknown;
				netAllowlist?: unknown;
				engines?: unknown;
				peerPlugins?: unknown;
				requires?: unknown;
				settings?: unknown;
				renderers?: unknown;
				messageWidgets?: unknown;
				chatDecorations?: unknown;
				attachmentCards?: unknown;
				composerProviders?: unknown;
				fileHandlers?: unknown;
				view?: unknown;
				preload?: unknown;
				ui?: unknown;
				isolated?: unknown;
				shadow?: unknown;
				alwaysOn?: unknown;
			};
			const wantsDom = declarationWantsDom(m.permissions);
			host.domWants().set(name, wantsDom);
			const uiDiags: string[] = [];
			const mv = validatePluginManifest(m, name);
			for (const w of mv.warnings) uiDiags.push(formatManifestIssue(w));
			if (mv.errors.length > 0) {
				for (const e of mv.errors) uiDiags.push(formatManifestIssue(e));
				const first = mv.errors[0]!;
				const msg = pick(
					l,
					`manifest 校验失败：${first.message}（${name}/）—— 修复后点“重新扫描”`,
					`manifest validation failed: ${first.messageEn} (${name}/) — fix it, then hit Rescan`,
					"plugins.manifest.invalid",
					{ name, path: first.path, message: first.messageEn },
				);
				console.error(`[plugin:${name}] ${msg}`);
				host.manifestDiags().set(name, uiDiags);
				const refused = [...uiDiags, ...(host.runtimeDiags().get(name) ?? [])].slice(0, 100);
				out.push({
					id: name,
					name: typeof m.name === "string" && m.name ? m.name : name,
					nameEn: typeof m.nameEn === "string" && m.nameEn.trim() ? m.nameEn.trim().slice(0, 120) : undefined,
					hasClient: existsSync(join(dir, "client", "entry.mjs")),
					error: msg,
					view: false,
					...(refused.length ? { diagnostics: refused } : {}),
				});
				const lpRefused = host.loaded().get(name);
				if (lpRefused) {
					if (refused.length) lpRefused.info.diagnostics = [...refused];
					else delete lpRefused.info.diagnostics;
				}
				continue;
			}
			const settingsSchemaForScan = parseSettingsSchema(m.settings);
			const overlayFileForScan = readSettingsOverlayFile(host.dataDir(), name);
			const overlayForScan = cleanOverlaySettings(settingsSchemaForScan, overlayFileForScan.raw, "en");
			for (const w of [...overlayFileForScan.warnings, ...overlayForScan.warnings]) uiDiags.push(`override: ${w}`);
			const resolvedSettingsForScan = resolveSettingsValues(
				settingsSchemaForScan,
				readStoredSettings(stateDir),
				overlayForScan.values,
				{ has: (k) => new PluginSecrets(host.dataDir(), stateDir).has(k) },
			);
			const hasClient = existsSync(join(dir, "client", "entry.mjs"));
			// 形状归一（类型 / 条数 / 长度）；语义校验全在客户端 compileChatDecorations 一处。
			const chatDecorations = normalizeChatDecorations(m.chatDecorations);
			out.push({
				id: name,
				name: typeof m.name === "string" && m.name ? m.name : name,
				nameEn: typeof m.nameEn === "string" && m.nameEn.trim() ? m.nameEn.trim().slice(0, 120) : undefined,
				version: typeof m.version === "string" ? m.version : undefined,
				description: typeof m.description === "string" ? m.description : undefined,
				descriptionEn:
					typeof m.descriptionEn === "string" && m.descriptionEn.trim()
						? m.descriptionEn.trim().slice(0, 600)
						: undefined,
				homepage: typeof m.homepage === "string" && m.homepage.trim() ? m.homepage.trim() : undefined,
				icon: typeof m.icon === "string" && m.icon.trim() ? m.icon.trim() : undefined,
				iconSvg: normalizeIconSvg(m.iconSvg),
				hasClient,
				error: host.loaded().get(name)?.info.error,
				permissions: Array.isArray(m.permissions)
					? m.permissions.filter((p): p is string => typeof p === "string" && p.length > 0).slice(0, 16)
					: undefined,
				netAllowlist: Array.isArray(m.netAllowlist)
					? m.netAllowlist
							.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
							.map((x) => x.trim().toLowerCase())
							.slice(0, 32)
					: undefined,
				engines:
					m.engines && typeof m.engines === "object" && !Array.isArray(m.engines)
						? (Object.fromEntries(
								Object.entries(m.engines as Record<string, unknown>)
									.filter(([, v]) => typeof v === "string")
									.slice(0, 8),
							) as Record<string, string>)
						: undefined,
				peerPlugins: Array.isArray(m.peerPlugins)
					? m.peerPlugins.filter((x): x is string => typeof x === "string" && ID_RE.test(x)).slice(0, 16)
					: undefined,
				requires: parseRequires(m.requires),
				...(wantsDom
					? {
							wantsDom: true as const,
							domGranted: host.domConsentStore().has(name),
							...(host.domConsentStore().has(name)
								? {}
								: {
										error: host.loaded().get(name)?.info.error ?? "需授权完全 DOM 访问后加载（设置 → 界面插件 → 授权）",
									}),
						}
					: {}),
				settingsSchema: settingsSchemaForScan,
				settingsValues: resolvedSettingsForScan.values,
				settingsSources: resolvedSettingsForScan.sources,
				alwaysOn: m.alwaysOn === true ? true : undefined,
				isolated: m.isolated === true || m.shadow === true ? true : undefined,
				renderers: Array.isArray(m.renderers)
					? m.renderers.filter((r): r is string => typeof r === "string" && r.length > 0).slice(0, 32)
					: undefined,
				messageWidgets: Array.isArray(m.messageWidgets)
					? m.messageWidgets.filter((r): r is string => typeof r === "string" && r.length > 0).slice(0, 32)
					: undefined,
				...(chatDecorations.length ? { chatDecorations } : {}),
				attachmentCards: Array.isArray(m.attachmentCards)
					? m.attachmentCards.filter((r): r is string => typeof r === "string" && r.length > 0).slice(0, 32)
					: undefined,
				composerProviders: Array.isArray(m.composerProviders)
					? m.composerProviders.filter((r): r is string => typeof r === "string" && r.length > 0).slice(0, 32)
					: undefined,
				fileHandlers: (() => {
					if (!Array.isArray(m.fileHandlers)) return undefined;
					const rows = m.fileHandlers
						.filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x))
						.slice(0, 32)
						.map((x) => {
							const extensions = Array.isArray(x.extensions)
								? x.extensions
										.filter(
											(e): e is string => typeof e === "string" && /^\.[A-Za-z0-9][A-Za-z0-9._-]*$/.test(e.trim()),
										)
										.map((e) => e.trim().toLowerCase())
										.slice(0, 32)
								: [];
							if (!extensions.length) return null;
							const id = typeof x.id === "string" && /^[A-Za-z0-9_-]+$/.test(x.id) ? x.id : "default";
							return {
								id,
								extensions: [...new Set(extensions)],
								priority: Number.isFinite(Number(x.priority)) ? Math.max(-1000, Math.min(1000, Number(x.priority))) : 0,
								...(typeof x.label === "string" && x.label.trim() ? { label: x.label.trim().slice(0, 120) } : {}),
								...(typeof x.labelEn === "string" && x.labelEn.trim()
									? { labelEn: x.labelEn.trim().slice(0, 120) }
									: {}),
							};
						})
						.filter((x): x is NonNullable<typeof x> => x !== null);
					return rows.length ? rows : undefined;
				})(),
				view: typeof m.view === "boolean" ? m.view : hasClient,
				preload: m.preload === true,
				ui: (() => {
					const perms = Array.isArray(m.permissions)
						? m.permissions.filter((x): x is string => typeof x === "string")
						: [];
					const apiVersion = Number(m.apiVersion ?? 1) || 1;
					const strict = perms.length > 0 || apiVersion >= 2;
					if (strict && !perms.some((x) => x.split(":")[0] === "ui")) {
						host.uiBase().delete(name);
						if (m.ui !== undefined)
							uiDiags.push('ui ignored: strict mode requires "ui" capability (manifest.permissions)');
						return undefined;
					}
					const base = m.ui === undefined ? undefined : parseUiContributions(m.ui, uiDiags);
					if (base) host.uiBase().set(name, base);
					else host.uiBase().delete(name);
					return host.uiOf(name);
				})(),
				source: await readFile(join(dir, ".pi-source.json"), "utf8")
					.then((raw) => {
						try {
							const s = JSON.parse(raw) as { source?: unknown };
							return typeof s.source === "string" && s.source ? s.source : undefined;
						} catch {
							return undefined;
						}
					})
					.catch(() => undefined),
			});
			if (generation !== host.lifecycleGeneration()) return [];
			host.manifestDiags().set(name, uiDiags);
			const agentTools = host.agentToolsSnapshot(name);
			if (agentTools.length) out[out.length - 1]!.agentTools = agentTools;
			const scanned = [...uiDiags, ...(host.runtimeDiags().get(name) ?? [])].slice(0, 100);
			if (scanned.length) out[out.length - 1]!.diagnostics = scanned;
			const lp = host.loaded().get(name);
			if (lp) {
				if (scanned.length) lp.info.diagnostics = [...scanned];
				else delete lp.info.diagnostics;
			}
		} catch {
			if (generation !== host.lifecycleGeneration()) return [];
			const msg = pick(
				l,
				`manifest.json 缺失或解析失败（${name}/），不是有效插件 —— 修复或移走该目录后点“重新扫描”`,
				`manifest.json missing or unparsable (${name}/), not a valid plugin — fix or remove the directory, then hit Rescan`,
				"plugins.manifest.broken",
				{ name },
			);
			console.error(`[plugin:${name}] ${msg}`);
			const brokenDiags = host.diagnosticsOf(name);
			out.push({
				id: name,
				name,
				hasClient: existsSync(join(dir, "client", "entry.mjs")),
				error: msg,
				view: false,
				...(brokenDiags ? { diagnostics: brokenDiags } : {}),
			});
		}
	}
	for (const key of host.domWants().keys()) {
		if (!out.some((p) => p.id === key)) host.domWants().delete(key);
	}
	for (const key of [...host.manifestDiags().keys(), ...host.runtimeDiags().keys(), ...host.pluginLogs().keys()]) {
		if (!out.some((p) => p.id === key)) {
			host.manifestDiags().delete(key);
			host.runtimeDiags().delete(key);
			host.pluginLogs().delete(key);
		}
	}
	return out;
}

export function markFrozenRefusal(host: PluginDiscoveryHost, info: UiPluginInfo, msg: string, diagEn: string): void {
	console.error(`[plugin:${info.id}] ${msg}`);
	host.pushRuntimeDiag(info.id, diagEn);
	host.loaded().set(info.id, {
		info: { ...info, error: msg, diagnostics: host.diagnosticsOf(info.id) },
		toolHandlers: new Set(),
		runHandlers: new Set(),
		convChangeHandlers: new Set(),
		attachHandlers: new Set(),
		cwdHandlers: new Set(),
		httpRoutes: new Map(),
		settingsHandlers: new Set(),
	});
}

export function cascadeRequiresRefusals(
	host: PluginDiscoveryHost,
	found: UiPluginInfo[],
	lang?: () => ServerLang,
): string[] {
	const l = lang?.() ?? "en";
	const byId = new Map(found.map((f) => [f.id, f]));
	const hit: string[] = [];
	for (;;) {
		let changed = false;
		for (const [id, p] of host.loaded()) {
			if (p.info.error) continue;
			const req = byId.get(id)?.requires ?? p.info.requires;
			if (!req?.plugins?.length) continue;
			for (const dep of req.plugins) {
				let why = "";
				let whyEn = "";
				if (dep === id) {
					why = `插件 requires 依赖了自己（${dep}）—— 请删掉这条自依赖`;
					whyEn = `Plugin requires itself (${dep}) — remove the self-dependency`;
				} else if (!byId.has(dep)) {
					why = `插件 requires 对等插件「${dep}」但它已不在（被删/被拒）—— 装回来或去掉这条依赖`;
					whyEn = `Plugin requires peer "${dep}" which is gone (removed or refused) — reinstall it or drop the dependency`;
				} else if (existsSync(join(host.pluginsDir(), dep, "index.mjs"))) {
					const peer = host.loaded().get(dep);
					if (!peer || peer.info.error) {
						why = `插件 requires 对等插件「${dep}」但它已失败/停止：${peer?.info.error ?? "未激活"}—— 修好它或去掉这条依赖`;
						whyEn = `Plugin requires peer "${dep}" which failed/stopped: ${peer?.info.error ?? "inactive"} — fix it or drop the dependency`;
					}
				}
				if (!why) continue;
				const msg = pick(l, why, whyEn, "plugins.requires.cascade", { dep });
				host.deactivateEntry(id, p);
				markFrozenRefusal(host, byId.get(id) ?? p.info, msg, whyEn);
				hit.push(id);
				changed = true;
				break;
			}
		}
		if (!changed) break;
	}
	return hit;
}
