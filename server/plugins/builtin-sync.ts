/** 随包插件同步：把安装包内置插件物化/升级到插件目录；只依赖传入的宿主视图，不反向依赖事件面。 */
import { cpSync, existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { UiPluginCatalogEntry } from "../../shared/protocol.js";
import { prepareBundledPlugins } from "../plugin-bundled.js";
import { materializePlugin } from "../plugin-materialize.js";
import { readManifestVersion } from "../plugin-settings-store.js";
import { ID_RE } from "../plugin-ui.js";
import { compareVersions, ensureBackup } from "../plugin-updater.js";

/** 随包同步需要的最小宿主视图（由入口装配）。 */
export interface BuiltinSyncHost {
	/** 随包插件目录清单文件（未配置时跳过同步）。 */
	readonly builtinCatalogPath: string | undefined;
	readonly dataDir: string;
	readonly pluginsDir: string;
	catalog(): UiPluginCatalogEntry[];
}
export async function syncBuiltinPlugins(host: BuiltinSyncHost): Promise<void> {
	if (!host.builtinCatalogPath || !existsSync(host.builtinCatalogPath)) return;
	const builtinDir = dirname(host.builtinCatalogPath);
	if (!existsSync(builtinDir)) return;
	const builtinSdkDir = join(dirname(builtinDir), "plugin-sdk");
	const targetSdkDir = join(host.dataDir, "plugin-sdk");
	if (existsSync(builtinSdkDir)) {
		try {
			cpSync(builtinSdkDir, targetSdkDir, { recursive: true });
		} catch {}
	}
	try {
		const outcomes = await prepareBundledPlugins(
			host.dataDir,
			host.builtinCatalogPath,
			new Set(
				host
					.catalog()
					.filter((entry) => entry.origin === "custom")
					.map((entry) => entry.id),
			),
		);
		for (const outcome of outcomes) {
			if (outcome.status === "repaired") {
				console.log(`[plugins] 随包插件 ${outcome.id} 就地修复（缺回执或文件不全）→ ${outcome.files} 个文件`);
			} else if (outcome.status === "failed" || outcome.status === "source-invalid") {
				console.warn(`[plugins] 随包插件 ${outcome.id} 物化失败：${outcome.error ?? outcome.status}`);
			}
		}
	} catch (err) {
		console.warn("[plugins] Preparing bundled modules failed:", err);
	}
	let names: string[];
	try {
		names = readdirSync(host.pluginsDir);
	} catch {
		return;
	}
	let builtinCatalogIds: Set<string>;
	try {
		const catalogEntries = JSON.parse(readFileSync(host.builtinCatalogPath, "utf8")) as Array<{ id?: string }>;
		builtinCatalogIds = new Set(catalogEntries.map((e) => e?.id).filter((id): id is string => typeof id === "string"));
	} catch {
		builtinCatalogIds = new Set();
	}
	for (const name of names) {
		if (!ID_RE.test(name) || !builtinCatalogIds.has(name)) continue;
		const targetDir = join(host.pluginsDir, name);
		const sourceDir = join(builtinDir, name);
		try {
			if (lstatSync(targetDir).isSymbolicLink()) {
				continue;
			}
		} catch {}
		const targetManifest = join(targetDir, "manifest.json");
		const sourceManifest = join(sourceDir, "manifest.json");
		if (!existsSync(sourceDir) || !existsSync(sourceManifest)) continue;
		try {
			const srcRaw = JSON.parse(readFileSync(sourceManifest, "utf8")) as { version?: string };
			const srcVer = typeof srcRaw.version === "string" ? srcRaw.version.trim() : "";
			const tgtVer = readManifestVersion(targetManifest);
			const upgrade = Boolean(srcVer && tgtVer && compareVersions(srcVer, tgtVer) > 0);
			const outcome = await materializePlugin({
				id: name,
				sourceDir,
				targetDir,
				upgrade,
				beforeOverwrite: () => {
					ensureBackup(host.dataDir, name, { source: `builtin:${srcVer}` });
				},
			});
			if (outcome.status === "failed" || outcome.status === "source-invalid") {
				console.warn(`[plugins] 自动同步内置插件 ${name} 失败：${outcome.error ?? outcome.status}`);
			} else if (outcome.status === "upgraded") {
				console.log(`[plugins] 内置插件 ${name} 随宿主自动同步升级：${tgtVer} → ${srcVer}`);
			} else if (outcome.status === "repaired") {
				console.log(`[plugins] 内置插件 ${name} 重新物化（缺回执或文件不全）→ ${outcome.files} 个文件`);
			}
		} catch (err) {
			console.warn(`[plugins] 自动同步内置插件 ${name} 失败:`, err);
		}
	}
}
