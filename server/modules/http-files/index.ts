/**
 * 文件 HTTP 面：附件上传/读取、工作区文件与预览、office 内嵌媒体、
 * 后台任务日志/标准输入，以及「在文件管理器中显示」的配置路由。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。`service` 与 `remoteSshService`
 * 在组合根里声明于挂载之后，因此用 getter 注入以保持原有注册顺序。
 */
import { basename, isAbsolute } from "node:path";
import { readFile, stat } from "node:fs/promises";
import type { Express, Request } from "express";
import { findAttachment } from "../../attachment-store.js";
import type { BackgroundTaskService } from "../../background-task-service.js";
import { cleanJobId, outputSize, readFromOffset, readTailText } from "../../bg-tasks/index.js";
import type { ClientStateStore } from "../../client-state.js";
import { isAbsoluteWirePath, wireToAbs, workspacePath } from "../../files-service.js";
import { isOfficeFile, OFFICE_MAX_FILE_BYTES, unzipFiles } from "../../office-parse.js";
import { uploadLimitBytes } from "../../payload-limits.js";
import { registerAttachmentUploadRoute } from "../../attachment-upload-route.js";
import type { RemoteSshService } from "../../remote-ssh-service.js";
import { isRemoteWorkspaceUri, serveRemoteWorkspaceFile } from "../../remote-ssh-service.js";
import { detectFileManagerOpener, readFileManagerConfig, writeFileManagerConfig } from "../../shell-activate.js";
import { imageMimeOfName } from "../../text-sniff.js";

export interface HttpFilesDeps {
	app: Express;
	cwd: string;
	getServiceCwd: (clientId: string) => string | undefined;
	getRemoteSshService: () => RemoteSshService;
	backgroundTasks: BackgroundTaskService;
	sharedStateStore: ClientStateStore;
	splatParam: (req: Request) => string;
}

export function mountHttpFilesRoutes(deps: HttpFilesDeps): void {
	const { app, cwd, getServiceCwd, getRemoteSshService, backgroundTasks, sharedStateStore, splatParam } = deps;
	const workspaceRoot = (clientId: unknown): string =>
		(typeof clientId === "string" && clientId ? getServiceCwd(clientId) : undefined) ?? cwd;

	app.use(["/api/file", "/api/attachment/:hash", "/api/preview"], (req, res, next) => {
		res.setHeader("Content-Security-Policy", req.query.allowJs === "1" ? "sandbox allow-scripts" : "sandbox");
		res.setHeader("X-Content-Type-Options", "nosniff");
		next();
	});

	// 粘贴 / 选择附件的那一刻就落库：草稿里只留 hash 引用（见 server/attachment-upload-route.ts）。
	registerAttachmentUploadRoute(app, (clientId) =>
		uploadLimitBytes(sharedStateStore.getSettingsSnapshot(clientId), "chat"),
	);

	app.get("/api/attachment/:hash", async (req, res) => {
		try {
			const hash = String(req.params.hash ?? "").trim();
			const hit = await findAttachment(hash);
			if (!hit) {
				res.status(404).end("attachment not found");
				return;
			}
			res.setHeader("Content-Type", hit.mimeType);
			res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
			res.sendFile(hit.filePath, { dotfiles: "allow" }, (err) => {
				if (!err) return;
				if (!res.headersSent) res.status((err as { statusCode?: number }).statusCode ?? 500).end();
				else res.destroy(err);
			});
		} catch (err) {
			res.status(500).end((err as Error).message);
		}
	});

	app.get("/api/file", async (req, res) => {
		try {
			const raw = typeof req.query.path === "string" ? req.query.path : "";
			const root = workspaceRoot(req.query.clientId);
			if (isRemoteWorkspaceUri(root)) {
				await serveRemoteWorkspaceFile(
					req,
					res,
					root,
					raw,
					{ isDownload: req.query.download === "1", allowAllTypes: true },
					getRemoteSshService(),
				);
				return;
			}
			const absWire = isAbsoluteWirePath(raw);
			let abs: string;
			if (absWire) {
				abs = wireToAbs(raw);
			} else {
				const wp = workspacePath(root, raw);
				if (!wp) {
					res.status(400).end("path outside workspace");
					return;
				}
				abs = wp.abs;
			}
			const name = basename(abs);
			const isDownload = req.query.download === "1";
			const st = await stat(abs);
			if (!st.isFile()) {
				res.status(400).end("not a file");
				return;
			}
			if (isDownload) {
				res.download(abs, name, { dotfiles: "allow" });
			} else {
				res.sendFile(abs, { dotfiles: "allow" });
			}
		} catch {
			res.status(404).end("not found");
		}
	});

	/**
	 * 面板的 job 日志 / stdin 两条 HTTP 路由的**隔离判据**：必须显式给 `clientId`。
	 *
	 * 为什么（issue 级现场）：这两条不走 WS 消息，拿不到「这条连接是谁」，于是以前直接查进程单例
	 * 注册表 —— 任何已认证客户端都能读别人任务的日志，还能往别人正在跑的进程 stdin 里写数据
	 * （`writeInput` 对 `sleep` / 等口令的进程就是命令注入面）。而 `ClientJobs` 早就写着
	 * 「别人的任务读/停一律当不存在」。这里补上同一套判据：走视图，无主一律 404。
	 *
	 * 用 `transientView`（不 memoize）：路由的 `clientId` 来自请求参数，按它建常驻视图会被乱传的 id 撑大。
	 */
	app.get("/api/bg-tasks/:id/log", (req, res) => {
		const clientId = String(req.query.clientId ?? "").trim();
		if (!clientId) {
			res.status(400).json({ error: "Missing clientId" });
			return;
		}
		const id = cleanJobId(String(req.params.id ?? ""));
		const task = backgroundTasks.transientView(clientId).get(id);
		if (!task) {
			res.status(404).json({ error: "Background task not found" });
			return;
		}
		const offsetParam = req.query.offset;
		if (typeof offsetParam === "string" && offsetParam.trim() !== "") {
			const offset = Number(offsetParam);
			if (!Number.isFinite(offset) || offset < 0) {
				res.status(400).json({ error: "Invalid offset" });
				return;
			}
			// `pending > 0`：这一窗没读完，前端据此再拉一轮（终态也一样），别把尾巴丢掉。
			const { text, next, pending } = readFromOffset(task.outputPath, Math.floor(offset));
			res.json({ text, next, pending, status: task.status, exitCode: task.exitCode ?? null });
			return;
		}
		const tailLines = Math.max(1, Math.min(500, Number(req.query.tail) || 120));
		const text = readTailText(task.outputPath, tailLines);
		const next = outputSize(task.outputPath);
		res.json({ text, next, pending: 0, status: task.status, exitCode: task.exitCode ?? null });
	});

	app.post("/api/bg-tasks/:id/input", (req, res) => {
		const clientId = String(req.query.clientId ?? "").trim();
		if (!clientId) {
			res.status(400).json({ error: "Missing clientId" });
			return;
		}
		const id = cleanJobId(String(req.params.id ?? ""));
		const input = typeof req.body?.input === "string" ? req.body.input : "";
		if (!input) {
			res.status(400).json({ error: "Missing input" });
			return;
		}
		const view = backgroundTasks.transientView(clientId);
		if (!view.get(id)) {
			res.status(404).json({ error: "Background task not found" });
			return;
		}
		const result = view.writeInput(id, input);
		if (!result.ok) {
			res.status(400).json({ error: result.error ?? "Failed to write stdin" });
			return;
		}
		res.json({ ok: true });
	});

	app.get("/api/office-media", async (req, res) => {
		try {
			const rawPath = typeof req.query.path === "string" ? req.query.path : "";
			const media = typeof req.query.media === "string" ? req.query.media : "";
			if (!rawPath || !media) {
				res.status(400).end("missing path or media");
				return;
			}
			if (!/^image\d+\.(png|jpe?g|webp|gif|svg|bmp)$/i.test(media)) {
				res.status(400).end("invalid media name");
				return;
			}
			const root = workspaceRoot(req.query.clientId);
			const absWire = isAbsoluteWirePath(rawPath);
			let abs: string;
			if (absWire) {
				abs = wireToAbs(rawPath);
			} else {
				const wp = workspacePath(root, rawPath);
				if (!wp) {
					res.status(400).end("path outside workspace");
					return;
				}
				abs = wp.abs;
			}
			if (!isOfficeFile(abs)) {
				res.status(400).end("not an office file");
				return;
			}
			const st = await stat(abs);
			if (!st.isFile() || st.size > OFFICE_MAX_FILE_BYTES) {
				res.status(400).end("file not found or too large");
				return;
			}
			const data = await readFile(abs);
			const zipFiles = unzipFiles(data, [`ppt/media/${media}`]);
			const imgBuf = zipFiles.get(`ppt/media/${media}`);
			if (!imgBuf) {
				res.status(404).end("media not found");
				return;
			}
			const ext = media.split(".").pop()?.toLowerCase() ?? "";
			// 名单源在 `text-sniff.imageMimeOfName`（图片输入模型的那批）；svg 是 pptx 里能直接展示的特例。
			const svg = /\.svg$/i.test(media);
			res.setHeader(
				"Content-Type",
				(imageMimeOfName(media) ?? (svg ? "image/svg+xml" : null)) || "application/octet-stream",
			);
			res.setHeader("Cache-Control", "public, max-age=86400, immutable");
			if (ext === "svg") {
				res.setHeader("Content-Security-Policy", "sandbox");
				res.setHeader("X-Content-Type-Options", "nosniff");
			}
			res.send(imgBuf);
		} catch {
			res.status(404).end("not found");
		}
	});

	app.get("/api/preview/*splat", async (req, res) => {
		try {
			const captured = splatParam(req);
			const ABS_MARKER = "__abs__/";
			const root = workspaceRoot(req.query.clientId);
			if (isRemoteWorkspaceUri(root)) {
				if (captured === "__abs__") {
					res.status(400).end("bad absolute preview path");
					return;
				}
				const remoteTarget = captured.startsWith(ABS_MARKER) ? captured.slice(ABS_MARKER.length) : captured;
				if (captured.startsWith(ABS_MARKER) && !remoteTarget.startsWith("/")) {
					res.status(400).end("bad absolute preview path");
					return;
				}
				await serveRemoteWorkspaceFile(
					req,
					res,
					root,
					remoteTarget,
					{ isDownload: false, allowAllTypes: true },
					getRemoteSshService(),
				);
				return;
			}
			let abs: string;
			if (captured === "__abs__" || captured.startsWith(ABS_MARKER)) {
				const wire = captured.slice(ABS_MARKER.length);
				if (!isAbsoluteWirePath(wire)) {
					res.status(400).end("bad absolute preview path");
					return;
				}
				abs = wireToAbs(wire);
			} else {
				const wp = workspacePath(root, captured);
				if (!wp) {
					res.status(400).end("path outside workspace");
					return;
				}
				abs = wp.abs;
			}
			const st = await stat(abs);
			if (!st.isFile()) {
				res.status(400).end("not a file");
				return;
			}
			res.sendFile(abs, { dotfiles: "allow" });
		} catch {
			res.status(404).end("not found");
		}
	});

	// 「在文件管理器中显示」用哪个管理器：服务级系统集成配置（不是 per-client 设置），
	// 存 `<dataDir>/file-manager.json`；没有配置就回自动探测到的那个，供设置页回显。
	app.get("/api/file-manager", async (_req, res) => {
		res.json({
			configured: readFileManagerConfig(),
			detected: await detectFileManagerOpener(),
		});
	});
	app.put("/api/file-manager", (req, res) => {
		const body = (req.body ?? {}) as { command?: unknown; args?: unknown };
		const command = typeof body.command === "string" ? body.command.trim() : "";
		if (!command) {
			writeFileManagerConfig(null);
			res.json({ ok: true, configured: null });
			return;
		}
		const args = Array.isArray(body.args)
			? body.args.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
			: [];
		if (!isAbsolute(command)) {
			res.status(400).json({ error: "command must be an absolute path" });
			return;
		}
		const next = { command, args: args.length > 0 ? args : ["{path}"] };
		writeFileManagerConfig(next);
		res.json({ ok: true, configured: next });
	});
}
