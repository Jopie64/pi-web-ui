/**
 * 插件 HTTP 面：`/plugins-api/*` 插件路由、插件代理挂载、插件前端文件与共享 SDK 文件。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。插件运行态由 PluginManager 持有，
 * 组合根只负责注入实例、目录与工作区解析。
 */
import { existsSync } from "node:fs";
import type { Express, Request, Response } from "express";
import type { ProxyHit } from "../../http-proxy.js";
import type { PluginManager } from "../../plugins.js";
import { resolvePluginClientFile, resolvePluginSharedFile } from "../../plugins.js";

export interface HttpPluginsDeps {
	app: Express;
	pluginsDir: string;
	pluginSharedDir: string;
	getPluginMgr: () => PluginManager;
	proxyHttp: (hit: ProxyHit, req: Request, res: Response) => void;
	getWorkspace: (clientId: string) => { cwd: string; workspaceRoots?: readonly string[] } | undefined;
	splatParam: (req: Request) => string;
}

export function mountHttpPluginsRoutes(deps: HttpPluginsDeps): void {
	const { app, pluginsDir, pluginSharedDir, getPluginMgr, proxyHttp, getWorkspace, splatParam } = deps;

	app.all(["/plugins-api/:id/*splat", "/plugins-api/:id"], (req, res) => {
		const rest = splatParam(req);
		const cid = typeof req.query.clientId === "string" ? req.query.clientId : "";
		const cs = cid ? getWorkspace(cid) : undefined;
		if (cid && !cs) {
			res.status(400).json({ error: "Unknown client workspace" });
			return;
		}
		getPluginMgr().handleHttp(
			String(req.params.id ?? ""),
			req.method,
			rest,
			req,
			res,
			cs ? { cwd: cs.cwd, roots: cs.workspaceRoots } : undefined,
		);
	});

	app.use((req, res, next) => {
		const hit = getPluginMgr().findProxy(req.path);
		if (!hit) {
			next();
			return;
		}
		proxyHttp(hit, req, res);
	});

	app.get("/plugins/:id/client/*splat", (req, res) => {
		const rest = splatParam(req);
		if (getPluginMgr().isDomBundleBlocked(String(req.params.id ?? ""))) {
			res.status(403).end("dom access not granted (settings > plugins > grant)");
			return;
		}
		const abs = resolvePluginClientFile(pluginsDir, req.params.id, rest);
		if (!abs) {
			res.status(404).end("plugin not found");
			return;
		}
		if (/\.(mjs|js)$/.test(abs)) {
			res.setHeader("Content-Type", "text/javascript; charset=utf-8");
		}
		res.setHeader("Cache-Control", "no-cache");
		res.sendFile(abs, { dotfiles: "allow" }, (err) => {
			if (err && !res.headersSent)
				res
					.status((err as NodeJS.ErrnoException & { statusCode?: number }).statusCode === 404 ? 404 : 500)
					.end("not found");
		});
	});

	app.get("/plugins-shared/*splat", (req, res) => {
		const rest = splatParam(req);
		const abs = resolvePluginSharedFile(pluginSharedDir, rest);
		if (!abs || !existsSync(abs)) {
			res.status(404).end("shared module not found");
			return;
		}
		if (/\.(mjs|js)$/.test(abs)) {
			res.setHeader("Content-Type", "text/javascript; charset=utf-8");
		}
		res.setHeader("Cache-Control", "no-cache");
		res.sendFile(abs, { dotfiles: "allow" }, (err) => {
			if (err && !res.headersSent)
				res
					.status((err as NodeJS.ErrnoException & { statusCode?: number }).statusCode === 404 ? 404 : 500)
					.end("not found");
		});
	});
}
