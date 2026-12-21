import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, cpSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runGit } from "./git-run.js";
import { pick, type ServerLang } from "./i18n.js";
import { parseInstallSpec, manifestCandidateUrls } from "./plugin-install-spec.js";
import { copyTree } from "./fs-copy.js";
import { pluginCodeDir, pluginsRootDir } from "./plugin-paths.js";

const PLUGIN_ID_RE = /^[A-Za-z0-9_-]+$/;
export const BACKUP_KEEP = 3;

const here = dirname(fileURLToPath(import.meta.url));

export function resolveDefaultPkgRoot(): string | undefined {
	if (process.env.KEEL_PKG_ROOT && existsSync(process.env.KEEL_PKG_ROOT)) {
		return process.env.KEEL_PKG_ROOT;
	}
	const candidates = [resolve(here, ".."), resolve(here, "..", ".."), resolve(here, "..", "..", "..")];
	for (const c of candidates) {
		if (existsSync(join(c, "package.json"))) return c;
	}
	return undefined;
}

export type Exec = (cmd: string, args: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>;

/**
 * `Exec` 的默认实现：单源 `runGit` 的薄封装（超时用 `GIT_DEFAULT_TIMEOUT_MS`，已内置 windowsHide）。
 * `cmd` 形参是当年直通 `execFile` 留下的；`runGit` 只会跑 git，其他命令一律按失败返回。
 * 单测通过注入假 `Exec` 覆盖这里（`tests/unit/plugin-updater.test.ts`），签名不能改。
 */
export const execGit: Exec = async (cmd, args) => {
	if (cmd !== "git") return { ok: false, stdout: "", stderr: `unsupported git adapter command: ${cmd}` };
	const result = await runGit(args, { cwd: process.cwd() });
	return { ok: result.ok, stdout: result.stdout, stderr: result.stderr };
};

export function ensureBackup(dataDir: string, id: string, opts?: { source?: string }): string | null {
	if (!PLUGIN_ID_RE.test(id)) return null;
	const target = pluginCodeDir(dataDir, id);
	if (!existsSync(target)) return null;
	const ts = stamp();
	const dest = join(dataDir, "plugin-backups", `${id}-${ts}`);
	try {
		mkdirSync(dirnameOf(dest)!, { recursive: true });
		copyTree(target, dest, { skip: [".git", "node_modules", "whisper-cache"] });
		writeFileSync(join(dest, ".pi-backup.json"), JSON.stringify({ id, ts, source: opts?.source }, null, 2) + "\n");
		pruneBackups(dataDir, id);
		return ts;
	} catch (err) {
		try {
			rmSync(dest, { recursive: true, force: true });
		} catch {}
		console.warn(`[plugin-updater] 备份 ${id} 失败：`, err instanceof Error ? err.message : err);
		return null;
	}
}

export function listBackups(dataDir: string, id: string): string[] {
	if (!PLUGIN_ID_RE.test(id)) return [];
	const dir = join(dataDir, "plugin-backups");
	let names: string[] = [];
	try {
		names = readdirSync(dir);
	} catch {
		return [];
	}
	const re = new RegExp(`^${id.replace(/[^A-Za-z0-9_-]/g, "")}-(\\d{8}-\\d{9})$`);
	return names
		.filter((n) => re.test(n) && existsSync(join(dir, n, ".pi-backup.json")))
		.sort()
		.reverse();
}

export function restoreBackup(dataDir: string, id: string): string | null {
	const backups = listBackups(dataDir, id);
	if (backups.length === 0) return null;
	const src = join(dataDir, "plugin-backups", backups[0]);
	const target = pluginCodeDir(dataDir, id);
	try {
		if (existsSync(target)) {
			const keepDirs = new Set(["node_modules", "whisper-cache"]);
			for (const entry of readdirSync(target)) {
				if (keepDirs.has(entry)) continue;
				rmSync(join(target, entry), { recursive: true, force: true });
			}
		}
		mkdirSync(target, { recursive: true });
		cpSync(src, target, { recursive: true });
		rmSync(src, { recursive: true, force: true });
		return backups[0];
	} catch (err) {
		console.warn(`[plugin-updater] 回滚 ${id} 失败：`, err instanceof Error ? err.message : err);
		return null;
	}
}

export function pruneBackups(dataDir: string, id: string, keep = BACKUP_KEEP): void {
	const backups = listBackups(dataDir, id);
	for (const b of backups.slice(keep)) {
		try {
			rmSync(join(dataDir, "plugin-backups", b), { recursive: true, force: true });
		} catch {}
	}
}

/** 把安装源（github 简写 / https / file:// / 本地路径）归一成 git 远程 URL；认不出来返回 null。 */
export function remoteUrlOf(spec: string): string | null {
	const clean = String(spec ?? "").trim();
	if (!clean) return null;
	if (existsSync(clean)) return clean;
	if (/^file:\/\//i.test(clean)) return clean.slice("file://".length);
	let s = clean.replace(/^git@([^:]+):/, "");
	const m = s.match(/^https?:\/\/(?:www\.)?github\.com\/(.+?)(?:\.git)?\/?$/i);
	if (m) [, s] = m;
	s = s.split("#")[0];
	const segs = s.split("/").filter(Boolean);
	if (segs.length < 2) return null;
	const repo = segs[0] + "/" + segs[1].replace(/\.git$/, "");
	return `https://github.com/${repo}.git`;
}

export async function resolveRemoteSha(spec: string, gitExec: Exec = execGit): Promise<string | null> {
	const remote = remoteUrlOf(spec);
	if (!remote) return null;
	const res = await gitExec("git", ["ls-remote", remote, "HEAD"]);
	if (!res.ok) return null;
	const sha = res.stdout.match(/^([0-9a-f]{40,64})\s+HEAD/m)?.[1] ?? null;
	return sha ? sha.slice(0, 12) : null;
}

export interface PluginUpdateInfo {
	id: string;
	name?: string;
	version?: string;
	latestVersion?: string | null;
	source: string;
	localSha: string | null;
	remoteSha: string | null;
	updatable: boolean;
	builtin?: boolean;
	error?: string;
}

export type PluginManifestFetcher = (
	url: string,
	init?: { signal?: AbortSignal },
) => Promise<{ ok: boolean; status?: number; json: () => Promise<unknown> }>;

export interface CheckPluginUpdatesOptions {
	builtinCatalogPath?: string;
	pkgRoot?: string;
	fetcher?: PluginManifestFetcher;
	/** 只查这些插件 id（缺省 = 目录里的全部）：设置页里单个插件的「检查更新」走这条。 */
	only?: readonly string[];
}

/** 单个插件检查的网络并发度：以前是串行，N 个插件 = N ×（清单 6s + ls-remote 15s）。 */
const CHECK_CONCURRENCY = 4;

/** 版本比较的实现在 `shared/version-compare.ts`（单源）；这里只保留既有的导出面。 */
import { compareVersions } from "../shared/version-compare.js";

export { compareVersions };

export function isBuiltinPlugin(id: string, source?: string, builtinCatalogPath?: string): boolean {
	if (source && /xing-shuyin\/(?:keel|pi-web-ui)\/plugins\//i.test(source)) return true;
	const catPath =
		builtinCatalogPath ??
		(() => {
			const pkgRoot = resolveDefaultPkgRoot();
			return pkgRoot ? join(pkgRoot, "plugins", "catalog.json") : undefined;
		})();
	if (catPath && existsSync(catPath)) {
		try {
			const raw = JSON.parse(readFileSync(catPath, "utf8")) as unknown[];
			if (Array.isArray(raw)) {
				return raw.some((e) => (e as { id?: string })?.id === id);
			}
		} catch {}
	}
	return false;
}

async function fetchRemoteVersion(source: string, fetcher?: PluginManifestFetcher): Promise<string | null> {
	const spec = parseInstallSpec(source);
	if (spec.kind === "path" && spec.normalized) {
		const manifestFile = join(spec.normalized, "manifest.json");
		if (existsSync(manifestFile)) {
			try {
				const data = JSON.parse(readFileSync(manifestFile, "utf8")) as { version?: unknown };
				if (typeof data?.version === "string" && data.version.trim()) {
					return data.version.trim();
				}
			} catch {}
		}
	}
	const urls = manifestCandidateUrls(spec);
	if (urls.length === 0) return null;
	const fetchImpl = fetcher ?? (typeof fetch === "function" ? (fetch as unknown as PluginManifestFetcher) : null);
	if (!fetchImpl) return null;
	for (const url of urls) {
		try {
			const ctrl = new AbortController();
			const timer = setTimeout(() => ctrl.abort(), 6000);
			const res = await fetchImpl(url, { signal: ctrl.signal }).finally(() => clearTimeout(timer));
			if (!res.ok) continue;
			const data = (await res.json()) as { version?: unknown };
			if (typeof data?.version === "string" && data.version.trim()) {
				return data.version.trim();
			}
		} catch {}
	}
	return null;
}

/** 随包 catalog 里每个插件的版本（`plugins/catalog.json` 随 npm 包发布，是内置插件的本地基线）。 */
function readCatalogVersions(catalogPath?: string): Map<string, string> {
	const out = new Map<string, string>();
	if (!catalogPath || !existsSync(catalogPath)) return out;
	try {
		const raw = JSON.parse(readFileSync(catalogPath, "utf8")) as unknown;
		if (!Array.isArray(raw)) return out;
		for (const e of raw) {
			const entry = e as { id?: unknown; version?: unknown };
			if (typeof entry?.id === "string" && typeof entry?.version === "string" && entry.version.trim()) {
				out.set(entry.id, entry.version.trim());
			}
		}
	} catch {}
	return out;
}

export async function checkPluginUpdates(
	dataDir: string,
	gitExec: Exec = execGit,
	lang?: () => ServerLang,
	opts?: CheckPluginUpdatesOptions,
): Promise<PluginUpdateInfo[]> {
	const l = lang?.() ?? "en";
	const effectivePkgRoot = opts?.pkgRoot ?? resolveDefaultPkgRoot();
	const effectiveCatalogPath =
		opts?.builtinCatalogPath ?? (effectivePkgRoot ? join(effectivePkgRoot, "plugins", "catalog.json") : undefined);
	const only = opts?.only && opts.only.length > 0 ? new Set(opts.only) : null;
	const catalogVersions = readCatalogVersions(effectiveCatalogPath);

	const pluginsDir = pluginsRootDir(dataDir);
	let names: string[] = [];
	try {
		names = readdirSync(pluginsDir).sort();
	} catch {
		return [];
	}

	// 同一个仓库的内置插件（qq / response-speed / …）共享一次 `git ls-remote`：不缓存就是 N 次。
	const remoteShaCache = new Map<string, Promise<string | null>>();
	const resolveRemoteShaOnce = (source: string): Promise<string | null> => {
		const key = remoteUrlOf(source) ?? source;
		let pending = remoteShaCache.get(key);
		if (!pending) {
			pending = resolveRemoteSha(source, gitExec).catch(() => null);
			remoteShaCache.set(key, pending);
		}
		return pending;
	};

	const checkOne = async (n: string): Promise<PluginUpdateInfo | null> => {
		const dir = join(pluginsDir, n);
		try {
			const sourceJson = readFileSync(join(dir, ".pi-source.json"), "utf8");
			const { source } = JSON.parse(sourceJson) as { source?: string };
			if (!source) return null;
			let localSha: string | null = null;
			try {
				localSha = readFileSync(join(dir, ".pi-git-sha"), "utf8").trim() || null;
			} catch {
				localSha = null;
			}
			let name: string | undefined;
			let version: string | undefined;
			try {
				const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as {
					name?: string;
					version?: string;
				};
				name = m.name;
				if (typeof m.version === "string" && m.version.trim()) {
					version = m.version.trim();
				}
			} catch {}

			const parsedSpec = parseInstallSpec(source);
			const isSubpath = Boolean(parsedSpec.subpath);
			const builtin = isBuiltinPlugin(n, source, effectiveCatalogPath);
			let latestVersion: string | null = null;

			// 本地基线：先看随包插件清单（开发/桌面版有），再看随包 catalog（npm 包只带 catalog）。
			// 以前只有前者，npm 包里的内置插件永远只能靠网络拿最新版 → 断网/超时就变成「检查失败」。
			if (effectivePkgRoot) {
				const localPkgManifest = join(effectivePkgRoot, "plugins", n, "manifest.json");
				if (existsSync(localPkgManifest)) {
					try {
						const rawPkg = JSON.parse(readFileSync(localPkgManifest, "utf8")) as { version?: string };
						if (typeof rawPkg?.version === "string" && rawPkg.version.trim()) {
							latestVersion = rawPkg.version.trim();
						}
					} catch {}
				}
			}
			const catalogVer = catalogVersions.get(n) ?? null;
			if (catalogVer && (!latestVersion || compareVersions(catalogVer, latestVersion) > 0)) {
				latestVersion = catalogVer;
			}

			// 远端清单是「有没有比随包更新」的唯一来源；拿不到时回退到本地基线，而不是直接报错。
			try {
				const remoteVer = await fetchRemoteVersion(source, opts?.fetcher);
				if (remoteVer && (!latestVersion || compareVersions(remoteVer, latestVersion) > 0)) {
					latestVersion = remoteVer;
				}
			} catch {}

			// 版本号已经能定结论时不再跑 `git ls-remote`（15s 超时的那一次）：它只给没有版本号的源兜底。
			let remoteSha: string | null = null;
			let error: string | undefined;
			if (!latestVersion || !version) {
				try {
					remoteSha = await resolveRemoteShaOnce(source);
				} catch (err) {
					error = err instanceof Error ? err.message : String(err);
					remoteSha = null;
				}
			}

			let updatable = false;
			if (latestVersion && version) {
				updatable = compareVersions(latestVersion, version) > 0;
			} else if (latestVersion && !version) {
				updatable = true;
			} else if (!isSubpath && remoteSha) {
				updatable = !localSha || localSha !== remoteSha;
			}

			if (!updatable && !latestVersion && !remoteSha && !error) {
				error = pick(
					l,
					"无法检查（非 git 源或 git 不可用）",
					"Cannot check (non-git source or git unavailable)",
					"pluginupdate.cannot.check",
				);
			} else if (!updatable && isSubpath && !latestVersion && !error) {
				error = pick(
					l,
					"无法检查（未能获取远端插件清单）",
					"Cannot check (failed to fetch remote plugin manifest)",
					"pluginupdate.subpath.manifest.failed",
				);
			}

			return {
				id: n,
				name,
				version,
				latestVersion,
				source,
				localSha,
				remoteSha,
				updatable,
				builtin,
				error,
			};
		} catch {
			return null;
		}
	};

	const targets = names.filter((n) => PLUGIN_ID_RE.test(n) && (!only || only.has(n)));
	const results: Array<PluginUpdateInfo | null> = Array.from({ length: targets.length });
	let cursor = 0;
	async function worker(): Promise<void> {
		while (cursor < targets.length) {
			const i = cursor++;
			results[i] = await checkOne(targets[i]!);
		}
	}
	await Promise.all(Array.from({ length: Math.min(CHECK_CONCURRENCY, targets.length) }, worker));
	return results.filter((r): r is PluginUpdateInfo => r !== null).sort((a, b) => a.id.localeCompare(b.id));
}

function stamp(): string {
	const d = new Date();
	const p = (x: number, n = 2) => String(x).padStart(n, "0");
	return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${p(d.getMilliseconds(), 3)}`;
}

function dirnameOf(p: string): string | null {
	const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
	return i >= 0 ? p.slice(0, i) : null;
}
