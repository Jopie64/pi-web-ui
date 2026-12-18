import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Express } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountHttpFilesRoutes } from "./index.js";

type Handler = (req: FakeReq, res: FakeRes, next?: () => void) => void;

interface FakeReq {
	body?: unknown;
	params: Record<string, string>;
	query: Record<string, string>;
	headers: Record<string, string | undefined>;
	socket: { remoteAddress: string };
}

interface FakeRes {
	statusCode: number;
	body: unknown;
	headers: Map<string, unknown>;
	sentFile?: string;
	downloaded?: string;
	ended?: string;
	sent?: unknown;
	setHeader(k: string, v: unknown): void;
	status(code: number): FakeRes;
	json(body: unknown): FakeRes;
	end(body?: string): void;
	send(body: unknown): void;
	sendFile(path: string, opts?: unknown, cb?: (err: unknown) => void): void;
	download(path: string, name?: string, opts?: unknown): void;
	destroy(err: unknown): void;
}

function req(over: Partial<FakeReq> = {}): FakeReq {
	return { params: {}, query: {}, headers: {}, socket: { remoteAddress: "127.0.0.1" }, ...over };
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
		end(body) {
			r.ended = body;
		},
		send(body) {
			r.sent = body;
		},
		sendFile(path, _opts, cb) {
			r.sentFile = path;
			cb?.(undefined);
		},
		download(path) {
			r.downloaded = path;
		},
		destroy() {},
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
	const routes: { method: string; path: unknown; handlers: Handler[] }[] = [];
	const record =
		(method: string) =>
		(path: unknown, ...handlers: Handler[]) => {
			routes.push({ method, path, handlers });
		};
	const app = {
		get: record("GET"),
		post: record("POST"),
		put: record("PUT"),
		use: record("USE"),
	} as unknown as Express;
	const cwd = tempDir("keel-files-");
	const outputPath = join(cwd, "job.log");
	writeFileSync(outputPath, "line1\nline2\nline3\n");
	const view = {
		get: vi.fn((id: string) => (id === "bg-1" ? { outputPath, status: "running", exitCode: null } : undefined)),
		writeInput: vi.fn((id: string) => (id === "bg-1" ? { ok: true } : { ok: false, error: "closed" })),
	};
	const backgroundTasks = { transientView: vi.fn(() => view) };
	mountHttpFilesRoutes({
		app,
		cwd,
		getServiceCwd: () => undefined,
		getRemoteSshService: () => ({}) as never,
		backgroundTasks: backgroundTasks as never,
		sharedStateStore: { getSettingsSnapshot: () => ({}) } as never,
		splatParam: (r) => String(r.params.splat ?? ""),
		...over,
	});
	const find = (method: string, path: string | RegExp) => {
		const hit = routes.find((r) => r.method === method && r.path === path);
		if (!hit) throw new Error(`route not mounted: ${method} ${String(path)}`);
		return hit.handlers[hit.handlers.length - 1];
	};
	const middleware = (path: unknown) => {
		const wanted = Array.isArray(path) ? path : [path];
		const hit = routes.find(
			(r) => r.method === "USE" && Array.isArray(r.path) && wanted.every((p) => (r.path as string[]).includes(p)),
		);
		if (!hit) throw new Error(`middleware not mounted: ${String(path)}`);
		return hit.handlers[0];
	};
	return { find, middleware, cwd, outputPath, view };
}

describe("http-files", () => {
	it("CSP 中间件：默认 sandbox，allowJs=1 时允许脚本", () => {
		const { middleware } = setup();
		const paths = ["/api/file", "/api/attachment/:hash", "/api/preview"];
		const plain = res();
		middleware(paths)(req(), plain, () => {});
		expect(plain.headers.get("content-security-policy")).toBe("sandbox");
		expect(plain.headers.get("x-content-type-options")).toBe("nosniff");

		const js = res();
		middleware(paths)(req({ query: { allowJs: "1" } }), js, () => {});
		expect(js.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
	});

	it("/api/file：工作区内文件可读，越界路径 400，download=1 走下载", async () => {
		const { find, cwd } = setup();
		writeFileSync(join(cwd, "a.txt"), "hello");
		const ok = res();
		await find("GET", "/api/file")(req({ query: { path: "a.txt" } }), ok);
		expect(ok.sentFile).toBe(join(cwd, "a.txt"));

		const dl = res();
		await find("GET", "/api/file")(req({ query: { path: "a.txt", download: "1" } }), dl);
		expect(dl.downloaded).toBe(join(cwd, "a.txt"));

		const outside = res();
		await find("GET", "/api/file")(req({ query: { path: "../escape.txt" } }), outside);
		expect(outside.statusCode).toBe(400);
	});

	it("/api/preview：工作区内文件可读，非法绝对标记 400", async () => {
		const { find, cwd } = setup();
		writeFileSync(join(cwd, "p.html"), "<h1>x</h1>");
		const ok = res();
		await find("GET", "/api/preview/*splat")(req({ params: { splat: "p.html" } }), ok);
		expect(ok.sentFile).toBe(join(cwd, "p.html"));

		const bad = res();
		await find("GET", "/api/preview/*splat")(req({ params: { splat: "__abs__/relative" } }), bad);
		expect(bad.statusCode).toBe(400);
	});

	it("后台任务日志：缺 clientId 400，未知任务 404，offset 分页读真实输出", () => {
		const { find } = setup();
		const missing = res();
		find("GET", "/api/bg-tasks/:id/log")(req({ params: { id: "bg-1" } }), missing);
		expect(missing.statusCode).toBe(400);

		const unknown = res();
		find("GET", "/api/bg-tasks/:id/log")(req({ params: { id: "nope" }, query: { clientId: "c1" } }), unknown);
		expect(unknown.statusCode).toBe(404);

		const tail = res();
		find("GET", "/api/bg-tasks/:id/log")(req({ params: { id: "bg-1" }, query: { clientId: "c1", tail: "2" } }), tail);
		expect(tail.body).toMatchObject({ text: "line3", status: "running", exitCode: null });

		const offset = res();
		find("GET", "/api/bg-tasks/:id/log")(
			req({ params: { id: "bg-1" }, query: { clientId: "c1", offset: "6" } }),
			offset,
		);
		expect(offset.body).toMatchObject({ text: "line2\nline3\n", next: 18, pending: 0 });
	});

	it("后台任务 stdin：缺 clientId/input 400，未知任务 404，命中写入", () => {
		const { find, view } = setup();
		const missing = res();
		find("POST", "/api/bg-tasks/:id/input")(req({ params: { id: "bg-1" }, body: { input: "x" } }), missing);
		expect(missing.statusCode).toBe(400);

		const noInput = res();
		find("POST", "/api/bg-tasks/:id/input")(req({ params: { id: "bg-1" }, query: { clientId: "c1" } }), noInput);
		expect(noInput.statusCode).toBe(400);

		const unknown = res();
		find("POST", "/api/bg-tasks/:id/input")(
			req({ params: { id: "nope" }, query: { clientId: "c1" }, body: { input: "x" } }),
			unknown,
		);
		expect(unknown.statusCode).toBe(404);

		const ok = res();
		find("POST", "/api/bg-tasks/:id/input")(
			req({ params: { id: "bg-1" }, query: { clientId: "c1" }, body: { input: "yes\n" } }),
			ok,
		);
		expect(view.writeInput).toHaveBeenCalledWith("bg-1", "yes\n");
		expect(ok.body).toEqual({ ok: true });
	});

	it("/api/office-media：缺参/非法媒体名/非 office 文件都拒绝", async () => {
		const { find, cwd } = setup();
		const missing = res();
		await find("GET", "/api/office-media")(req(), missing);
		expect(missing.statusCode).toBe(400);

		const badMedia = res();
		await find("GET", "/api/office-media")(req({ query: { path: "x.pptx", media: "../evil.png" } }), badMedia);
		expect(badMedia.statusCode).toBe(400);

		writeFileSync(join(cwd, "x.txt"), "hi");
		const notOffice = res();
		await find("GET", "/api/office-media")(req({ query: { path: "x.txt", media: "image1.png" } }), notOffice);
		expect(notOffice.statusCode).toBe(400);
	});
});
