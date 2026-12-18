import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import express from "express";
import { expect, test } from "@playwright/test";
import { proxyHttp } from "../../server/http-proxy.js";
import plugin from "../../plugins/live-preview/index.mjs";

const source = readFileSync(new URL("../../server/index.ts", import.meta.url), "utf8");
function extract(from: string, until: string) {
	const start = source.indexOf(from);
	return source.slice(start, source.indexOf(until, start));
}
const code = stripTypeScriptTypes(extract("function livePreviewCapability(", "\napp.use("));
const routes = new Map<string, { prefix: string; pluginId: string; host: string; port: number }>();
const pluginMgr = {
	findProxy(path: string) {
		return [...routes.values()]
			.filter((r) => path === r.prefix || path.startsWith(r.prefix + "/"))
			.sort((a, b) => b.prefix.length - a.prefix.length)[0];
	},
};
const { livePreviewCapability } = new Function(
	"pluginMgr",
	"createHash",
	"timingSafeEqual",
	code + "\nreturn {livePreviewCapability};",
)(pluginMgr, createHash, timingSafeEqual);

const files = new Map([
	[
		"nested/index.html",
		'<!doctype html><html><body><h1>first</h1><script>try{localStorage.getItem("host");document.body.dataset.storage="leaked"}catch(e){document.body.dataset.storage="blocked"}fetch("/api/private").then(r=>r.text()).then(()=>document.body.dataset.api="leaked").catch(()=>document.body.dataset.api="blocked")</script><script type="module" src="./app.mjs"></script></body></html>',
	],
	["nested/app.mjs", 'document.body.dataset.module="ok";'],
	["readme.md", "# Heading\nSome text\n## Second heading\nMore text"],
]);

let onChange = () => {};
let deactivate: (() => void) | undefined;
let server: Server;
let base = "";
let cap = "";
let privateReads = 0;

test.describe("Live Preview 隔离能力安全策略（迁移自 live-preview-security）", () => {
	test.beforeAll(async () => {
		const app = express();
		app.use((req, res, next) => {
			const preview = livePreviewCapability(req);
			if (preview) {
				proxyHttp(preview, req, res);
				return;
			}
			if (req.headers.cookie === "pi_web_token=test-host-secret") {
				next();
				return;
			}
			res.status(401).end("unauthorized");
		});
		app.get("/api/private", (_req, res) => {
			privateReads++;
			res.end("secret");
		});
		app.use((req, res) => {
			const hit = pluginMgr.findProxy(req.path);
			if (hit) proxyHttp(hit, req, res);
			else res.status(404).end("not found");
		});
		server = createServer(app);
		deactivate = await plugin.activate({
			cwd: "/isolated-test-workspace",
			getSettings: () => ({}),
			registerProxy(prefix: string, port: number) {
				routes.set(prefix, { prefix, port, pluginId: "live-preview", host: "127.0.0.1" });
				return () => routes.delete(prefix);
			},
			registerAgentTool() {
				return () => {};
			},
			fs: {
				stat: async (path: string) => {
					if (files.has(path)) return { type: "file", size: files.get(path)!.length };
					if (path === "nested") return { type: "dir" };
					throw Error("missing");
				},
				readText: async (path: string) => {
					if (!files.has(path)) throw Error("missing");
					return files.get(path);
				},
				read: async (path: string) => Buffer.from(files.get(path)!),
				list: async () => [],
				watch: (_path: string, cb: () => void) => {
					onChange = cb;
					return () => {};
				},
			},
		});
		cap = [...routes.keys()].find((p) => p.startsWith("/__live-preview/"))!;
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	});

	test.afterAll(async () => {
		deactivate?.();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	test("运行 ES 模块、阻断宿主存储与私有 API、且无宿主凭据下通过 SSE 自动刷新", async ({ context, page }) => {
		await context.addCookies([
			{ name: "pi_web_token", value: "test-host-secret", url: base, httpOnly: true, sameSite: "Strict" },
		]);
		await page.goto(`${base}/liveserver/nested/index.html`);
		await page.waitForFunction(() => document.body.dataset.module === "ok" && document.body.dataset.api === "blocked");
		expect(await page.evaluate(() => document.body.dataset.storage)).toBe("blocked");
		expect(privateReads).toBe(0);

		files.set("nested/index.html", files.get("nested/index.html")!.replace("first", "refreshed"));
		onChange();
		await page.waitForFunction(() => document.querySelector("h1")?.textContent === "refreshed");

		await page.goto(`${base}${cap}/readme.md`);
		await expect(page.locator("#pmt")).toHaveCount(1);
	});
});
