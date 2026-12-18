/**
 * 入站 HTTP 管道：host 守卫、设备 LAN 直连、移动端 CORS、按路径分流的 body 解析
 * （保留 webhook 原始字节）与解析错误回执。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。
 */
import express from "express";
import type { Express, NextFunction, Response } from "express";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isCanvasHookRequest } from "../../canvas/canvas-hooks.js";
import { httpHostAllowed } from "../../host-guard.js";
import type { MobileOriginOptions } from "../../mobile-origin.js";
import { mobileCors } from "../../mobile-origin.js";
import type { RequestAuth } from "../request-auth/index.js";

export interface HttpPipelineDeps {
	app: Express;
	mobileOriginOptions: MobileOriginOptions;
	hasAuthToken: () => boolean;

	deviceLanAccess: { handleRequest(req: IncomingMessage, res: ServerResponse): boolean };
	allowHosts: string[];
}

const SUPERAGENT_WEBHOOK_PATHS = new Set(["/api/superagent/webhooks/github", "/api/superagent/webhooks/feishu"]);

export function isSuperagentWebhook(req: { method?: string; url?: string }): boolean {
	return req.method === "POST" && SUPERAGENT_WEBHOOK_PATHS.has((req.url ?? "").split("?")[0]);
}

export function mountHttpPipeline(deps: HttpPipelineDeps): void {
	const { app, mobileOriginOptions, hasAuthToken, deviceLanAccess, allowHosts } = deps;

	app.use((req, res, next) => {
		const hostHeader = req.headers.host;
		if (typeof hostHeader === "string" && !httpHostAllowed(hostHeader, { allowHosts, hasAuthToken: hasAuthToken() })) {
			res.status(403).end("host not allowed");
			return;
		}
		next();
	});
	app.use((req, res, next) => {
		if (!deviceLanAccess.handleRequest(req, res)) next();
	});
	app.use(mobileCors(mobileOriginOptions));
	const webhookJson = express.json({
		limit: "1mb",
		type: () => true,
		verify: (req, _res, buffer) => {
			if (isSuperagentWebhook(req)) (req as IncomingMessage & { rawBody: Buffer }).rawBody = Buffer.from(buffer);
		},
	});
	const canvasHookJson = express.json({
		limit: "64kb",
		type: () => true,
		verify: (req, _res, buffer) => {
			if (isCanvasHookRequest(req)) (req as IncomingMessage & { rawBody: Buffer }).rawBody = Buffer.from(buffer);
		},
	});
	const defaultJson = express.json({ limit: "10mb" });
	app.use((req, res, next) =>
		(isSuperagentWebhook(req) ? webhookJson : isCanvasHookRequest(req) ? canvasHookJson : defaultJson)(req, res, next),
	);
	app.use((error: unknown, req: IncomingMessage, res: Response, next: NextFunction) => {
		if (isCanvasHookRequest(req) && (error as { type?: string })?.type === "entity.too.large") {
			res.status(413).json({ error: "Canvas webhook body exceeds 64 KiB" });
			return;
		}
		next(error);
	});
}
