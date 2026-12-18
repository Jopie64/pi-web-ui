import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginManager } from "../../server/plugins.js";
import { STALE_REFUSALS } from "../../server/plugin-facade.js";

// issue #1116：插件把 host 捕进 ws.onclose / 定时器 / promise 续体后，激活失效的调用落在没人接的
// async frame 里。门面必须「拒而不抛」：抛异常会被 event loop 升级成进程级 uncaughtException。
describe("失效激活的宿主门面契约（issue #1116）", () => {
	let root: string;
	let manager: PluginManager;
	let key: string;
	let host: any;
	let state: { live: boolean; deactivated: number };
	const pluginId = "stale";

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "pi-plugin-stale-facade-"));
		manager = new PluginManager(root, root);
		key = `plugin-stale:${root}`;
		state = { live: false, deactivated: 0 };
		(globalThis as any)[key] = state;
		const dir = join(root, "plugins", pluginId);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "manifest.json"),
			JSON.stringify({ id: pluginId, name: "Stale", version: "1.0.0", apiVersion: 2, permissions: ["tools", "http"] }),
		);
		writeFileSync(
			join(dir, "index.mjs"),
			`
export default function(host) {
	const state = globalThis[${JSON.stringify(key)}];
	state.host = host;
	state.live = host.isCurrent();
	return () => { state.deactivated++; };
}
`,
		);
		await manager.ensureLoaded();
		host = (globalThis as any)[key].host;
	});

	afterEach(() => {
		manager.dispose();
		delete (globalThis as any)[key];
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	});

	it("失效前 isCurrent() 为真，失效后为假（插件可据此停掉自己的轮询/监听）", async () => {
		expect(state.live).toBe(true);
		expect(host.isCurrent()).toBe(true);
		await manager.dispose();
		expect(host.isCurrent()).toBe(false);
	});

	it("失效后的广播/推送静默丢弃，不抛异常（原 issue 的崩溃路径）", async () => {
		const broadcast = vi.spyOn(manager, "broadcast");
		const sendTo = vi.spyOn(manager, "sendTo");
		const notify = vi.spyOn(manager, "notifyAll");
		await manager.dispose();
		expect(() => host.broadcast({ kind: "crashed" })).not.toThrow();
		expect(() => host.sendTo("client-1", { kind: "crashed" })).not.toThrow();
		expect(() => host.notify("error", "boom")).not.toThrow();
		expect(broadcast).not.toHaveBeenCalled();
		expect(sendTo).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
	});

	it("失效后的会话/执行类调用返回同形状拒绝值，而不是抛错", async () => {
		const chatProvider = vi.fn(async () => ({ conversationId: "c", clientId: "x" }));
		(manager as any).chatProvider = chatProvider;
		await manager.dispose();
		await expect(host.chat({ text: "hi" })).resolves.toMatchObject({ ok: false, conversationId: "" });
		await expect(host.chatWait({ text: "hi" })).resolves.toMatchObject({ ok: false });
		await expect(host.bash("echo hi")).resolves.toMatchObject({ ok: false, output: "" });
		await expect(host.requestPermission({ family: "net" })).resolves.toBe(false);
		expect(chatProvider).not.toHaveBeenCalled();
	});

	it("失效后登记照常返回解绑函数，但不会留在宿主注册表里", async () => {
		await manager.dispose();
		let off: unknown;
		expect(() => {
			off = host.registerCommand({ name: "latecmd", run: () => "late" });
		}).not.toThrow();
		expect(typeof off).toBe("function");
		expect(manager.listCommands().map((c) => c.name)).not.toContain("latecmd");
		expect(STALE_REFUSALS["ui.register"]?.()).toBeTypeOf("function");
	});

	it("失效后能力面（fs / storage / 只读查询）仍然可用，清理与收官逻辑不会被打断", async () => {
		await manager.dispose();
		expect(() => host.storage.get("missing", "fallback")).not.toThrow();
		expect(host.storage.get("missing", "fallback")).toBe("fallback");
		expect(() => host.getSettings()).not.toThrow();
		expect(() => host.resolveInWorkspace("a/b.txt")).not.toThrow();
		expect(() => host.log("cleanup done")).not.toThrow();
		await expect(host.storage.set("k", 1)).resolves.toBeUndefined();
	});

	it("失效后迟到的 background task 登记不会武装无主心跳", async () => {
		await manager.dispose();
		vi.useFakeTimers({ toFake: ["setInterval"] });
		try {
			const check = vi.fn(async () => true);
			expect(() => host.registerBackgroundTask({ id: "late", label: "late", intervalMs: 50, check })).not.toThrow();
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("每个登记在册的拒绝成员都给出不抛异常、且 promises 可 await 的拒绝值", async () => {
		await manager.dispose();
		for (const path of Object.keys(STALE_REFUSALS)) {
			const segments = path.split(".");
			const owner = segments.slice(0, -1).reduce((node: any, seg) => node?.[seg], host);
			const member = owner?.[segments.at(-1)!];
			expect(typeof member, `${path} 必须是门面上的函数`).toBe("function");
			let out: unknown;
			expect(() => {
				out = member({}, {});
			}, `${path} 不得抛异常`).not.toThrow();
			if (out && typeof (out as Promise<unknown>).then === "function") await expect(out).resolves.not.toBeUndefined();
		}
	});

	it("失效后被拒的调用留一条运行态诊断，便于现场定位是哪个插件在僵尸回调", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await manager.dispose();
			host.broadcast({ kind: "crashed" });
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("broadcast() ignored"));
			expect(manager["runtimeDiags"].get(pluginId)).toContain("ignored broadcast() after dispose");
		} finally {
			warn.mockRestore();
		}
	});

	it("激活有效时门面原样透传（判定不改变正常路径）", async () => {
		const broadcast = vi.spyOn(manager, "broadcast");
		host.broadcast({ kind: "hello" });
		expect(broadcast).toHaveBeenCalledWith(pluginId, { kind: "hello" });
		expect(host.isCurrent()).toBe(true);
	});

	it("同一门面成员多次读取返回相同的函数引用", () => {
		expect(host.broadcast).toBe(host.broadcast);
		expect(host.ui.remove).toBe(host.ui.remove);
	});
});
