/**
 * 内部 MCP 端点：工具桥接（Claude/Codex/DSH…）通过 loopback 调进来的入口。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。只允许本机地址。
 */
import express from "express";
import type { Express } from "express";
import type { AddressInfo } from "node:net";
import { isLoopbackAddress } from "../../server-config.js";
import { internalMcpRegistry } from "../../universal/index.js";

/** 监听端口就绪后的内部 MCP URL；端口未知时返回 null。 */
export function internalMcpUrl(
	httpServer: { address(): AddressInfo | string | null },
	fallbackPort: number,
): string | null {
	const addr = httpServer.address();
	const port = typeof addr === "object" && addr ? addr.port : fallbackPort;
	return port > 0 ? `http://127.0.0.1:${port}/__pi/internal-mcp` : null;
}

export function mountInternalMcpRoute(app: Express): void {
	app.all("/__pi/internal-mcp", express.json({ limit: "2mb" }), (req, res) => {
		if (!isLoopbackAddress(req.socket?.remoteAddress)) {
			res.status(403).end();
			return;
		}
		if (req.method === "POST") {
			void internalMcpRegistry.handleHttp(req, res);
			return;
		}
		if (req.method === "DELETE") {
			res.status(204).end();
			return;
		}
		res.status(405).end();
	});
}
