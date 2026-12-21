import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { attachWsUpgradeHandler } from "./upgrade.js";

function makeSocket() {
	const writes: string[] = [];
	const socket = {
		write: vi.fn((chunk: string) => writes.push(chunk)),
		destroy: vi.fn(),
		on: vi.fn(),
		pipe: vi.fn(() => socket),
	};
	return { socket, writes };
}

describe("ws-gateway/upgrade", () => {
	it("rejects disallowed origin and unauthorized requests on /ws, and destroys unknown paths", () => {
		const httpServer = new EventEmitter() as any;
		const wss = { handleUpgrade: vi.fn() } as any;
		let allowOrigin = false;
		let authOk = false;

		attachWsUpgradeHandler({
			httpServer,
			wss,
			authToken: () => "secret",
			originAllowed: () => allowOrigin,
			tokenOk: () => false,
			verifyRequestAuth: () => (authOk ? { ok: true, kind: "token" } : { ok: false }),
			findProxy: () => undefined,
			deviceLanAccess: { handleUpgrade: () => false },
			deviceDesktop: { handleUpgrade: () => false },
			onConnection: vi.fn(),
		});

		const unknown = makeSocket();
		httpServer.emit("upgrade", { url: "/other" }, unknown.socket, Buffer.alloc(0));
		expect(unknown.socket.destroy).toHaveBeenCalledTimes(1);
		expect(unknown.writes).toHaveLength(0);

		const badOrigin = makeSocket();
		httpServer.emit("upgrade", { url: "/ws" }, badOrigin.socket, Buffer.alloc(0));
		expect(badOrigin.writes[0]).toContain("403 Forbidden");
		expect(badOrigin.socket.destroy).toHaveBeenCalledTimes(1);

		allowOrigin = true;
		const unauth = makeSocket();
		httpServer.emit("upgrade", { url: "/ws" }, unauth.socket, Buffer.alloc(0));
		expect(unauth.writes[0]).toContain("401 Unauthorized");
		expect(unauth.socket.destroy).toHaveBeenCalledTimes(1);

		authOk = true;
		const ok = makeSocket();
		httpServer.emit("upgrade", { url: "/ws" }, ok.socket, Buffer.alloc(0));
		expect(wss.handleUpgrade).toHaveBeenCalledTimes(1);
	});
});
