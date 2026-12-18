import type { Express } from "express";
import { describe, expect, it } from "vitest";
import { internalMcpUrl, mountInternalMcpRoute } from "./index.js";

interface FakeRes {
	statusCode: number;
	ended?: string;
	status(code: number): FakeRes;
	end(body?: string): void;
}

function res(): FakeRes {
	const r: FakeRes = {
		statusCode: 200,
		status(code) {
			r.statusCode = code;
			return r;
		},
		end(body) {
			r.ended = body;
		},
	};
	return r;
}

function setup() {
	const routes: Array<{ path: unknown; handlers: Array<(req: never, res: FakeRes) => void> }> = [];
	const app = {
		all: (path: unknown, ...handlers: Array<(req: never, res: FakeRes) => void>) => routes.push({ path, handlers }),
	} as unknown as Express;
	mountInternalMcpRoute(app);
	const route = routes[0];
	return { route, handler: route.handlers[route.handlers.length - 1] };
}

describe("internalMcpUrl", () => {
	it("监听端口优先，未就绪时回落配置端口，端口未知返回 null", () => {
		expect(internalMcpUrl({ address: () => ({ port: 1234 }) as never }, 999)).toBe(
			"http://127.0.0.1:1234/__pi/internal-mcp",
		);
		expect(internalMcpUrl({ address: () => null }, 999)).toBe("http://127.0.0.1:999/__pi/internal-mcp");
		expect(internalMcpUrl({ address: () => null }, 0)).toBeNull();
	});
});

describe("mountInternalMcpRoute", () => {
	it("只接受本机地址，方法白名单为 POST/DELETE", () => {
		const { route, handler } = setup();
		expect(route.path).toBe("/__pi/internal-mcp");

		const remote = res();
		handler({ socket: { remoteAddress: "8.8.8.8" }, method: "GET" } as never, remote);
		expect(remote.statusCode).toBe(403);

		const get = res();
		handler({ socket: { remoteAddress: "127.0.0.1" }, method: "GET" } as never, get);
		expect(get.statusCode).toBe(405);

		const del = res();
		handler({ socket: { remoteAddress: "127.0.0.1" }, method: "DELETE" } as never, del);
		expect(del.statusCode).toBe(204);
	});
});
