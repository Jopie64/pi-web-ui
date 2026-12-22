import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import express from "express";
import { expect, test } from "@playwright/test";

// CSP 沙盒中间件的唯一单源：0.136.0 拆分后它住在 `server/modules/http-files/index.ts`
// （以前在 `server/index.ts` 里，按固定字符串切片；文件一搬，切片就成了空串，测试变假红）。
const source = readFileSync(new URL("../../server/modules/http-files/index.ts", import.meta.url), "utf8");
const MIDDLEWARE = /app\.use\(\[[^\]]*"\/api\/file"[^\]]*\],\s*\(req, res, next\) => \{([\s\S]*?)\n\t\}\);/;
const match = MIDDLEWARE.exec(source);
if (!match) throw new Error("找不到预览沙盒 CSP 中间件（server/modules/http-files/index.ts）");
const policy = `app.use(["/api/file", "/api/attachment/:hash", "/api/preview"], (req, res, next) => {${match[1]}\n});`;

let server: Server;
let base = "";

test.describe("预览文件沙盒安全策略（迁移自 preview-security）", () => {
	test.beforeAll(async () => {
		const app = express();
		new Function("app", policy)(app);
		app.use((req, res) => {
			res.type(req.path.endsWith(".svg") ? "svg" : "html");
			res
				.status(req.headers.range ? 206 : req.headers["if-none-match"] ? 304 : 200)
				.end(
					'<body><script>document.body.dataset.ran="yes";try{localStorage.getItem("host");document.body.dataset.storage="leaked"}catch(e){document.body.dataset.storage="blocked"}</script></body>',
				);
		});
		server = createServer(app);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	});

	test.afterAll(
		() =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	);

	test("默认禁用脚本并隔离所有预览 MIME 类型，allowJs=1 仍保持 opaque 隔离", async ({ page }) => {
		for (const path of [
			"/api/file?path=a.xml",
			"/api/attachment/hash",
			"/api/preview/client/a.svg",
			"/api/preview/client/a.xhtml",
			"/api/preview/client/a.xml",
			"/api/preview/client/a.unknown",
		]) {
			const res = await fetch(base + path);
			expect(res.headers.get("content-security-policy")).toBe("sandbox");
			expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		}

		await page.goto(`${base}/api/attachment/hash`);
		expect(await page.evaluate(() => document.body.dataset.ran)).toBeUndefined();

		await page.goto(`${base}/api/attachment/hash?allowJs=1`);
		expect(await page.evaluate(() => document.body.dataset.ran)).toBe("yes");
		expect(await page.evaluate(() => document.body.dataset.storage)).toBe("blocked");
	});
});
