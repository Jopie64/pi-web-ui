/**
 * 资源目录 HTTP 面：主题列表 / 目录同步 / 安装卸载、主题 CSS、语言包、
 * 以及「新建目录」工具路由。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。目录与常量仍由组合根持有并注入。
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Express } from "express";
import type { ClientStateStore } from "../../client-state.js";
import { createDirectoryStrict, DirectoryCreateError } from "../../files-service.js";
import {
	installPack,
	isKnownPack,
	listPacks,
	loadServerStrings,
	readPackFile,
	removePack,
	resolveSystemDefaultLocale,
	unloadServerStrings,
} from "../../locales.js";
import {
	installCommunityTheme,
	readThemeCatalog,
	syncThemeCatalog,
	uninstallCommunityTheme,
} from "../../theme-catalog.js";
import { listThemes, readThemeCss, resolveThemeFile } from "../../themes.js";

export interface HttpAssetsDeps {
	app: Express;
	dataDir: string;
	builtinThemesDir: string;
	userThemesDir: string;
	themeCatalogPath: string;
	bootThemeCatalogUrl: string;
	officialThemeCatalogUrl: string;
	localeBaseUrl: string;
	appVersion: () => string;
	sharedStateStore?: ClientStateStore;
}

export function mountHttpAssetsRoutes(deps: HttpAssetsDeps): void {
	const {
		app,
		dataDir,
		builtinThemesDir,
		userThemesDir,
		themeCatalogPath,
		bootThemeCatalogUrl,
		officialThemeCatalogUrl,
		localeBaseUrl,
		appVersion,
		sharedStateStore,
	} = deps;
	const defaultLocale = resolveSystemDefaultLocale();

	if (sharedStateStore) {
		app.get("/api/conversation-order", (_req, res) => {
			res.json(sharedStateStore.getConversationOrder());
		});
		app.put("/api/conversation-order", (req, res) => {
			const body = (req.body ?? {}) as { version?: number; entries?: [string, number][] };
			res.json(sharedStateStore.mergeConversationOrder(body));
		});
	}

	app.get("/api/themes", (_req, res) => {
		res.json({ themes: listThemes(builtinThemesDir, userThemesDir) });
	});
	app.get("/api/themes/catalog", (_req, res) => {
		res.json({
			...readThemeCatalog(themeCatalogPath),
			defaultUrl: officialThemeCatalogUrl,
		});
	});
	app.post("/api/themes/catalog/sync", async (req, res) => {
		const rawUrl = typeof req.body?.url === "string" ? req.body.url.trim() : "";
		const targetUrl = rawUrl || bootThemeCatalogUrl || officialThemeCatalogUrl;
		const result = await syncThemeCatalog(targetUrl, themeCatalogPath);
		if (!result.ok) {
			res.status(502).json({ ok: false, error: result.error || "Theme catalog sync failed" });
			return;
		}
		res.json({
			ok: true,
			...readThemeCatalog(themeCatalogPath),
			defaultUrl: officialThemeCatalogUrl,
		});
	});
	app.post("/api/themes/install", async (req, res) => {
		const id = typeof req.body?.id === "string" ? req.body.id.trim() : "";
		const cssUrl = typeof req.body?.cssUrl === "string" ? req.body.cssUrl.trim() : undefined;
		const result = await installCommunityTheme(id, userThemesDir, themeCatalogPath, { cssUrl });
		if (!result.ok) {
			res.status(400).json({ ok: false, error: result.error || "Failed to install theme" });
			return;
		}
		res.json({ ok: true, themes: listThemes(builtinThemesDir, userThemesDir) });
	});
	app.delete("/api/themes/:id", (req, res) => {
		const id = String(req.params.id ?? "").trim();
		if (!uninstallCommunityTheme(id, userThemesDir)) {
			res.status(404).json({ ok: false, error: "Theme not installed or cannot be removed" });
			return;
		}
		res.json({ ok: true, themes: listThemes(builtinThemesDir, userThemesDir) });
	});

	app.get("/api/locales", (_req, res) => {
		res.json({ packs: listPacks(dataDir), defaultLocale: defaultLocale });
	});
	app.get("/api/locales/:code", (req, res) => {
		const code = String(req.params.code ?? "");
		if (!isKnownPack(code)) {
			res.status(404).end("unknown locale");
			return;
		}
		const pack = readPackFile(dataDir, code);
		if (!pack) {
			res.status(404).end("locale not installed");
			return;
		}
		res.setHeader("Cache-Control", "no-cache");
		res.json(pack);
	});
	app.post("/api/locales/:code/install", async (req, res) => {
		const code = String(req.params.code ?? "");
		if (!isKnownPack(code)) {
			res.status(400).json({ error: `unknown locale: ${code}` });
			return;
		}
		try {
			const meta = await installPack(dataDir, code, { baseUrl: localeBaseUrl, version: appVersion() });
			loadServerStrings(dataDir);
			res.json({ ok: true, ...meta });
		} catch (e) {
			res.status(502).json({ error: e instanceof Error ? e.message : String(e) });
		}
	});
	app.delete("/api/locales/:code", (req, res) => {
		const code = String(req.params.code ?? "");
		if (!isKnownPack(code)) {
			res.status(404).end("unknown locale");
			return;
		}
		if (!removePack(dataDir, code)) {
			res.status(404).end("locale not installed");
			return;
		}
		unloadServerStrings(code);
		res.json({ ok: true });
	});
	app.post("/api/fs/mkdir", async (req, res) => {
		const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
		const targetPath = typeof body.path === "string" ? body.path : "";
		const cwd = typeof body.cwd === "string" ? body.cwd : process.cwd();
		const lang = typeof body.lang === "string" && /^en/i.test(body.lang) ? "en" : "zh";
		try {
			const result = await createDirectoryStrict(targetPath, cwd, lang);
			res.json({ ok: true, ...result });
		} catch (err) {
			const status = err instanceof DirectoryCreateError ? err.status : 400;
			const message = err instanceof Error ? err.message : String(err);
			res.status(status).json({ error: message });
		}
	});
	app.get("/themes/bases/:name.css", (req, res) => {
		if (!/^[A-Za-z0-9_-]+$/.test(req.params.name)) {
			res.status(404).end("base not found");
			return;
		}
		const baseFile = join(builtinThemesDir, "bases", `${req.params.name}.css`);
		if (!existsSync(baseFile) || !statSync(baseFile).isFile()) {
			res.status(404).end("base not found");
			return;
		}
		res.setHeader("Content-Type", "text/css; charset=utf-8");
		res.setHeader("Cache-Control", "no-cache");
		res.sendFile(baseFile);
	});

	app.get("/themes/:id.css", (req, res) => {
		const file = resolveThemeFile(builtinThemesDir, userThemesDir, req.params.id);
		if (!file) {
			res.status(404).end("theme not found");
			return;
		}
		res.setHeader("Content-Type", "text/css; charset=utf-8");
		res.setHeader("Cache-Control", "no-cache");
		const css = readThemeCss(file);
		res.send(css);
	});
}
