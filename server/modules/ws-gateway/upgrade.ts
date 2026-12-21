/**
 * HTTP `upgrade` 处理：设备 LAN / 远程桌面直连、插件 WS 代理与 `/ws` Origin/Auth 鉴权。
 */
import type { IncomingMessage, Server as HttpServer } from "node:http";
import { createConnection } from "node:net";
import type { Duplex } from "node:stream";
import type { WebSocket, WebSocketServer } from "ws";
import type { RequestAuth } from "../request-auth/index.js";

export interface WsUpgradeDeps {
	httpServer: HttpServer;
	wss: WebSocketServer;
	authToken: () => string;
	originAllowed: (req: IncomingMessage) => boolean;
	tokenOk: (req: IncomingMessage) => boolean;
	verifyRequestAuth: RequestAuth["verifyRequestAuth"];
	findProxy: (pathname: string) => { port: number; host: string; prefix: string } | undefined;
	deviceLanAccess: { handleUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean };
	deviceDesktop: { handleUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean };
	onConnection: (ws: WebSocket, req: IncomingMessage, authSid?: string) => void;
}

export function attachWsUpgradeHandler(deps: WsUpgradeDeps): void {
	const {
		httpServer,
		wss,
		authToken,
		originAllowed,
		tokenOk,
		verifyRequestAuth,
		findProxy,
		deviceLanAccess,
		deviceDesktop,
		onConnection,
	} = deps;

	httpServer.on("upgrade", (req, socket, head) => {
		if (deviceLanAccess.handleUpgrade(req, socket, head)) return;
		if (deviceDesktop.handleUpgrade(req, socket, head)) return;
		let pathname = "/";
		try {
			pathname = new URL(req.url ?? "/", "http://localhost").pathname;
		} catch {}
		const proxyHit = findProxy(pathname);
		if (proxyHit) {
			if (!originAllowed(req)) {
				socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
				socket.destroy();
				return;
			}
			if (authToken() && !tokenOk(req)) {
				socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
				socket.destroy();
				return;
			}
			const target = createConnection(proxyHit.port, proxyHit.host);
			const tearDown = (): void => {
				try {
					socket.destroy();
				} catch {}
				try {
					target.destroy();
				} catch {}
			};
			target.on("error", tearDown);
			socket.on("error", tearDown);
			target.setTimeout(10000, tearDown);
			target.on("connect", () => {
				target.setTimeout(0);
				let fwdPath = String(req.url ?? "/").slice(proxyHit.prefix.length) || "/";
				if (!fwdPath.startsWith("/")) fwdPath = `/${fwdPath}`;
				const lines = [`${req.method} ${fwdPath} HTTP/${req.httpVersion}`];
				for (const [k, v] of Object.entries(req.headers)) {
					if (k.toLowerCase() === "host") {
						lines.push(`host: 127.0.0.1:${proxyHit.port}`);
						continue;
					}
					if (Array.isArray(v)) for (const x of v) lines.push(`${k}: ${x}`);
					else if (v !== undefined) lines.push(`${k}: ${v}`);
				}
				lines.push("", "");
				try {
					target.write(lines.join("\r\n"));
					if (head?.length) target.write(head);
					socket.pipe(target).pipe(socket);
				} catch {
					tearDown();
				}
			});
			return;
		}
		if (pathname !== "/ws") {
			socket.destroy();
			return;
		}
		if (!originAllowed(req)) {
			socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
			socket.destroy();
			return;
		}
		let authSid: string | undefined;
		if (authToken()) {
			const auth = verifyRequestAuth(req);
			if (!auth.ok) {
				socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
				socket.destroy();
				return;
			}
			if (auth.kind === "session") authSid = auth.sid;
		}
		wss.handleUpgrade(req, socket, head, (ws) => {
			onConnection(ws, req, authSid);
		});
	});
}
