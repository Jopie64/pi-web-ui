/**
 * 托盘图标的候选路径（纯函数，边界：只回答「去哪儿找」，不做 IO）。
 *
 * 为什么单独一处：壳安装包的 `files` 白名单只有 `dist/desktop`、`dist/browser`、
 * `dist/shared`、`package.json`，`web/public` 与 `web/dist` 都**不进包**。
 * 以前托盘图标只在 `web/{dist,public}/icons` 下找 —— 开发态找得到，装好的壳里全部落空，
 * `new Tray(createEmpty())` 就是「托盘进程在、图标没有」。所以打包后的图标必须由
 * `electron-builder.yml` 的 `extraResources` 落到 `resources/tray/`，这里优先认它。
 */
import { join } from "node:path";

/**
 * 按平台给的文件名顺序。
 *
 * macOS 菜单栏只认**模板图**：纯黑 + alpha 形状，系统按深浅色自动反色；
 * Electron 用同名 `@2x` 自动取高清图（`trayTemplate.png` + `trayTemplate@2x.png`）。
 * 其它平台用彩色小图，没有时再退回模板图与旧的 192 图标。
 */
export function trayIconFiles(platform: NodeJS.Platform): string[] {
	return platform === "darwin"
		? ["trayTemplate.png", "icon-192.png"]
		: ["tray.png", "trayTemplate.png", "icon-192.png"];
}

/**
 * 候选目录顺序：打包后（`resources/tray`）→ 仓库 `desktop/assets`（开发态）
 * → 旧的 `web/dist` 与 `web/public` 图标（只在开发态存在）。
 *
 * `here` 是编译产物 `dist/desktop` 所在目录：往上两级即仓库根。
 */
export function trayIconCandidates(
	platform: NodeJS.Platform,
	resourcesPath: string | undefined,
	here: string,
): string[] {
	const dirs = [
		...(resourcesPath ? [join(resourcesPath, "tray")] : []),
		join(here, "..", "..", "desktop", "assets"),
		join(here, "..", "web", "dist", "icons"),
		join(here, "..", "web", "public", "icons"),
	];
	return dirs.flatMap((dir) => trayIconFiles(platform).map((name) => join(dir, name)));
}

/** 文件名带 `Template` 的是 macOS 模板图（要交给系统按菜单栏配色反色）。 */
export function isTemplateTrayIcon(path: string): boolean {
	return /(^|[\\/])[^\\/]*Template(@2x)?\.png$/i.test(path);
}
