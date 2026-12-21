/** 激活预检：manifest、宿主 API 版本、requires、engines 与 peer 校验；只判定能否继续并登记失败原因。 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pick, type ServerLang } from "../i18n.js";
import { readHostVersion, satisfiesEnginesConstraint } from "../plugin-manifest.js";
import { formatManifestIssue, isKnownPermission, validatePluginManifest } from "../plugin-manifest-validate.js";
import type { UiPluginInfo } from "../../shared/protocol.js";
import { PLUGIN_API_VERSION, type LoadedPlugin } from "./contracts.js";

export interface ActivationPreflightPort {
	readonly pluginsDir: string;
	readonly loaded: Map<string, LoadedPlugin>;
	pushRuntimeDiag(pluginId: string, message: string): void;
	diagnosticsOf(pluginId: string): string[] | undefined;
}

export interface ActivationPreflightResult {
	readonly permsDeclared: string[];
	readonly permFamilies: Set<string>;
	readonly strict: boolean;
}

/** manifest 校验；失败时登记错误条目并返回 false（发生在处理器集合创建之前）。 */
export function preflightManifest(
	port: ActivationPreflightPort,
	info: UiPluginInfo,
	dir: string,
	l: ServerLang,
): boolean {
	try {
		const parsedManifest: unknown = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
		const mvActivate = validatePluginManifest(parsedManifest, info.id);
		if (mvActivate.errors.length > 0) {
			const first = mvActivate.errors[0]!;
			const msg = pick(
				l,
				`manifest 校验失败：${first.message} —— 修复后点“重新扫描”`,
				`manifest validation failed: ${first.messageEn} — fix it, then hit Rescan`,
				"plugins.manifest.invalid",
				{ name: info.id, path: first.path, message: first.messageEn },
			);
			console.error(`[plugin:${info.id}] ${msg}`);
			for (const e of mvActivate.errors) port.pushRuntimeDiag(info.id, formatManifestIssue(e));
			for (const w of mvActivate.warnings) port.pushRuntimeDiag(info.id, formatManifestIssue(w));
			port.loaded.set(info.id, {
				info: { ...info, error: msg, diagnostics: port.diagnosticsOf(info.id) },
				toolHandlers: new Set(),
				runHandlers: new Set(),
				convChangeHandlers: new Set(),
				attachHandlers: new Set(),
				cwdHandlers: new Set(),
				httpRoutes: new Map(),
				settingsHandlers: new Set(),
			});
			return false;
		}
	} catch {}
	return true;
}

/** 宿主 API / requires / engines / peer 预检；返回 null 表示激活到此为止。 */
export function preflightCapabilities(
	port: ActivationPreflightPort,
	info: UiPluginInfo,
	dir: string,
	l: ServerLang,
	recordFailure: (msg: string) => void,
): ActivationPreflightResult | null {
	let apiVersion = 1;
	try {
		apiVersion = Number(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).apiVersion ?? 1) || 1;
	} catch {}
	if (apiVersion > PLUGIN_API_VERSION) {
		const msg = pick(
			l,
			`插件要求宿主 API v${apiVersion}，当前宿主 v${PLUGIN_API_VERSION} —— 请升级 pi-web-ui`,
			`Plugin requires host API v${apiVersion} but the host is v${PLUGIN_API_VERSION} — please upgrade pi-web-ui`,
			"plugins.host.api.mismatch",
			{ apiVersion, PLUGIN_API_VERSION },
		);
		console.error(`[plugin:${info.id}] ${msg}`);
		port.pushRuntimeDiag(
			info.id,
			`requires host API v${apiVersion} but host is v${PLUGIN_API_VERSION} — please upgrade pi-web-ui`,
		);
		recordFailure(msg);
		return null;
	}
	const permsDeclared = (info.permissions ?? []).slice();
	const strict = permsDeclared.length > 0 || apiVersion >= 2;
	const permFamilies = new Set(permsDeclared.map((x) => x.split(":")[0]!));
	const req = info.requires;
	if (req) {
		const refuseRequires = (zh: string, en: string, key: string, vars?: Record<string, unknown>): boolean => {
			const msg = pick(l, zh, en, key, vars);
			console.error(`[plugin:${info.id}] ${msg}`);
			port.pushRuntimeDiag(info.id, en);
			recordFailure(msg);
			return true;
		};
		if (req.hostApi !== undefined && req.hostApi > PLUGIN_API_VERSION) {
			refuseRequires(
				`插件要求宿主 API v${req.hostApi}+，当前宿主 v${PLUGIN_API_VERSION} —— 请升级 pi-web-ui`,
				`Plugin requires host API v${req.hostApi}+ but the host is v${PLUGIN_API_VERSION} — please upgrade pi-web-ui`,
				"plugins.requires.hostapi",
				{ hostApi: req.hostApi, PLUGIN_API_VERSION },
			);
			return null;
		}
		let refused = false;
		for (const f of req.families ?? []) {
			if (!isKnownPermission(f)) {
				refuseRequires(
					`插件 requires 声明了未知能力族「${f}」（拼写？或需要更新 pi-web-ui）—— 请修正 manifest.requires.families`,
					`Plugin requires unknown family "${f}" (typo? or needs newer pi-web-ui) — fix manifest.requires.families`,
					"plugins.requires.family.unknown",
					{ family: f },
				);
				refused = true;
				break;
			}
			const fam = f.split(":")[0]!;
			if (!permFamilies.has(fam)) {
				refuseRequires(
					`插件 requires 需要「${fam}」族，但 permissions 里没声明 —— 加上它，否则运行时必被门控拒绝`,
					`Plugin requires family "${fam}" but does not declare it in permissions — add it, otherwise every call will be denied`,
					"plugins.requires.family.undeclared",
					{ family: fam },
				);
				refused = true;
				break;
			}
		}
		if (refused) return null;
		for (const dep of req.plugins ?? []) {
			if (dep === info.id) {
				refuseRequires(
					`插件 requires 依赖了自己（${dep}）—— 请删掉这条自依赖`,
					`Plugin requires itself (${dep}) — remove the self-dependency`,
					"plugins.requires.self",
					{ dep },
				);
				refused = true;
				break;
			}
			if (!existsSync(join(port.pluginsDir, dep, "manifest.json"))) {
				refuseRequires(
					`插件 requires 对等插件「${dep}」但它没安装（plugins/${dep}/ 缺失）—— 先装上它`,
					`Plugin requires peer "${dep}" which is not installed (plugins/${dep}/ missing) — install it first`,
					"plugins.requires.peer.missing",
					{ dep },
				);
				refused = true;
				break;
			}
			if (existsSync(join(port.pluginsDir, dep, "index.mjs"))) {
				const peer = port.loaded.get(dep);
				if (!peer) {
					refuseRequires(
						`插件 requires 对等插件「${dep}」但它尚未激活 —— 请先解决它的问题`,
						`Plugin requires peer "${dep}" which is not active yet — fix it first`,
						"plugins.requires.peer.inactive",
						{ dep },
					);
					refused = true;
					break;
				}
				if (peer.info.error) {
					refuseRequires(
						`插件 requires 对等插件「${dep}」但它激活失败：${peer.info.error}`,
						`Plugin requires peer "${dep}" which failed to activate: ${peer.info.error}`,
						"plugins.requires.peer.failed",
						{ dep },
					);
					refused = true;
					break;
				}
			}
		}
		if (refused) return null;
	}
	const enginesReq = info.engines?.["pi-web-ui"];
	if (typeof enginesReq === "string" && enginesReq.trim()) {
		const hostVer = readHostVersion();
		const verdict = hostVer ? satisfiesEnginesConstraint(enginesReq, hostVer) : null;
		if (verdict === false) {
			const msg = pick(
				l,
				`插件要求 pi-web-ui ${enginesReq}，当前宿主版本 ${hostVer} —— 请升级 pi-web-ui`,
				`Plugin requires pi-web-ui ${enginesReq} but the host is ${hostVer} — please upgrade pi-web-ui`,
				"plugins.host.engines.mismatch",
				{ enginesReq, hostVer },
			);
			console.error(`[plugin:${info.id}] ${msg}`);
			port.pushRuntimeDiag(
				info.id,
				`requires pi-web-ui ${enginesReq} but host is ${hostVer} — please upgrade pi-web-ui`,
			);
			recordFailure(msg);
			return null;
		}
		if (verdict === null) {
			console.warn(`[plugin:${info.id}] engines 约束「${enginesReq}」解析失败，已放行（不阻断激活）`);
			port.pushRuntimeDiag(info.id, `engines constraint "${enginesReq}" unparseable, allowed without blocking`);
		}
	}
	for (const peer of info.peerPlugins ?? []) {
		if (!existsSync(join(port.pluginsDir, peer))) {
			console.warn(`[plugin:${info.id}] 对等插件缺失：${peer}（仅警告，不阻断激活）`);
			port.pushRuntimeDiag(info.id, `peer plugin missing: ${peer} (warn only, activation continues)`);
		}
	}
	return { permsDeclared, permFamilies, strict };
}
