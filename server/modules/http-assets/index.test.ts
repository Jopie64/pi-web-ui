import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Express } from "express";
import { afterEach, describe, expect, it } from "vitest";
import { mountHttpAssetsRoutes } from "./index.js";

type Handler = (req: FakeReq, res: FakeRes) => void;

interface FakeReq {
	body?: unknown;
	params?: Record<string, string>;
	headers: Record<string, string | undefined>;
	socket: { remoteAddress: string };
}

interface FakeRes {
	statusCode: number;
	body: unknown;
	sent?: string;
	sentFile?: string;
	headers: Map<string, unknown>;
	setHeader(k: string, v: unknown): void;
	status(code: number): FakeRes;
	json(body: unknown): FakeRes;
	send(body: string): void;
	sendFile(path: string): void;
	end(body?: string): void;
}

function req(over: Partial<FakeReq> = {}): FakeReq {
	return { headers: {}, socket: { remoteAddress: "127.0.0.1" }, ...over };
}

function res(): FakeRes {
	const headers = new Map<string, unknown>();
	const r: FakeRes = {
		statusCode: 200,
		body: undefined,
		headers,
		setHeader: (k, v) => headers.set(k.toLowerCase(), v),
		status(code) {
			r.statusCode = code;
			return r;
		},
		json(body) {
			r.body = body;
			return r;
		},
		send(body) {
			r.sent = body;
		},
		sendFile(path) {
			r.sentFile = path;
		},
		end() {},
	};
	return r;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function setup(over: Record<string, unknown> = {}) {
	const routes = new Map<string, Handler[]>();
	const record =
		(method: string) =>
		(path: string, ...handlers: Handler[]) => {
			routes.set(`${method} ${path}`, handlers);
		};
	const app = { get: record("GET"), post: record("POST"), delete: record("DELETE") } as unknown as Express;
	const dataDir = tempDir("keel-assets-");
	const builtinThemesDir = join(dataDir, "themes");
	const userThemesDir = join(dataDir, "user-themes");
	mkdirSync(builtinThemesDir);
	mkdirSync(userThemesDir);
	mountHttpAssetsRoutes({
		app,
		dataDir,
		builtinThemesDir,
		userThemesDir,
		themeCatalogPath: join(dataDir, "theme-catalog.json"),
		bootThemeCatalogUrl: "",
		officialThemeCatalogUrl: "https://example.invalid/catalog.json",
		localeBaseUrl: "https://example.invalid/locales",
		appVersion: () => "0.0.0-test",
		...over,
	});
	const route = (key: string) => {
		const handlers = routes.get(key);
		if (!handlers) throw new Error(`route not mounted: ${key}`);
		return handlers[handlers.length - 1];
	};
	return { route, routes, dataDir, builtinThemesDir, userThemesDir };
}

describe("http-assets", () => {
	it("主题 / 语言包 / 目录 / 主题 CSS 路由全部注册", () => {
		const { routes } = setup();
		for (const key of [
			"GET /api/themes",
			"GET /api/themes/catalog",
			"POST /api/themes/catalog/sync",
			"POST /api/themes/install",
			"DELETE /api/themes/:id",
			"GET /api/locales",
			"GET /api/locales/:code",
			"POST /api/locales/:code/install",
			"DELETE /api/locales/:code",
			"POST /api/fs/mkdir",
			"GET /themes/bases/:name.css",
			"GET /themes/:id.css",
		]) {
			expect(routes.has(key), key).toBe(true);
		}
	});

	it("/api/themes 合并内置与用户主题，并读取展示名", () => {
		const { route, builtinThemesDir, userThemesDir } = setup();
		writeFileSync(join(builtinThemesDir, "alpha.css"), "/* theme-name: Alpha */\n:root{}");
		writeFileSync(join(userThemesDir, "beta.css"), "/* theme-name: Beta */\n:root{}");
		const r = res();
		route("GET /api/themes")(req(), r);
		expect(r.body).toEqual({
			themes: [
				expect.objectContaining({ id: "alpha", name: "Alpha", builtin: true }),
				expect.objectContaining({ id: "beta", name: "Beta", builtin: false }),
			],
		});
	});

	it("/themes/:id.css 用户主题优先、内联 @import、非法或未知 id 404", () => {
		const { route, builtinThemesDir, userThemesDir } = setup();
		writeFileSync(join(builtinThemesDir, "alpha.css"), ":root{--a:1}");
		writeFileSync(join(userThemesDir, "alpha.css"), '@import "./part.css";\n:root{--b:2}');
		writeFileSync(join(userThemesDir, "part.css"), ":root{--part:3}");

		const ok = res();
		route("GET /themes/:id.css")(req({ params: { id: "alpha" } }), ok);
		expect(ok.body).toBeUndefined();
		expect(ok.sent).toContain("--b:2");
		expect(ok.sent).toContain("--part:3");
		expect(ok.sent).toContain("@layer theme");
		expect(ok.headers.get("content-type")).toContain("text/css");

		const bad = res();
		route("GET /themes/:id.css")(req({ params: { id: "../etc/passwd" } }), bad);
		expect(bad.statusCode).toBe(404);

		const missing = res();
		route("GET /themes/:id.css")(req({ params: { id: "nope" } }), missing);
		expect(missing.statusCode).toBe(404);
	});

	it("/themes/bases/:name.css 只服务存在的 base 文件", () => {
		const { route, builtinThemesDir } = setup();
		mkdirSync(join(builtinThemesDir, "bases"));
		writeFileSync(join(builtinThemesDir, "bases", "light.css"), ":root{}");

		const ok = res();
		route("GET /themes/bases/:name.css")(req({ params: { name: "light" } }), ok);
		expect(ok.sentFile).toBe(join(builtinThemesDir, "bases", "light.css"));

		const missing = res();
		route("GET /themes/bases/:name.css")(req({ params: { name: "dark" } }), missing);
		expect(missing.statusCode).toBe(404);

		const invalid = res();
		route("GET /themes/bases/:name.css")(req({ params: { name: "../secret" } }), invalid);
		expect(invalid.statusCode).toBe(404);
	});

	it("/api/fs/mkdir 创建目录，重复或空路径给出对应错误", async () => {
		const { route, dataDir } = setup();
		const ok = res();
		await route("POST /api/fs/mkdir")(req({ body: { path: "nested/dir", cwd: dataDir } }), ok);
		expect(ok.body).toMatchObject({ ok: true, name: "dir" });
		expect(existsSync(join(dataDir, "nested", "dir"))).toBe(true);

		const dup = res();
		await route("POST /api/fs/mkdir")(req({ body: { path: "nested/dir", cwd: dataDir } }), dup);
		expect(dup.statusCode).toBe(409);

		const empty = res();
		await route("POST /api/fs/mkdir")(req({ body: { path: "  ", cwd: dataDir } }), empty);
		expect(empty.statusCode).toBe(400);
	});

	it("/api/locales 返回包列表与默认语言", () => {
		// defaultLocale 跟着宿主系统语言（KEEL_LOCALE / LANG）走：不钉死它，测试结果就取决于
		// 跑测的机器（macOS 上常为 null，CI 上是字符串）。这里显式给一份语言再断言形状。
		const prev = process.env.KEEL_LOCALE;
		process.env.KEEL_LOCALE = "zh-CN";
		cleanups.push(() => {
			if (prev === undefined) delete process.env.KEEL_LOCALE;
			else process.env.KEEL_LOCALE = prev;
		});
		const { route } = setup();
		const r = res();
		route("GET /api/locales")(req(), r);
		const body = r.body as { packs: unknown[]; defaultLocale: string | null };
		expect(Array.isArray(body.packs)).toBe(true);
		expect(body.defaultLocale).toBe("zh-cn");
	});
});
