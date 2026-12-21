/**
 * Web 静态资源与构建诊断页：首页、assets、SPA 回退与「装包不完整」诊断。
 * 从 server/index.ts 抽出（Phase 2 组合根收窄），对外只有 mountWebStatic 与 webDistPath。
 */
import compression from "compression";
import { existsSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import express, { type Express, type Response } from "express";
import { classifyKernelInstall, describeKernelInstall } from "../../kernel-identity.js";
import { getAppVersion, getPkgRoot } from "../../pkg-info.js";
import {
	describeWebBuild,
	resolveWebBuild,
	WEB_BUILD_REPAIR_COMMAND,
	WEB_BUILD_RETRY_SECONDS,
	webBuildDiagnosticHtml,
} from "../../../shared/web-build.js";

/** 接力子进程的标记（外部编排换启新进程时置 `1`）。单源在这里：锁要先等老内核腾出来。 */
export const RESTART_CHILD_ENV = "KEEL_RESTART_CHILD";

const pkgRoot = getPkgRoot();
const webDist = join(pkgRoot, "web", "dist");

export function webDistPath(): string {
	return webDist;
}

let buildIdCache: string | null = null;

/** 构建标识（来自 web/dist 的 meta 或 assets 文件名），用于日志与诊断。 */
export function webBuildId(): string {
	if (buildIdCache === null) {
		try {
			const html = readFileSync(join(webDist, "index.html"), "utf8");
			buildIdCache =
				html.match(/<meta\s+name="pi-web-build-id"\s+content="([^"]+)"/)?.[1] ??
				html.match(/(?:\/|\.\/)assets\/index-([A-Za-z0-9_-]+)\.js/)?.[1] ??
				"";
		} catch {
			buildIdCache = "";
		}
	}
	return buildIdCache;
}

/** 页面打不开时回什么：诊断页（缺什么 / 怎么修 / 每 N 秒自检），绝不再谎报「正在更新」。 */
function sendWebBuildDiagnostic(res: Response, build: ReturnType<typeof resolveWebBuild>): void {
	if (res.headersSent) return;
	res.status(503);
	res.setHeader("Cache-Control", "no-store");
	res.setHeader("Retry-After", String(WEB_BUILD_RETRY_SECONDS));
	res.type("html").send(
		webBuildDiagnosticHtml(build, {
			version: getAppVersion(),
			installKind: describeKernelInstall(classifyKernelInstall(pkgRoot)),
		}),
	);
}

/**
 * 挂载 Web 静态资源。`dataDir` 用于读取「禁用前端缓存」的全局设置（route 在客户端连上之前就注册了）。
 */
export function mountWebStatic(app: Express, opts: { dataDir: string }): void {
	function readDevNoCacheSetting(): boolean | undefined {
		try {
			const raw = readFileSync(join(opts.dataDir, "client-state.json"), "utf8");
			const all = JSON.parse(raw) as Record<string, { settings?: { devNoCache?: unknown } }>;
			const v = all["__settings__"]?.settings?.devNoCache;
			return typeof v === "boolean" ? v : undefined;
		} catch {
			return undefined;
		}
	}

	// 装包完整性的唯一判据：看入口文件，不看目录（目录在、入口不在 = 装到一半，见 server/web-build.ts）。
	const WEB_BUILD_AT_BOOT = resolveWebBuild(webDist);
	if (!WEB_BUILD_AT_BOOT.ok) {
		console.error(`✖ ${describeWebBuild(WEB_BUILD_AT_BOOT)}：这份安装不完整，浏览器界面打不开。`);
		console.error(`  修复：${WEB_BUILD_REPAIR_COMMAND}（装好后重启内核）。API / 手机 / 设备中心不受影响。`);
		// 受托管的重启：宁可不起来（由壳给出修复入口），也不要起一份「能连上但没有界面」的内核。
		if (process.env[RESTART_CHILD_ENV]) process.exit(1);
	}
	if (WEB_BUILD_AT_BOOT.ok) app.use(compression());
	app.use(
		express.static(webDist, {
			setHeaders(res, filePath) {
				if (filePath.includes(`${sep}assets${sep}`)) {
					// 同名资源（本地热修 / 重新构建但文件名不变）改为校验式缓存：带上 ETag/Last-Modified 回源，
					// 不再 immutable 强缓存——否则每次改完 css/js 都必须手动硬刷新才看得到。
					res.setHeader("Cache-Control", "no-cache");
				}
			},
		}),
	);
	app.use((req, res, next) => {
		const p = req.path;
		if (
			p.startsWith("/assets/") ||
			p.startsWith("/icons/") ||
			p === "/favicon.svg" ||
			p === "/icon.ico" ||
			p === "/manifest.webmanifest"
		) {
			res.status(404).end();
			return;
		}
		next();
	});
	app.get(/^\/(?!api\/|ws).*/, (_req, res) => {
		// 每个页面请求都现算一次：装包被补好（npm 重装 / 安装包更新完成）后无需重启内核。
		const build = resolveWebBuild(webDist);
		if (!build.ok) {
			sendWebBuildDiagnostic(res, build);
			return;
		}
		const devCache = process.env.KEEL_DEV_CACHE;
		const fromSource = existsSync(join(pkgRoot, ".git"));
		const envDefault = devCache !== undefined ? devCache !== "0" : fromSource;
		const stored = readDevNoCacheSetting();
		const noStore = stored ?? envDefault;
		res.setHeader("Cache-Control", noStore ? "no-store" : "public, max-age=0");
		res.sendFile(build.entry, { dotfiles: "allow" }, (err) => {
			if (!err) return;
			// 判定与落盘之间被打断（更新正在覆盖）→ 同样给诊断页，不给一句假的「更新中」。
			const late = resolveWebBuild(webDist);
			if (!late.ok) {
				sendWebBuildDiagnostic(res, late);
				return;
			}
			console.error(`[web] 首页读取失败：${err.message}`);
			if (res.headersSent) return;
			res.status(500).type("text").send("页面读取失败：请查看内核日志并重启内核。");
		});
	});
}
