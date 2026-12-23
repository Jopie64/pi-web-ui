import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { chunkMarkdownText } from "./markdown-chunks.mjs";
import { createQrConnector } from "./qr-connect.mjs";
import { ReplyTargetStore } from "./reply-targets.mjs";
import { createQqVoiceRenderer, speechReplyText } from "./voice.mjs";
import {
	QQ_INBOUND_MAX,
	formatInboundMediaLines,
	inboundFileName,
	mediaKindOfContentType,
	mediaKindOfPath,
	mimeOfPath,
	sendQqMediaMessage,
	uploadQqMedia,
} from "./media.mjs";

export const SECRET_CLIENT_SECRET = "qq.clientSecret";
/**
 * 会话单元（见 `conversationScope`）：单聊按人、群按群、频道按子频道，一个单元一条对话；
 * 身份靠会话文件（`sessionId`）持久化，重启续开同一条，`/new` 换 id 但标题不变。
 */
const QQ_AUTH_URL = "https://bots.qq.com/app/getAppAccessToken";
const QQ_API_BASE = "https://api.sgroup.qq.com";
/** /gateway 的 URL 对同一个 bot 是稳定的：缓存期内重连直接复用，不再每次打一次 /gateway。 */
const QQ_GATEWAY_URL_TTL_MS = 30 * 60 * 1000;
const QQ_RECONNECT_BASE_MS = 5000;
const QQ_RECONNECT_MAX_MS = 120 * 1000;
/** 限流（100017）时至少等 60s 再试，杜绝固定 5s 重连把 /gateway 打到限流。 */
const QQ_RATE_LIMIT_MIN_MS = 60 * 1000;
const QQ_RATE_LIMIT_MAX_MS = 5 * 60 * 1000;

/**
 * QQ 发送失败分类：决定「值得重试」还是「重试也没用」。
 * 顺序有讲究 —— 304023/40040003 这类要先于泛化的 400 规则命中。
 */
export function classifyQqDeliveryError(err) {
	const msg = String(err?.message || err || "").toLowerCase();
	if (/(expire|304023|304024|304026|40040003|50006|超时)/.test(msg)) return "expired";
	if (/(429|too many|rate limit|frequency|频繁)/.test(msg)) return "rate_limited";
	if (/(401|403|unauthor|invalid token|access_token|appid)/.test(msg)) return "auth";
	if (/(reject|invalid|filter|内容|违规|敏感|forbidden)/.test(msg)) return "rejected";
	if (/(econn|enotfound|etimedout|network|socket|fetch failed|aborted|timeout)/.test(msg)) return "network";
	return "unknown";
}

export function stripInternalMarkers(text) {
	return String(text ?? "")
		.replace(/\[\[[A-Za-z][A-Za-z0-9_-]*:[^\]]*\]\]/g, "")
		.replace(/\r\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

export function checkCwdValid(cwd) {
	const trimmed = String(cwd ?? "").trim();
	if (!trimmed) return { ok: false, error: "工作目录不能为空" };
	let abs;
	try {
		abs =
			process.platform === "win32" && /^[A-Za-z]:$/.test(trimmed) ? `${trimmed.toUpperCase()}${sep}` : resolve(trimmed);
	} catch {
		return { ok: false, error: `工作目录路径非法：${trimmed}` };
	}
	try {
		if (!existsSync(abs) || !statSync(abs).isDirectory()) {
			return { ok: false, error: `目标项目不存在或不是目录：${trimmed}` };
		}
	} catch {
		return { ok: false, error: `无法访问目标项目：${trimmed}` };
	}
	if (process.platform === "win32") {
		const sysRoot = (process.env.SystemRoot || process.env.windir || "C:\\Windows")
			.replace(/\//g, "\\")
			.replace(/\\+$/, "");
		const norm = abs.replace(/\//g, "\\").replace(/\\+$/, "");
		const low = norm.toLowerCase();
		const rootLow = sysRoot.toLowerCase();
		if (low === rootLow || low.startsWith(`${rootLow}\\`)) {
			return { ok: false, error: `拒绝在系统目录执行：${abs}` };
		}
	}
	return { ok: true, abs };
}

export function peerAccountId(userId, seq = 0, prefix = "qq") {
	const base = String(userId ?? "").trim();
	const raw = seq ? `${base}:${seq}` : base;
	if (!raw) return `${prefix}_default`;
	const hash = createHash("sha256").update(raw).digest("hex").slice(0, 16);
	return `${prefix}_${hash}`;
}

/**
 * 消息正文里是否带 `<@!botId>` 标签（频道 / 老格式用）。
 * 注意：QQ 群事件的 `content` 已被平台剥掉 @ 前缀，判群消息「有没有 @ 我」不能用它。
 * 还没拿到 botId（READY 之前）时无法精确判定：事件本身只出现在 @ 场景，按「提到了」处理。
 */
export function mentionsBot(content, botId = "") {
	const text = String(content ?? "");
	const id = String(botId ?? "").replace(/[^\w-]/g, "");
	if (!id) return true;
	return new RegExp(`<@!?${id}>`).test(text);
}

/**
 * 群消息事件里是否 @ 了本机器人（区分两种群事件的平台语义）。
 * - `GROUP_AT_MESSAGE_CREATE` 只在 @ 机器人时下发，事件本身就是证据；
 * - `GROUP_MESSAGE_CREATE` 是「接收群内全部消息」模式下的全量事件：`content` 同样已去掉
 *   @ 前缀，只能看 `mentions` 列表（`bot: true` 或 id 命中 botId），正文标签仅作兜底。
 */
export function eventMentionsBot(data, botId = "") {
	const id = String(botId ?? "").replace(/[^\w-]/g, "");
	const mentions = Array.isArray(data?.mentions) ? data.mentions : [];
	for (const m of mentions) {
		if (!m || typeof m !== "object") continue;
		if (m.bot === true) return true;
		if (id && [m.id, m.member_openid, m.user_openid, m.union_openid].some((v) => v && String(v) === id)) return true;
	}
	if (!id) return false;
	return new RegExp(`<@!?${id}>`).test(String(data?.content ?? ""));
}

export function extractQqText(content = "", botId = "") {
	let text = String(content || "").trim();
	if (!text) return "";
	if (botId) {
		const regex = new RegExp(`<@!?${botId}>`, "g");
		text = text.replace(regex, "").trim();
	}
	return text.replace(/<@!\d+>/g, "").trim();
}

export async function getQqAccessToken(appId, clientSecret, { timeoutMs = 15000 } = {}) {
	if (!appId || !clientSecret) throw new Error("QQ AppID and ClientSecret are required.");
	const res = await fetch(QQ_AUTH_URL, {
		method: "POST",
		headers: { "Content-Type": "application/json; charset=utf-8" },
		body: JSON.stringify({
			appId: String(appId).trim(),
			clientSecret: String(clientSecret).trim(),
		}),
		signal: AbortSignal.timeout(timeoutMs),
	});

	if (!res.ok) {
		throw new Error(`QQ Auth HTTP ${res.status}`);
	}

	const json = await res.json();
	if (!json.access_token) {
		throw new Error(json.msg || "Failed to obtain QQBot access token");
	}
	return {
		accessToken: json.access_token,
		expiresInSec: Number(json.expires_in) > 0 ? Number(json.expires_in) : 2 * 60 * 60,
	};
}

export async function qqApi(
	accessToken,
	method,
	path,
	payload = null,
	{ apiBase = QQ_API_BASE, timeoutMs = 15000 } = {},
) {
	const url = `${apiBase.replace(/\/+$/, "")}${path.startsWith("/") ? path : `/${path}`}`;
	const headers = {
		Authorization: `QQBot ${accessToken}`,
		"Content-Type": "application/json; charset=utf-8",
		"User-Agent": "pi-web-ui-qqbot/0.1.0",
	};

	const res = await fetch(url, {
		method,
		headers,
		body: payload !== null ? JSON.stringify(payload) : undefined,
		signal: AbortSignal.timeout(timeoutMs),
	});

	if (!res.ok) {
		const errJson = await res.json().catch(() => ({}));
		throw new Error(
			`${errJson.message || `QQ HTTP ${res.status}`}${errJson.code !== undefined ? ` (${errJson.code})` : ""}`,
		);
	}

	return await res.json().catch(() => ({}));
}

/**
 * 下载 QQ 附件（腾讯 CDN，url 有时效）。超过上限直接放弃，不把服务内存拖坏。
 * @param {string} url
 * @param {number} [declaredSize] 事件里带的 size 字节数（可选，先做一次快判）
 * @param {number} [maxBytes]
 */
export async function downloadInbound(url, declaredSize, maxBytes = QQ_INBOUND_MAX) {
	if (Number(declaredSize) > maxBytes) {
		throw new Error(
			`附件 ${Math.round(Number(declaredSize) / 1024 / 1024)}MB 超过上限 ${Math.round(maxBytes / 1024 / 1024)}MB`,
		);
	}
	const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	const buf = Buffer.from(await res.arrayBuffer());
	if (buf.length === 0) throw new Error("附件为空");
	if (buf.length > maxBytes) {
		throw new Error(`附件 ${Math.round(buf.length / 1024 / 1024)}MB 超过上限 ${Math.round(maxBytes / 1024 / 1024)}MB`);
	}
	return buf;
}

export function resolveMediaSpec(spec, workspace) {
	const raw = String(spec ?? "").trim();
	if (!raw) return null;
	const kind = mediaKindOfPath(raw);
	if (/^https?:\/\//i.test(raw)) return { url: raw, kind, fileName: basename(raw.split("?")[0]) || "media" };
	const base = String(workspace ?? "").trim() || process.cwd();
	const abs = resolve(base, raw);
	if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`本地文件不存在：${raw}`);
	const size = statSync(abs).size;
	if (size === 0) throw new Error(`文件为空：${raw}`);
	return { buffer: readFileSync(abs), fileName: basename(abs), size, kind: mediaKindOfContentType(mimeOfPath(abs)) };
}

export async function sendMediaToTarget({ cfg, target, media, content = "", canDeliver = () => true }) {
	if (!canDeliver()) return;
	if (!cfg?.appId || !cfg?.clientSecret) throw new Error("QQBot AppID 或 ClientSecret 未配置");
	const caption = String(content ?? "");
	const channelId = String(target?.channelId ?? "").trim();
	const isGuild = Boolean(channelId) && !target?.groupOpenid && !target?.userOpenid;
	if (isGuild && !media?.url) throw new Error("QQ 频道只支持公网 http(s) 媒体 URL（本地文件请走单聊/群聊）");
	if (!isGuild && !target?.groupOpenid && !target?.userOpenid) {
		throw new Error("缺少目标：channel_id / group_openid / user_openid 至少填一个");
	}

	const apiBase = cfg.useSandbox ? "https://sandbox.api.sgroup.qq.com" : QQ_API_BASE;
	const token = await getQqAccessToken(cfg.appId, cfg.clientSecret).then((r) => r.accessToken);

	if (!canDeliver()) return;
	if (isGuild) {
		const payload = { content: caption || " ", image: media.url };
		return qqApi(token, "POST", `/channels/${channelId}/messages`, payload, { apiBase });
	}

	const scope = target?.groupOpenid
		? { type: "group", openid: String(target.groupOpenid).trim() }
		: target?.userOpenid
			? { type: "user", openid: String(target.userOpenid).trim() }
			: null;
	if (!scope) throw new Error("缺少目标：channel_id / group_openid / user_openid 至少填一个");
	const api = (method, path, body) => qqApi(token, method, path, body ?? null, { apiBase });
	const fileInfo = await uploadQqMedia({
		api,
		scope,
		source: media?.url ? { url: media.url } : { buffer: media?.buffer },
		fileName: media?.fileName ?? "media",
		kind: media?.kind ?? "file",
	});
	if (!canDeliver()) return;
	return sendQqMediaMessage({
		api,
		scope,
		fileInfo,
		msgId: target?.msgId ?? "",
		msgSeq: target?.msgSeq,
		content: caption,
	});
}

export class QqBotBridge {
	/**
	 * @param {object} options
	 * @param {any} options.host
	 * @param {() => any} options.getConfig
	 * @param {(level: string, msg: string) => void} [options.log]
	 */
	constructor({ host, getConfig, log } = {}) {
		this.host = host;
		this.getConfig = getConfig;
		this.log = log || ((level, msg) => console.log(`[qq-bot:${level}] ${msg}`));

		this.running = false;
		this.stopGeneration = 0;
		this.voiceController = new AbortController();
		this.renderVoice = createQqVoiceRenderer(host);
		this.ws = null;
		this.heartbeatTimer = null;
		this.lastSequence = null;
		this.accessToken = "";
		this.tokenExpiresAt = 0;
		this.tokenAppId = "";
		this.tokenRefreshInFlight = null;
		this.botUser = null;

		/** 重连退避状态：定时器必须可取消，否则 stop→start 后旧定时器仍会再拉起一条 socket。 */
		this.reconnectTimer = null;
		this.reconnectAttempt = 0;
		this.gatewayUrl = "";
		this.gatewayUrlAt = 0;
		/** 进程内实例身份 + 跨进程单实例锁，避免多宿主同 AppID 互相踢下线。 */
		this.instanceId = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
		this.instanceLockPath = "";

		this.seenMessageIds = new Set();
		this.lastDispatch = null;
		/** 仅用于本地并发闸 / /abort / /status；跨端关联与结果投递已归宿主 ConversationDeliveryRouter。 */
		this.pendingRuns = new Map();
		/** 按会话单元（群/私聊/频道）记录入站 msg_id 目标与本轮是否已通过 qq_reply 主动回复。 */
		this.replyTargets = new ReplyTargetStore();
		/** 同一会话单元首次起轮的初始化 Promise（防止群聊并发消息同时新建两条会话）。 */
		this.activeScopeInits = new Map();
		/** `/abort` 已自行回执的 runId：随后到达的结果信封不再重复回一条。 */
		this.suppressedResults = new Set();
		/**
		 * 同一条入站消息（`msg_id`）的被动回复序号。
		 * QQ 用 `msg_id + msg_seq` 做幂等去重，同一 msg_id 下所有出站消息（心跳/进度/多分块/终稿）
		 * 必须共用一条严格递增的序号；投递信封每次会 clone 一份 target（`__nextSeq` 不共享），
		 * 序号只能记在这里，否则进度和最终答复都拿 seq=1，终稿被 QQ 静默丢弃。
		 */
		this.replySeqByMsgId = new Map();
		/** 群成员昵称 / 群名缓存（会话标题与「谁在说话」用）。 */
		this.speakerLabels = new Map();
		this.groupTitles = new Map();
		/**
		 * 身份 → 可读昵称。平台给的昵称只在某个场景（群成员 / 频道成员 / 事件字段）出现，
		 * 但同一个人的 union_openid 在各场景一致：记下来就能在单聊里复用，避免界面只剩一串 openid/hash。
		 */
		this.peerNames = new Map();
		/** 会话身份 → 最近一次可读标签（最近聊天列表用）。 */
		this.peerLabels = new Map();

		this.userWorkspaces = new Map();
		this.userModels = new Map();
		this.userThinkingLevels = new Map();
		this.userPlanMode = new Map();
		this.userActiveConvs = new Map();
		this.peerSessionSeq = new Map();
		this.userActiveSeq = new Map();
		/** 聊天对象 → 稳定会话文件（`sessionId`）+ 当时绑定的账号/沙箱：重启后靠它接回同一段对话。 */
		this.peerSessions = new Map();
		this.peerSaveTimer = null;
		this.peerSavePromise = Promise.resolve();

		this.conversationBindings = new Map();
		this.recentChats = [];

		this.currentIntents = (1 << 30) | (1 << 25);
		this.status = {
			enabled: false,
			connected: false,
			state: "idle",
			botUsername: "",
			messagesReceived: 0,
			messagesReplied: 0,
			lastMessageAt: null,
			lastReplyAt: null,
			lastError: null,
			lastVoiceError: null,
			/** 被白名单拦下的最近几个发送者（工作台可一键放行，空名单 = 拒所有人）。 */
			blockedSenders: [],
		};
	}

	getStatus() {
		return { ...this.status, blockedSenders: [...(this.status.blockedSenders || [])] };
	}

	/** 记下被拦的发送者：默认拒收时用户能看见「谁想跟我说话」，并能一键放行。 */
	noteBlockedSender(authorId, label = "") {
		const id = String(authorId || "").trim();
		if (!id) return;
		const rest = (this.status.blockedSenders || []).filter((item) => item.id !== id);
		this.status.blockedSenders = [{ id, label: String(label || "").trim(), at: Date.now() }, ...rest].slice(0, 5);
		this.host?.broadcast?.({ type: "bot_status", status: this.getStatus() });
	}

	clearBlockedSender(authorId) {
		const id = String(authorId || "").trim();
		const list = this.status.blockedSenders || [];
		const next = list.filter((item) => item.id !== id);
		if (next.length === list.length) return;
		this.status.blockedSenders = next;
	}

	/**
	 * 聊天对象账本落盘（`peers`）：`conversationId` 只是本进程运行时的句柄，重启就变；
	 * 真正稳定的是会话文件 `sessionId`。这里两份都存，重启后拿 `sessionId` 续开同一段对话。
	 */
	async loadPeers() {
		let saved = null;
		try {
			saved = await this.host.storage?.get?.("peers");
		} catch (err) {
			this.log("warn", `QQ peer state load failed: ${err.message}`);
			return;
		}
		if (!saved || typeof saved !== "object") return;
		const peers = saved.peers && typeof saved.peers === "object" ? saved.peers : {};
		for (const [authorId, entry] of Object.entries(peers)) {
			if (!authorId || !entry || typeof entry !== "object") continue;
			const seq = Number.isSafeInteger(entry.seq) && entry.seq >= 0 ? entry.seq : 0;
			this.userActiveSeq.set(authorId, seq);
			if (typeof entry.conversationId === "string" && entry.conversationId)
				this.userActiveConvs.set(authorId, entry.conversationId);
			if (typeof entry.sessionId === "string" && entry.sessionId) {
				this.peerSessions.set(authorId, {
					sessionId: entry.sessionId,
					seq,
					appId: typeof entry.appId === "string" ? entry.appId : "",
					sandbox: entry.sandbox === true,
				});
			}
			if (typeof entry.workspace === "string" && entry.workspace) this.userWorkspaces.set(authorId, entry.workspace);
			if (typeof entry.model === "string" && entry.model) this.userModels.set(authorId, entry.model);
			if (typeof entry.thinkingLevel === "string" && entry.thinkingLevel)
				this.userThinkingLevels.set(authorId, entry.thinkingLevel);
			if (typeof entry.planMode === "boolean") this.userPlanMode.set(authorId, entry.planMode);
		}
		const chats = Array.isArray(saved.recentChats) ? saved.recentChats : [];
		this.recentChats = chats
			.filter((item) => item && typeof item === "object" && typeof item.recordKey === "string")
			.slice(0, 20)
			.map((item) => ({
				...item,
				// 旧账本只有裸 openid/hash：升级后至少给一个可读标签，下一次消息会刷新成昵称。
				authorLabel: item.authorLabel || `QQ ${this.peerTail(item.authorId)}`,
			}));
		const names = saved.names && typeof saved.names === "object" ? saved.names : {};
		for (const [key, name] of Object.entries(names)) {
			if (key && typeof name === "string" && name) this.peerNames.set(key, name);
		}
	}

	/** 这条聊天对象上次用的会话文件（只认同一账号 / 同一沙箱，换了机器人不能续旧会话）。 */
	peerSessionFor(authorId, seq, cfg, workspace = "") {
		const entry = this.peerSessions.get(authorId);
		if (!entry || entry.seq !== seq) return "";
		if (entry.appId !== String(cfg?.appId || "")) return "";
		if (entry.sandbox !== (cfg?.useSandbox === true)) return "";
		const targetWs = String(workspace || "").trim();
		if (targetWs && entry.workspace !== targetWs) return "";
		return entry.sessionId;
	}

	rememberPeerSession(authorId, seq, cfg, sessionId, workspace = "") {
		if (!sessionId) return;
		const targetWs = String(workspace || "").trim();
		this.peerSessions.set(authorId, {
			sessionId: String(sessionId),
			seq,
			appId: String(cfg?.appId || ""),
			sandbox: cfg?.useSandbox === true,
			...(targetWs ? { workspace: targetWs } : {}),
		});
		// 会话身份变更立即落盘，避免刚建完会话就重启服务时丢掉 500ms 防抖窗口里的 sessionId。
		void this.flushSavePeers();
	}

	forgetPeerSession(authorId) {
		this.peerSessions.delete(authorId);
		this.userActiveConvs.delete(authorId);
		this.userActiveSeq.delete(authorId);
		void this.flushSavePeers();
	}

	/** 合并写：一条消息里四处变更也只落一次盘。 */
	scheduleSavePeers() {
		if (this.peerSaveTimer) return;
		this.peerSaveTimer = setTimeout(() => {
			this.peerSaveTimer = null;
			void this.savePeers();
		}, 500);
		this.peerSaveTimer.unref?.();
	}

	flushSavePeers() {
		if (this.peerSaveTimer) {
			clearTimeout(this.peerSaveTimer);
			this.peerSaveTimer = null;
		}
		return this.savePeers();
	}

	savePeers() {
		this.peerSavePromise = this.peerSavePromise
			.catch(() => {})
			.then(async () => {
				try {
					const cfg = this.getConfig() || {};
					const authorIds = new Set([
						...this.peerSessions.keys(),
						...this.userActiveConvs.keys(),
						...this.userWorkspaces.keys(),
						...this.userModels.keys(),
						...this.userThinkingLevels.keys(),
						...this.userPlanMode.keys(),
					]);
					const peers = {};
					for (const authorId of authorIds) {
						const entry = this.peerSessions.get(authorId);
						peers[authorId] = {
							seq: this.userActiveSeq.get(authorId) ?? entry?.seq ?? this.peerSessionSeq.get(authorId) ?? 0,
							conversationId: this.userActiveConvs.get(authorId) || "",
							sessionId: entry?.sessionId || "",
							appId: entry?.appId ?? String(cfg.appId || ""),
							sandbox: entry ? entry.sandbox : cfg.useSandbox === true,
							...(this.userWorkspaces.has(authorId) ? { workspace: this.userWorkspaces.get(authorId) } : {}),
							...(this.userModels.has(authorId) ? { model: this.userModels.get(authorId) } : {}),
							...(this.userThinkingLevels.has(authorId)
								? { thinkingLevel: this.userThinkingLevels.get(authorId) }
								: {}),
							...(this.userPlanMode.has(authorId) ? { planMode: this.userPlanMode.get(authorId) === true } : {}),
						};
					}
					const trimmed = Object.fromEntries(Object.entries(peers).slice(-200));
					await this.host.storage?.set?.("peers", {
						version: 1,
						peers: trimmed,
						recentChats: this.recentChats.slice(0, 20),
						names: Object.fromEntries([...this.peerNames].slice(-300)),
					});
				} catch (err) {
					this.log("warn", `QQ peer state save failed: ${err.message}`);
				}
			});
		return this.peerSavePromise;
	}

	getRecentChats() {
		return [...this.recentChats];
	}

	recordRecentChat(conversationId, authorId, { userText, assistantText, sessionId, clientId } = {}) {
		if (!conversationId) return;
		const recordKey = `peer:${authorId}:${this.peerSessionSeq.get(authorId) || 0}`;
		const pending =
			this.pendingRuns.get(conversationId) ??
			[...this.pendingRuns.values()].find((run) => run.canonicalId === conversationId);
		const seq = this.peerSessionSeq.get(authorId) || 0;
		const pseudoOwner = `plugin:qq:${peerAccountId(authorId, seq)}`;
		conversationId = pending?.canonicalId || this.userActiveConvs.get(authorId) || conversationId;
		let item = this.recentChats.find((c) => c.recordKey === recordKey);
		const authorLabel = this.peerLabels.get(authorId) || item?.authorLabel || "";
		if (!item) {
			item = {
				conversationId,
				recordKey,
				authorId: String(authorId || "qq_user"),
				authorLabel,
				ownerId: pseudoOwner,
				lastUserText: "",
				lastAssistantText: "",
				updatedAt: Date.now(),
			};
			this.recentChats.unshift(item);
		} else {
			this.recentChats = this.recentChats.filter((c) => c.recordKey !== recordKey);
			this.recentChats.unshift(item);
		}
		if (authorLabel) item.authorLabel = authorLabel;
		item.conversationId = conversationId;
		item.sessionId = sessionId || pending?.sessionId || item.sessionId;
		item.clientId = clientId || pending?.clientId || item.clientId || pseudoOwner;
		item.openId = JSON.stringify([item.clientId, conversationId]);
		if (pseudoOwner) item.ownerId = pseudoOwner;
		if (userText !== undefined) item.lastUserText = String(userText).slice(0, 300);
		if (assistantText !== undefined) item.lastAssistantText = String(assistantText).slice(0, 300);
		item.updatedAt = Date.now();
		if (this.recentChats.length > 20) {
			this.recentChats = this.recentChats.slice(0, 20);
		}
		this.host?.broadcast?.({ type: "recent_chats", recentChats: this.getRecentChats() });
		this.scheduleSavePeers();
	}

	resolveWorkspace(authorId, cfg) {
		return String(this.userWorkspaces.get(authorId) || cfg?.workspace || this.host?.cwd || "").trim();
	}

	resolveModel(authorId, cfg) {
		return String(this.userModels.get(authorId) || cfg?.model || "").trim();
	}

	resolveThinkingLevel(authorId, cfg) {
		return String(this.userThinkingLevels.get(authorId) || cfg?.thinkingLevel || "").trim();
	}

	resolvePlanMode(authorId, _cfg) {
		if (this.userPlanMode.has(authorId)) {
			return Boolean(this.userPlanMode.get(authorId));
		}
		return false;
	}

	clearReconnect() {
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
	}

	gatewayUrlFresh() {
		return Boolean(this.gatewayUrl) && Date.now() - this.gatewayUrlAt < QQ_GATEWAY_URL_TTL_MS;
	}

	/**
	 * 退避重连：失败越多、等越久；命中限流（100017）时至少 60s 起跳。
	 * 每次只保留一个定时器，stop() 能真正取消，不再出现「旧 socket 的 onclose 再拉一条连接」。
	 */
	scheduleReconnect(reason = "") {
		if (!this.running || this.reconnectTimer) return;
		const text = `${reason} ${this.status.lastError || ""}`;
		const rateLimited = /100017|429|频率|rate limit|too many|频繁/i.test(text);
		const attempt = this.reconnectAttempt++;
		const base = rateLimited ? QQ_RATE_LIMIT_MIN_MS : QQ_RECONNECT_BASE_MS;
		const cap = rateLimited ? QQ_RATE_LIMIT_MAX_MS : QQ_RECONNECT_MAX_MS;
		const delay = Math.min(base * 2 ** Math.min(attempt, 6), cap) + Math.floor(Math.random() * 2000);
		this.status.state = "connecting";
		if (reason) this.status.lastError = reason;
		this.host?.broadcast?.({ type: "bot_status", status: this.getStatus() });
		this.log(
			"info",
			`QQ Gateway reconnect in ${Math.round(delay / 1000)}s (attempt ${attempt + 1}${rateLimited ? ", rate limited" : ""})`,
		);
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			if (!this.running) return;
			this.connectGateway().catch((err) => {
				this.status.state = "error";
				this.status.lastError = err.message;
				this.log("warn", `QQ Gateway reconnect failed: ${err.message}`);
				this.host?.broadcast?.({ type: "bot_status", status: this.getStatus() });
				this.scheduleReconnect(err.message);
			});
		}, delay);
		this.reconnectTimer.unref?.();
	}

	/** 单实例锁的锁文件路径（按 AppID 分桶，同一 dataDir 的所有宿主共享）。 */
	instanceLockFile() {
		const dataDir = String(this.host?.dataDir ?? "").trim();
		const appId = String(this.getConfig()?.appId ?? "").trim();
		if (!dataDir || !appId) return "";
		return join(dataDir, "qq", `bot-${createHash("sha1").update(appId).digest("hex").slice(0, 12)}.lock`);
	}

	/**
	 * 同一 AppID 只允许一条 Gateway 长连：两个宿主同时登录会互相踢下线，
	 * 被踢的一方重连又踢回去 —— 这就是 /gateway 被打到限流（100017）的根源。
	 */
	acquireInstanceLock() {
		const file = this.instanceLockFile();
		if (!file) return { ok: true };
		const readOwner = () => {
			try {
				return JSON.parse(readFileSync(file, "utf8"));
			} catch {
				return null;
			}
		};
		const alive = (pid) => {
			if (!Number.isSafeInteger(pid) || pid <= 0) return false;
			if (pid === process.pid) return true;
			try {
				process.kill(pid, 0);
				return true;
			} catch (err) {
				return err?.code === "EPERM";
			}
		};
		const refuse = (owner) => ({
			ok: false,
			message: `QQ 机器人已在${owner.port ? `端口 ${owner.port} 的` : "另一个"}宿主进程（pid ${owner.pid}）连接同一 AppID；本实例不再重复长连以免 /gateway 频率限制，那个实例停掉后会自动接管。`,
		});

		const owner = readOwner();
		if (owner?.instanceId === this.instanceId) {
			this.instanceLockPath = file;
			return { ok: true };
		}
		if (owner && alive(Number(owner.pid))) return refuse(owner);

		const payload = JSON.stringify({
			pid: process.pid,
			instanceId: this.instanceId,
			appId: this.getConfig()?.appId,
			port: process.env.KEEL_PORT || "",
			at: Date.now(),
		});
		try {
			mkdirSync(dirname(file), { recursive: true });
		} catch {}
		try {
			writeFileSync(file, payload, { flag: "wx" });
		} catch (err) {
			if (err?.code !== "EEXIST") {
				this.log("warn", `QQ instance lock write failed: ${err.message}`);
				return { ok: true };
			}
			// 抢锁竞争：再确认一次，仍被别人持有就让步，陈旧锁删掉后重新申领。
			// 不能直接覆盖写：两个宿主在持锁者死后同时进来，各自读到同一份陈旧内容、
			// 又各自裸写覆盖，会双双认为自己持锁并互踢重连（正是本锁要消灭的 100017 风暴）。
			// EEXIST 后必须重读并验活：谁先写成功谁就是活 owner，其余一律重新裁决。
			const again = readOwner();
			if (again?.instanceId === this.instanceId) {
				this.instanceLockPath = file;
				return { ok: true };
			}
			if (again && alive(Number(again.pid))) return refuse(again);
			let claimed = false;
			for (let attempt = 0; attempt < 3 && !claimed; attempt++) {
				// 删之前必须重读：从上面的 again 到这里的 rm 之间，另的宿主可能已经申领成功；
				// 直接 rm 会把对方刚写的活锁删掉，双方各自认为持锁（互踢风暴的老病根）。
				const current = readOwner();
				if (current?.instanceId === this.instanceId) {
					claimed = true;
					break;
				}
				if (current && alive(Number(current.pid))) return refuse(current);
				rmSync(file, { force: true });
				try {
					writeFileSync(file, payload, { flag: "wx" });
					claimed = true;
				} catch (claimErr) {
					if (claimErr?.code !== "EEXIST") {
						this.log("warn", `QQ instance lock write failed: ${claimErr.message}`);
						return { ok: true };
					}
					const winner = readOwner();
					if (winner?.instanceId === this.instanceId) {
						claimed = true;
					} else if (winner && alive(Number(winner.pid))) {
						return refuse(winner);
					}
					// winner 是陈旧锁（读不到或已死）：删掉进入下一轮重新申领
				}
			}
			if (!claimed) {
				this.log("warn", "QQ instance lock contention did not settle; skipping gateway connect guard");
				return { ok: true };
			}
		}
		this.instanceLockPath = file;
		return { ok: true };
	}

	releaseInstanceLock() {
		const file = this.instanceLockPath;
		if (!file) return;
		this.instanceLockPath = "";
		try {
			const owner = JSON.parse(readFileSync(file, "utf8"));
			if (owner?.instanceId !== this.instanceId) return;
		} catch {
			return;
		}
		try {
			rmSync(file, { force: true });
		} catch {}
	}

	async start(options = {}) {
		const force = Boolean(options?.force);
		if (this.running && !force) return;
		this.clearReconnect();
		if (force) this.reconnectAttempt = 0;
		this.running = true;
		this.status.enabled = true;
		this.status.state = "connecting";
		this.currentIntents = (1 << 30) | (1 << 25);

		const cfg = this.getConfig();
		if (!cfg.appId || !cfg.clientSecret) {
			this.status.state = "idle";
			this.status.lastError = "Missing QQ AppID or ClientSecret";
			return;
		}

		const lock = this.acquireInstanceLock();
		if (!lock.ok) {
			this.status.state = "error";
			this.status.connected = false;
			this.status.lastError = lock.message;
			this.log("warn", lock.message);
			// 保持 running：等对方释放后由退避重连自动接管，不靠用户手动点。
			this.scheduleReconnect(lock.message);
			return;
		}

		try {
			// 限流友好：token 仍在有效期内就复用（save_config / 手动启停 不再每次新振一个 token）。
			if (!this.accessToken || this.tokenAppId !== cfg.appId || Date.now() >= this.tokenExpiresAt - 5 * 60 * 1000) {
				const auth = await getQqAccessToken(cfg.appId, cfg.clientSecret);
				this.accessToken = auth.accessToken;
				this.tokenExpiresAt = Date.now() + auth.expiresInSec * 1000;
				this.tokenAppId = cfg.appId;
				this.gatewayUrl = "";
			}
			this.status.lastError = null;
			this.log("info", "QQBot access token obtained successfully");
		} catch (err) {
			this.status.state = "error";
			this.status.lastError = err.message;
			this.log("warn", `QQBot auth failed: ${err.message}`);
			this.scheduleReconnect(err.message);
			return;
		}

		try {
			await this.connectGateway();
		} catch (err) {
			this.status.state = "error";
			this.status.lastError = err.message;
			this.log("warn", `QQ Gateway start failed: ${err.message}`);
			// 失败不再静默：进退避队列自愈，用户也能用「启停服务」强制重试。
			this.scheduleReconnect(err.message);
		}
	}

	async stop() {
		this.voiceController.abort();
		this.voiceController = new AbortController();
		this.stopGeneration++;
		this.clearReconnect();
		this.reconnectAttempt = 0;
		this.running = false;
		this.status.enabled = false;
		this.status.connected = false;
		this.status.state = "idle";

		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}

		if (this.ws) {
			// 先摘引用再关：旧 socket 的 onclose 因 this.ws !== ws 而不再排重连（stop→start 不再多出一条连接）。
			const stale = this.ws;
			this.ws = null;
			try {
				stale.close();
			} catch {}
		}

		this.pendingRuns.clear();
		this.conversationBindings.clear();

		this.releaseInstanceLock();
		if (this.peerSaveTimer) {
			await this.flushSavePeers();
		} else {
			await this.peerSavePromise.catch(() => {});
		}
		this.host?.broadcast?.({ type: "bot_status", status: this.getStatus() });
	}

	async ensureAccessToken() {
		const cfg = this.getConfig();
		const REFRESH_MARGIN_MS = 5 * 60 * 1000;
		if (this.accessToken && Date.now() < this.tokenExpiresAt - REFRESH_MARGIN_MS) {
			return this.accessToken;
		}
		if (!this.tokenRefreshInFlight) {
			this.tokenRefreshInFlight = (async () => {
				try {
					const auth = await getQqAccessToken(cfg.appId, cfg.clientSecret);
					this.accessToken = auth.accessToken;
					this.tokenExpiresAt = Date.now() + auth.expiresInSec * 1000;
					this.tokenAppId = cfg.appId;
				} catch (err) {
					this.log("warn", `QQBot token refresh failed: ${err.message}`);
				}
				return this.accessToken;
			})().finally(() => {
				this.tokenRefreshInFlight = null;
			});
		}
		return this.tokenRefreshInFlight;
	}

	async connectGateway() {
		const cfg = this.getConfig();
		const apiBase = cfg.useSandbox ? "https://sandbox.api.sgroup.qq.com" : QQ_API_BASE;
		this.clearReconnect();

		// 跨进程再确认一次所有权：另一个宿主早已关掉时，退避重连在这里接镐。
		const lock = this.acquireInstanceLock();
		if (!lock.ok) throw new Error(lock.message);

		// /gateway 对同一 bot 是稳定的：缓存期内重用上次的 URL，重连不再每次新拉一次。
		let wssUrl = this.gatewayUrlFresh() ? this.gatewayUrl : "";
		if (!wssUrl) {
			try {
				const token = await this.ensureAccessToken();
				const gw = await qqApi(token, "GET", "/gateway", null, { apiBase });
				wssUrl = gw?.url;
				if (wssUrl) {
					this.gatewayUrl = wssUrl;
					this.gatewayUrlAt = Date.now();
				}
			} catch (err) {
				throw new Error(`Failed to obtain QQ Gateway URL: ${err.message}`);
			}
		}

		if (!wssUrl) throw new Error("QQ /gateway returned empty URL");

		if (typeof globalThis.WebSocket === "undefined") {
			throw new Error("Node environment missing globalThis.WebSocket");
		}

		// 同一时刻只保留一条 socket：旧连接先摘引用再关，避免它的 onclose 再排一次重连。
		if (this.ws) {
			const stale = this.ws;
			this.ws = null;
			try {
				stale.close();
			} catch {}
		}

		const ws = new globalThis.WebSocket(wssUrl);
		this.ws = ws;

		ws.onopen = () => {
			if (this.ws !== ws) return;
			this.log("info", "QQBot WebSocket connection established");
		};

		ws.onmessage = (event) => {
			if (this.ws !== ws) return;
			this.handleGatewayPayload(event.data);
		};

		ws.onerror = (err) => {
			if (this.ws !== ws) return;
			this.status.lastError = err?.message || "WebSocket error";
			this.log("warn", `QQ Gateway error: ${this.status.lastError}`);
		};

		ws.onclose = (event) => {
			// 被新连接替换、或被 stop() 主动关闭的旧 socket：不负责重连。
			if (this.ws !== ws) return;
			this.ws = null;
			this.status.connected = false;
			if (this.heartbeatTimer) {
				clearInterval(this.heartbeatTimer);
				this.heartbeatTimer = null;
			}
			const code = event?.code;
			const reason = event?.reason || "";
			this.log("info", `QQ Gateway closed (${code || "no code"}${reason ? `: ${reason}` : ""})`);
			if (code === 4014 || code === 4903) {
				if (this.currentIntents !== 1 << 30) {
					this.currentIntents = 1 << 30;
					this.log?.("warn", `QQ Gateway reported ${code} (${reason}), falling back to base PUBLIC_GUILD_MESSAGES`);
				}
			}
			if (this.running) {
				this.status.state = "connecting";
				this.scheduleReconnect(`Gateway close ${code || ""}${reason ? `: ${reason}` : ""}`);
			} else {
				this.status.state = "idle";
				this.host?.broadcast?.({ type: "bot_status", status: this.getStatus() });
			}
		};
	}

	handleGatewayPayload(dataRaw) {
		let packet;
		try {
			const text = typeof dataRaw === "string" ? dataRaw : new TextDecoder().decode(dataRaw);
			packet = JSON.parse(text);
		} catch {
			return;
		}

		const { op, d, s, t } = packet;
		if (typeof s === "number") this.lastSequence = s;

		if (op === 10) {
			const interval = d?.heartbeat_interval || 30000;
			if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = setInterval(() => {
				if (this.ws && this.ws.readyState === 1) {
					this.ws.send(JSON.stringify({ op: 1, d: this.lastSequence }));
				}
			}, interval);

			const identifyPayload = {
				op: 2,
				d: {
					token: `QQBot ${this.accessToken}`,
					intents: this.currentIntents,
					properties: {
						$os: "linux",
						$browser: "pi-web-ui",
						$device: "pi-web-ui",
					},
				},
			};
			if (this.ws && this.ws.readyState === 1) {
				this.ws.send(JSON.stringify(identifyPayload));
			}
			return;
		}

		if (op === 11) return;

		if (op === 0) {
			if (t === "READY") {
				// 只有真正握手成功才清零退避：连得上但一直被踢的场景仍会逐次加大间隔。
				this.reconnectAttempt = 0;
				this.botUser = d?.user || {};
				this.status.botUsername = this.botUser.username || "QQBot";
				this.status.connected = true;
				this.status.state = "connected";
				this.status.lastError = null;
				this.log("info", `QQBot connected as ${this.status.botUsername} (ID: ${this.botUser.id})`);
				this.host?.broadcast?.({ type: "bot_status", status: this.getStatus() });
			} else if (
				t === "AT_MESSAGE_CREATE" ||
				t === "MESSAGE_CREATE" ||
				t === "DIRECT_MESSAGE_CREATE" ||
				t === "GROUP_AT_MESSAGE_CREATE" ||
				t === "GROUP_MESSAGE_CREATE" ||
				t === "C2C_MESSAGE_CREATE"
			) {
				this.onInboundMessage(d, t).catch((err) => {
					this.log("warn", `Inbound message handling error: ${err.message}`);
				});
			} else if (t && t !== "RESUMED") {
				// 以前未知事件（例如全量模式事件）被静默丢掉，排障时完全看不见；至少留一行。
				this.log("info", `QQ dispatch event ignored: ${String(t)}`);
			}
		}
	}

	async onInboundMessage(data, eventType) {
		if (!data) return;
		// 投递账本：按消息 id 幂等占位（跨重启有效），避免重启/断线重连后重复处理同一条消息。
		// 群事件有两个类型（@ 事件 / 全量事件）指向同一条消息：统一按 group 归一化，避免同 id 双处理。
		const inbox = this.host?.inbox;
		const isGroupEvent = eventType === "GROUP_AT_MESSAGE_CREATE" || eventType === "GROUP_MESSAGE_CREATE";
		const inboxKey = data.id ? `msg:${isGroupEvent ? "group" : eventType}:${data.id}` : "";
		if (!inbox && data.id) {
			// 老宿主（无 host.inbox）：退回内存去重（上限 500，重启即失）。
			if (this.seenMessageIds.has(data.id)) return;
			this.seenMessageIds.add(data.id);
			if (this.seenMessageIds.size > 500) {
				const first = this.seenMessageIds.values().next().value;
				this.seenMessageIds.delete(first);
			}
		}
		if (inbox && inboxKey) {
			let claim = null;
			try {
				claim = inbox.claim(inboxKey, {
					eventType,
					channelId: data.channel_id,
					guildId: data.guild_id,
					groupOpenid: data.group_openid,
					memberOpenid: data.author?.member_openid,
					userOpenid: data.author?.user_openid,
				});
			} catch {
				claim = null;
			}
			if (claim && claim.status !== "new") return;
		}
		try {
			await this.handleInboundMessage(data, eventType);
			if (inbox && inboxKey) {
				const done = this.lastDispatch || {};
				this.lastDispatch = null;
				try {
					inbox.complete(inboxKey, done);
				} catch {}
			}
		} catch (err) {
			if (inbox && inboxKey) {
				try {
					inbox.fail(inboxKey, err);
				} catch {}
			}
			throw err;
		}
	}

	async handleInboundMessage(data, eventType) {
		const messageId = data.id;
		const author = data.author && typeof data.author === "object" ? data.author : {};
		// 群消息只有 member_openid（群内身份）；单聊是 user_openid；频道是 id。
		const authorId = String(
			data.group_openid
				? author.member_openid || author.user_openid || author.id || ""
				: author.user_openid || author.member_openid || author.id || "",
		).trim();
		if (data.author?.bot) return;

		const cfg = this.getConfig();

		const allowedUsers = Array.isArray(cfg.allowedUsers)
			? cfg.allowedUsers.map((u) => String(u).trim()).filter(Boolean)
			: [];
		// 同一用户在不同场景的 openid 不同（单聊 user_openid / 群 member_openid）：任一命中白名单即放行。
		const authorOpenids = new Set(
			[author.id, author.user_openid, author.member_openid, author.union_openid]
				.map((v) => String(v ?? "").trim())
				.filter(Boolean),
		);
		// 开关语义与面板提示一致：allowAllSenders=true = 任何人；否则只认白名单；白名单为空 = 全部拒绝。
		const allowAll = cfg.allowAllSenders === true;
		const whitelisted = allowedUsers.some((u) => authorOpenids.has(u));
		if (!allowAll && !whitelisted) {
			this.log(
				"info",
				`QQ user ${authorId || "(unknown)"} blocked (${allowedUsers.length === 0 ? "empty whitelist" : "not in allowedUsers"}, allowAllSenders is off)`,
			);
			this.noteBlockedSender(authorId, this.eventAuthorName(author) || `QQ 用户 ${this.peerTail(authorId)}`);
			return;
		}

		this.status.messagesReceived++;
		this.status.lastMessageAt = Date.now();
		this.host?.broadcast?.({ type: "bot_status", status: this.getStatus() });

		const replyTarget = {
			eventType,
			channelId: data.channel_id,
			guildId: data.guild_id,
			threadId: data.thread_id,
			groupOpenid: data.group_openid,
			userOpenid: data.author?.user_openid,
			msgId: messageId,
		};

		// 群名进会话标题（取不到就退回短 id，不阻塞对话）
		if (replyTarget.groupOpenid) {
			replyTarget.title = await this.groupTitle(replyTarget.groupOpenid, cfg).catch(() => "");
		}

		const botId = this.botUser?.id || "";
		// 群消息两类事件：
		// - GROUP_AT_MESSAGE_CREATE：平台只在 @ 机器人时下发，且 content 已剥离 @ 前缀（不能看正文！）；
		// - GROUP_MESSAGE_CREATE：开启「接收全部消息」后的全量事件，@ 与否只能看 mentions 列表。
		// requireMention=false 时全量事件也进回合；默认只回 @ 我的。
		let isGroupMentioned = true;
		if (eventType === "GROUP_AT_MESSAGE_CREATE" || eventType === "GROUP_MESSAGE_CREATE") {
			isGroupMentioned = eventType === "GROUP_AT_MESSAGE_CREATE" || eventMentionsBot(data, botId);
			if (cfg.requireMention !== false && !isGroupMentioned) {
				this.log("info", `QQ group message ignored (requireMention): ${String(messageId || "")}`);
				return;
			}
		}
		const cleanText = extractQqText(data.content, botId);
		const sessionPeer = this.sessionPeer(authorId, replyTarget);
		// 可读身份：事件字段 → 其它场景记下的昵称（union_openid 跨单聊/群聊一致）→ 群成员接口。
		// 界面上永远不再直接露 openid / hash：最近聊天与会话标题共用这份标签。
		const identityKeys = [author.union_openid, author.user_openid, author.member_openid, author.id, sessionPeer].filter(
			Boolean,
		);
		const eventName = this.eventAuthorName(author);
		if (eventName) this.rememberPeerName(identityKeys, eventName);
		const speaker = replyTarget.groupOpenid ? await this.groupSpeakerLabel(replyTarget, data, cfg) : "";
		const peerLabel = this.peerLabelFor({ target: replyTarget, authorId, identityKeys, speaker });
		this.peerLabels.set(sessionPeer, peerLabel);
		this.peerLabels.set(authorId, peerLabel);
		if (!replyTarget.groupOpenid && !replyTarget.channelId) {
			const name = this.lookupPeerName(identityKeys);
			replyTarget.title = `QQ 私聊 ${name || `用户 ${this.peerTail(authorId)}`}`;
		}
		const commandText = cleanText.replace(/[！-～]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0));
		if (commandText.startsWith("/") || /^\d+\/.+/.test(commandText) || /^\d+(?:\s|$)/.test(commandText)) {
			if (await this.handleSlashCommand(cleanText, { authorId: sessionPeer, replyTarget, cfg })) return;
		}
		const attachments = Array.isArray(data.attachments) ? data.attachments : [];
		const media =
			attachments.length > 0
				? await this.collectInboundMedia(attachments, { authorId: sessionPeer, cfg })
				: { text: "", attachments: [] };
		// 群聊里一条对话装的是整个群：标题用群名，正文标出说话人与 msg_id，
		// 方便模型在多人群聊中分清发言者并按 msg_id 分别调用 qq_reply。
		const bodyText = replyTarget.groupOpenid
			? `${speaker ? `【${speaker}${messageId ? ` | msg_id:${messageId}` : ""}】` : messageId ? `【msg_id:${messageId}】` : ""}${cleanText}`
			: speaker
				? `【${speaker}】${cleanText}`
				: cleanText;
		const promptText = [bodyText, media.text].filter(Boolean).join("\n\n");
		if (!promptText) {
			const promptHint = "👋 您好！我在听，请在 @ 我后面附带具体问题或发送 /help 查看快捷指令。";
			const tempCid = `qq_${String(authorId).slice(-8)}_0`;
			this.recordRecentChat(tempCid, authorId, {
				userText: `@${this.botUser?.username || "机器人"}`,
				assistantText: promptHint,
			});
			await this.replyMessage(replyTarget, promptHint).catch(() => {});
			return;
		}

		// 开启了“不 @ 也可对话”且启用了群聊智能接入判断：未 @ 时先过决策模型。
		// 判定不接入时只保留入站 target 与上下文缓冲，不唤醒主 AI 也不打断当前生成。
		if (
			replyTarget.groupOpenid &&
			cfg.requireMention === false &&
			cfg.groupGateEnabled === true &&
			!isGroupMentioned &&
			typeof this.host?.decision?.evaluate === "function"
		) {
			const scope = this.conversationScope(replyTarget);
			const recentMessages = this.replyTargets.peekContext(scope.key, 8);
			try {
				const gate = await this.host.decision.evaluate({
					state: {
						botName: this.botUser?.username || "AI助手",
						groupTitle: scope.title,
						recentMessages,
						currentMessage: promptText,
					},
					questions: {
						should_reply: {
							type: "noul",
							prompt:
								"Is this group message directed at the AI assistant, asking a question or request the assistant should help with, or continuing an active conversation with the assistant? Return false for casual human-to-human chat.",
						},
					},
				});
				const ans = gate?.answers?.should_reply;
				const shouldReply = ans?.answer === true || (typeof ans?.probability === "number" && ans.probability >= 0.6);
				if (gate?.ok && !shouldReply) {
					this.replyTargets.record(scope.key, replyTarget, { speaker });
					this.replyTargets.pushContext(scope.key, promptText);
					this.log("info", `QQ group message buffered without reply (decision gate): ${String(messageId || "")}`);
					return;
				}
			} catch (err) {
				this.log("warn", `QQ group decision gate failed; falling back to reply: ${err?.message || err}`);
			}
		}

		await this.driveAuthor(sessionPeer, promptText, replyTarget, media.attachments);
	}

	async collectInboundMedia(attachments, { authorId, cfg }) {
		const items = [];
		const hostAttachments = [];
		let imageBytes = 0;
		let imageCount = 0;
		const wantLand = cfg?.inboundMedia !== false;
		let dir = "";
		if (wantLand) {
			const workspace = this.resolveWorkspace(authorId, cfg);
			const chk = checkCwdValid(workspace);
			if (chk.ok) {
				dir = join(chk.abs, ".pi-qq-media");
				try {
					mkdirSync(dir, { recursive: true });
				} catch (err) {
					this.log("warn", `QQ 媒体目录创建失败：${err.message}`);
					dir = "";
				}
			}
		}
		for (let i = 0; i < attachments.length; i++) {
			const att = attachments[i] || {};
			const url = String(att.voice_wav_url || att.url || "").trim();
			const contentType = att.voice_wav_url ? "audio/wav" : att.content_type;
			const declaredKind = mediaKindOfContentType(contentType);
			const kind = declaredKind !== "file" ? declaredKind : mediaKindOfPath(att.filename || url);
			const filename = String(att.filename || "").trim();
			const asrText = String(att.asr_refer_text || "").trim();
			if (!wantLand || !dir) {
				items.push({ kind, filename, asrText, reason: wantLand ? "未找到可用工作区" : "已关闭接收媒体" });
				continue;
			}
			if (!url) {
				items.push({ kind, filename, asrText, reason: "缺少下载地址" });
				continue;
			}
			try {
				const buf = await downloadInbound(url, att.size);
				const name = inboundFileName({
					contentType,
					filename,
					url,
					index: i,
					peer: authorId,
				});
				const path = join(dir, name);
				writeFileSync(path, buf);
				items.push({ kind, filename, path, asrText });
				if (kind === "image") {
					const mimeType = mimeOfPath(path);
					if (!["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mimeType)) {
						items.push({ kind, filename, reason: "当前模型附件接口不支持此图片格式，请转换为 PNG/JPEG/GIF/WebP" });
					} else if (imageCount >= 8 || buf.length > 10 * 1024 * 1024 || imageBytes + buf.length > 20 * 1024 * 1024) {
						items.push({ kind, filename, reason: "图片未注入模型：最多 8 张、单张 10MiB、合计 20MiB" });
					} else {
						hostAttachments.push({ path: "", imageData: buf.toString("base64"), mimeType, name: filename || name });
						imageCount++;
						imageBytes += buf.length;
					}
				} else hostAttachments.push({ path, mode: "reference", name: filename || name });
			} catch (err) {
				this.log("warn", `QQ 附件下载失败（${filename || url}）：${err.message}`);
				items.push({ kind, filename, asrText, reason: `下载失败：${err.message}` });
			}
		}
		return {
			text: formatInboundMediaLines(items),
			attachments: hostAttachments,
		};
	}

	sessionPeer(authorId, target) {
		const scope = target.groupOpenid
			? `group:${target.groupOpenid}`
			: target.channelId
				? `channel:${target.guildId || ""}:${target.channelId}`
				: "";
		return scope ? peerAccountId(`${authorId}:${scope}:thread:${target.threadId || ""}`) : authorId;
	}

	/**
	 * 会话单元：**单聊按人、群按群、频道按子频道**——同一个单元里的消息共用一条对话。
	 * `title` 由 `replyTarget.title`（群名等，可能来自接口）覆盖，否则用短 id 兜底。
	 */
	conversationScope(target = {}) {
		const short = (v) => String(v || "").slice(-6) || "?";
		if (target.groupOpenid)
			return { key: `group:${target.groupOpenid}`, title: target.title || `QQ 群 ${short(target.groupOpenid)}` };
		if (target.channelId)
			return {
				key: `channel:${target.guildId || ""}:${target.channelId}`,
				title: target.title || `QQ 频道 ${short(target.channelId)}`,
			};
		const uid = String(target.userOpenid || target.authorId || "");
		return { key: `dm:${uid || "unknown"}`, title: target.title || `QQ 私聊 ${short(uid)}` };
	}

	/** 会话单元上次用的会话文件（重启靠它续开同一条对话；切换项目目录后不再复用旧项目下的会话）。 */
	convSessionFor(key, cfg, workspace = "") {
		return this.peerSessionFor(key, 0, cfg, workspace);
	}

	rememberConvSession(key, cfg, sessionId, workspace = "") {
		this.rememberPeerSession(key, 0, cfg, sessionId, workspace);
	}

	forgetConvSession(key) {
		this.forgetPeerSession(key);
	}

	/**
	 * 群里「谁在说话」：宿主事件只给 openid，取成员昵称（失败/超时退回短 id）。
	 * 结果进缓存，避免每条消息都打一次接口。
	 */
	async groupSpeakerLabel(target = {}, data = {}, cfg = {}) {
		const memberOpenid = String(data.author?.member_openid || data.author?.id || "").trim();
		if (!target.groupOpenid || !memberOpenid) return "";
		const unionOpenid = String(data.author?.union_openid || "").trim();
		const authorId = String(data.author?.id || "").trim();
		const cacheKey = `${target.groupOpenid}:${memberOpenid}`;
		const cached = this.speakerLabels.get(cacheKey);
		if (cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.label;
		let label = this.eventAuthorName(data.author);
		if (!label) {
			try {
				const token = await this.ensureAccessToken();
				const apiBase = cfg?.useSandbox ? "https://sandbox.api.sgroup.qq.com" : QQ_API_BASE;
				const member = await qqApi(token, "GET", `/v2/groups/${target.groupOpenid}/members/${memberOpenid}`, null, {
					apiBase,
					timeoutMs: 4000,
				});
				label = String(member?.nick || member?.username || "").trim();
			} catch (err) {
				this.log("info", `QQ 群成员昵称获取失败：${err?.message || err}`);
			}
		}
		if (label) this.rememberPeerName([memberOpenid, unionOpenid, authorId], label);
		if (!label) label = `成员${String(memberOpenid).slice(-4)}`;
		this.speakerLabels.set(cacheKey, { label, at: Date.now() });
		return label;
	}

	/** 事件自带的昵称字段（频道 / 新版事件可能有，单聊与群聊通常只有 openid）。 */
	eventAuthorName(author = {}) {
		return String(author?.nick || author?.card || author?.username || author?.name || "").trim();
	}

	/** 把同一个人的多个身份（union_openid / user_openid / member_openid / 会话身份）都映射到昵称。 */
	rememberPeerName(keys = [], name = "") {
		const label = String(name || "").trim();
		if (!label) return;
		for (const raw of keys) {
			const key = String(raw || "").trim();
			if (key) this.peerNames.set(key, label);
		}
	}

	lookupPeerName(keys = []) {
		for (const raw of keys) {
			const key = String(raw || "").trim();
			const name = key ? this.peerNames.get(key) : "";
			if (name) return name;
		}
		return "";
	}

	peerTail(id) {
		const text = String(id || "").trim();
		return text.length > 6 ? text.slice(-6) : text || "?";
	}

	/** 最近聊天列表 / 会话标题共用的一份可读标签。 */
	peerLabelFor({ target = {}, authorId = "", identityKeys = [], speaker = "" } = {}) {
		const name = this.lookupPeerName(identityKeys);
		const tail = this.peerTail(authorId);
		if (target.groupOpenid) return `${target.title || "QQ 群"}${speaker ? ` · 【${speaker}】` : ""}`;
		if (target.channelId) return name ? `${name} · ${tail}` : `QQ 频道 ${tail}`;
		return name ? `${name} · ${tail}` : `QQ 用户 ${tail}`;
	}

	/** 群名（会话标题用）：取不到就退回短 id，绝不阻塞对话。 */
	async groupTitle(groupOpenid, cfg = {}) {
		const cached = this.groupTitles.get(groupOpenid);
		if (cached && Date.now() - cached.at < 60 * 60 * 1000) return cached.title;
		let title = "";
		try {
			const token = await this.ensureAccessToken();
			const apiBase = cfg?.useSandbox ? "https://sandbox.api.sgroup.qq.com" : QQ_API_BASE;
			const info = await qqApi(token, "GET", `/v2/groups/${groupOpenid}/info`, null, { apiBase, timeoutMs: 4000 });
			title = String(info?.group_name || info?.name || "").trim();
		} catch (err) {
			this.log("info", `QQ 群名获取失败：${err?.message || err}`);
		}
		if (!title) title = `QQ 群 ${String(groupOpenid).slice(-6)}`;
		this.groupTitles.set(groupOpenid, { title, at: Date.now() });
		return title;
	}

	async driveAuthor(authorId, cleanText, replyTarget, attachments = []) {
		const cfg = this.getConfig();
		// `seq` 只用来做本 peer 的并发/归属判定；会话身份由「会话单元」决定（单聊按人、群按群）。
		const seq = this.peerSessionSeq.get(authorId) || 0;
		const scope = this.conversationScope(replyTarget);
		const accountId = peerAccountId(scope.key);
		// 记录入站目标（供 qq_reply 按 msg_id 分别回复，或回退到本会话最新消息）。
		this.replyTargets.record(scope.key, replyTarget);
		// 若此前有因「不接入」而缓冲的群聊上下文，合并到本次提示词前面，保证 AI 不丢失群上下文。
		const bufferedContext = this.replyTargets.drainContext(scope.key);
		const effectiveText =
			bufferedContext.length > 0
				? `[以下是群里刚才的对话记录（仅供上下文参考）：\n${bufferedContext.join("\n")}\n]\n\n${cleanText}`
				: cleanText;
		// 占位句柄：真正接回哪条对话靠下面的 `sessionId`（会话文件），重启也认。
		let conversationId = peerAccountId(scope.key, 0, "qqc");
		const dispatchKey = `peer:${authorId}:${seq}`;
		let bindCid = null;

		if (cfg.bindActive === true && seq === 0) {
			try {
				const active = this.host.getActiveConversation?.()?.conversationId;
				if (typeof active === "string" && active.trim()) {
					bindCid = active.trim();
					conversationId = bindCid;
				}
			} catch {}
		}

		// 若该会话单元正在初始化，先等首轮建好会话再插队，避免并发消息同时新建两条会话。
		const inflightInit = this.activeScopeInits.get(scope.key);
		if (inflightInit) {
			await inflightInit.catch(() => {});
		}

		const activeScopeRun = [...this.pendingRuns.values()].find((run) => run.scopeKey === scope.key);
		if (activeScopeRun) {
			// 会话仍在生成中：不拒绝、不丢消息，直接以插队（steer）方式喂进同一会话。
			const workspace = this.resolveWorkspace(authorId, cfg);
			const resumeSessionId = this.convSessionFor(scope.key, cfg, workspace);
			const model = this.resolveModel(authorId, cfg);
			const thinkingLevel = this.resolveThinkingLevel(authorId, cfg);
			const planMode = this.resolvePlanMode(authorId, cfg);
			const steerKey = `steer:${scope.key}:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`;
			this.recordRecentChat(steerKey, authorId, { userText: cleanText });
			try {
				const steerReq = {
					text: effectiveText,
					accountId,
					conversationId: activeScopeRun.canonicalId || conversationId,
					title: scope.title,
					agentProfile: qqAgentProfileFromConfig(cfg, { scope, replyTarget }),
				};
				if (resumeSessionId) steerReq.sessionId = resumeSessionId;
				if (attachments.length) steerReq.attachments = attachments;
				if (workspace) steerReq.cwd = workspace;
				if (model) steerReq.model = model;
				if (thinkingLevel) steerReq.thinkingLevel = thinkingLevel;
				if (planMode) steerReq.planMode = true;
				await this.host.chat(steerReq);
			} catch (err) {
				this.log("warn", `QQBot steer dispatch failed: ${err?.message || err}`);
			}
			return;
		}

		const workspace = this.resolveWorkspace(authorId, cfg);
		const resumeSessionId = this.convSessionFor(scope.key, cfg, workspace);
		const timeoutSec = Math.max(15, Number(cfg.replyTimeoutSec) || 90);

		const dispatchedRun = {
			authorId,
			scopeKey: scope.key,
			canonicalId: conversationId,
			replyTarget,
			startedAt: Date.now(),
		};
		this.pendingRuns.set(dispatchKey, dispatchedRun);
		this.replyTargets.beginRun(scope.key);
		const ownsDispatch = () =>
			(this.peerSessionSeq.get(authorId) || 0) === seq && this.pendingRuns.get(dispatchKey) === dispatchedRun;

		this.conversationBindings.set(dispatchKey, {
			authorId,
			replyTarget,
			updatedAt: Date.now(),
		});
		this.recordRecentChat(dispatchKey, authorId, { userText: cleanText });

		try {
			const model = this.resolveModel(authorId, cfg);
			const thinkingLevel = this.resolveThinkingLevel(authorId, cfg);
			const planMode = this.resolvePlanMode(authorId, cfg);

			const deliveryTarget = { ...replyTarget };
			delete deliveryTarget.__nextSeq;
			const chatReq = {
				text: effectiveText,
				accountId,
				conversationId,
				// 会话标题（QQ 私聊 xx / QQ 群 xx / QQ 频道 xx）：宿主写进会话文件，
				// `/new` 换了会话 id 之后标题仍然是它。
				title: scope.title,
				// 通用投递：过程 / 交互 / 结果全部由宿主 ConversationDeliveryRouter 收口，
				// 插件只负责在 sender 里把信封发到 QQ。followSession 覆盖原 webRunTexts / sessionRoutes。
				delivery: {
					channel: "qq",
					target: deliveryTarget,
					followSession: cfg.bindActive !== false,
					progress: {
						mode: "milestones",
						heartbeatMs: timeoutSec * 1000,
						minIntervalMs: 5000,
					},
				},
				// 会话级档案：QQ 专属提示词（含当前群聊/私聊身份） / 工具白名单 / 技能白名单。
				agentProfile: qqAgentProfileFromConfig(cfg, { scope, replyTarget }),
			};
			if (resumeSessionId) chatReq.sessionId = resumeSessionId;
			if (attachments.length) chatReq.attachments = attachments;
			if (workspace) chatReq.cwd = workspace;
			if (model) chatReq.model = model;
			if (thinkingLevel) chatReq.thinkingLevel = thinkingLevel;
			if (planMode) chatReq.planMode = true;

			const chatPromise = this.host.chat(chatReq);
			this.activeScopeInits.set(scope.key, chatPromise);
			let r;
			try {
				r = await chatPromise;
			} finally {
				if (this.activeScopeInits.get(scope.key) === chatPromise) {
					this.activeScopeInits.delete(scope.key);
				}
			}
			if (!ownsDispatch()) return;
			this.lastDispatch = { conversationId: r?.conversationId, runId: r?.runId };
			if (r?.runId) this.replyTargets.attachRunId(scope.key, r.runId);
			if (r?.conversationId) {
				this.userActiveConvs.set(authorId, r.conversationId);
				this.userActiveSeq.set(authorId, seq);
				dispatchedRun.canonicalId = r.conversationId;
				this.recordRecentChat(dispatchKey, authorId, { userText: cleanText });
			}
			// 会话文件是本进程也认、重启也认的稳定身份：按会话单元落盘，下次（含重启后）续开同一条。
			if (r?.sessionId) this.rememberConvSession(scope.key, cfg, r.sessionId, workspace);
			const runKey = dispatchKey;
			const pending = this.pendingRuns.get(runKey);
			if (pending) {
				pending.hostRunId = r?.runId;
				pending.sessionId = r?.sessionId;
				pending.clientId = r?.clientId;
			}
			this.recordRecentChat(runKey, authorId, { userText: cleanText });
		} catch (err) {
			if (!ownsDispatch()) return;
			this.log("warn", `QQBot host.chat dispatch failed: ${err.message}`);
			this.forgetRun(dispatchKey);
			this.conversationBindings.delete(dispatchKey);
			this.recentChats = this.recentChats.filter((c) => c.conversationId !== conversationId);
			this.host?.broadcast?.({ type: "recent_chats", recentChats: this.getRecentChats() });
			await this.replyMessage(replyTarget, `⚠️ 任务启动失败：${err.message}`).catch(() => {});
		}
	}

	async deliverReply(target, text, canDeliver) {
		const cfg = { ...this.getConfig() };
		let sendText = true;
		if (["voice", "both"].includes(cfg.replyMode) && !target.channelId) {
			const speech = speechReplyText(text, Math.round(400 * Math.max(0.5, Math.min(2, Number(cfg.voiceRate) || 1))));
			if (speech.text && canDeliver()) {
				try {
					const rendered = await this.renderVoice(speech.text, cfg, { signal: this.voiceController.signal });
					const segments = Array.isArray(rendered) ? rendered : [rendered];
					for (const media of segments) {
						if (!canDeliver()) return false;
						const msgSeq = this.nextMsgSeq(target);
						await sendMediaToTarget({ cfg, target: { ...target, msgSeq }, media, canDeliver });
					}
					if (!canDeliver()) return false;
					sendText = cfg.replyMode === "both" || speech.truncated;
					this.status.lastVoiceError = null;
				} catch (error) {
					if (!canDeliver()) return false;
					this.status.lastVoiceError = error.message;
					this.log("warn", `QQ voice reply failed; delivering text: ${error.message}`);
				}
			}
		}
		if (sendText) {
			for (const chunk of chunkMarkdownText(text, 3000)) {
				if (!canDeliver()) return false;
				await this.replyMessage(target, chunk);
			}
		}
		return canDeliver();
	}

	/** 取下一条发往同一目标的 msg_seq（有 `msg_id` 时跨信封按 msgId 严格递增）。 */
	nextMsgSeq(target) {
		const msgId = String(target?.msgId ?? "").trim();
		if (!msgId) {
			if (!target.__nextSeq || typeof target.__nextSeq !== "number") target.__nextSeq = 1;
			return target.__nextSeq++;
		}
		const next = (this.replySeqByMsgId.get(msgId) || 0) + 1;
		this.replySeqByMsgId.delete(msgId);
		this.replySeqByMsgId.set(msgId, next);
		while (this.replySeqByMsgId.size > 500) {
			this.replySeqByMsgId.delete(this.replySeqByMsgId.keys().next().value);
		}
		return next;
	}

	/** 构造平台 payload（msg_seq 单调递增，被动回复带 msg_id）。 */
	async buildMessagePayload(target, text, explicitSeq = null) {
		const msgSeq = explicitSeq !== null && explicitSeq !== undefined ? explicitSeq : this.nextMsgSeq(target);
		const payload = {
			content: text,
			msg_seq: msgSeq,
		};
		if (target.msgId) {
			payload.msg_id = target.msgId;
		}
		return payload;
	}

	/**
	 * 真正发送一次（含「被动回复过期 → 改发主动消息」的降级）。
	 * 也是 host.delivery 的 sender —— 重试时复用同一条路径。
	 */
	async sendRaw(target, payload) {
		const cfg = this.getConfig();
		const apiBase = cfg.useSandbox ? "https://sandbox.api.sgroup.qq.com" : QQ_API_BASE;
		const token = await this.ensureAccessToken();
		try {
			if (target.channelId) {
				await qqApi(token, "POST", `/channels/${target.channelId}/messages`, payload, { apiBase });
			} else if (target.groupOpenid) {
				await qqApi(token, "POST", `/v2/groups/${target.groupOpenid}/messages`, payload, { apiBase });
			} else if (target.userOpenid) {
				await qqApi(token, "POST", `/v2/users/${target.userOpenid}/messages`, payload, { apiBase });
			}
		} catch (err) {
			const isExpiredOrSeq = classifyQqDeliveryError(err) === "expired";
			if (isExpiredOrSeq) {
				const text = payload?.content ?? "";
				if (target.channelId) {
					try {
						await qqApi(token, "POST", `/channels/${target.channelId}/messages`, { content: text }, { apiBase });
						this.log("info", "QQ channel passive reply expired, fallback to active channel message succeeded");
						return;
					} catch (fallbackErr) {
						this.log("warn", `QQ channel active fallback failed: ${fallbackErr.message}`);
					}
				} else if (target.groupOpenid || target.userOpenid) {
					try {
						const activePayload = { content: text };
						const path = target.groupOpenid
							? `/v2/groups/${target.groupOpenid}/messages`
							: `/v2/users/${target.userOpenid}/messages`;
						await qqApi(token, "POST", path, activePayload, { apiBase });
						this.log("info", "QQ group/c2c passive reply expired, fallback to active message succeeded");
						return;
					} catch (fallbackErr) {
						this.log("warn", `QQ group/c2c active fallback failed: ${fallbackErr.message}`);
					}
				}
			}
			throw err;
		}
	}

	/**
	 * 回一条消息。优先走 host.delivery（失败有账本、可重试、可观测）；
	 * 老宿主没有 delivery 时退回直接发送（行为与改造前完全一致）。
	 */
	async replyMessage(target, text, explicitSeq = null) {
		const payload = await this.buildMessagePayload(target, text, explicitSeq);
		const delivery = this.host?.delivery;
		if (!delivery?.send) return this.sendRaw(target, payload);
		const peerKey = target.channelId || target.groupOpenid || target.userOpenid || "unknown";
		const storedTarget = { ...target };
		delete storedTarget.__nextSeq;
		return delivery.send({
			channel: "qq",
			key: `out:qq:${peerKey}:${target.msgId || "-"}:${payload.msg_seq}`,
			target: storedTarget,
			payload,
			classify: classifyQqDeliveryError,
		});
	}

	async resetAuthorSession(authorId, replyTarget, cfg) {
		if ([...this.pendingRuns.values()].some((run) => run.authorId === authorId)) {
			await this.handleSlashCommand("/abort", { authorId, replyTarget, cfg });
			if ([...this.pendingRuns.values()].some((run) => run.authorId === authorId)) return false;
		}
		// `/new` 的语义：**新开一条会话（id 会变）但标题不变**。
		// 做法是忘掉这个「会话单元」的会话文件——下一条消息里宿主会新建一条对话，
		// 而每次请求都带同一个 `title`，所以标题仍然是「QQ 群 xx / QQ 私聊 xx」。
		this.forgetConvSession(this.conversationScope(replyTarget || {}).key);
		for (const [key, binding] of this.conversationBindings) {
			if (binding.authorId === authorId) this.conversationBindings.delete(key);
		}
		// 旧句柄不属于新会话：不清理的话最近聊天列表/回传仍会指向刚被重置的那条对话。
		this.userActiveConvs.delete(authorId);
		this.userActiveSeq.delete(authorId);
		return true;
	}

	/**
	 * `/new` 的「立刻建出来」：宿主 `newChat` 只建会话不发消息，返回稳定 `sessionId`。
	 * 老宿主没有这个能力时静默跳过，下一条消息仍会按懒创建路径新建会话。
	 */
	async precreateConversation(authorId, replyTarget, cfg) {
		const newChat = this.host?.newChat;
		if (typeof newChat !== "function") return;
		const scope = this.conversationScope(replyTarget || {});
		const workspace = this.resolveWorkspace(authorId, cfg);
		const model = this.resolveModel(authorId, cfg);
		const thinkingLevel = this.resolveThinkingLevel(authorId, cfg);
		try {
			const r = await newChat.call(this.host, {
				accountId: peerAccountId(scope.key),
				title: scope.title,
				...(workspace ? { cwd: workspace } : {}),
				...(model ? { model } : {}),
				...(thinkingLevel ? { thinkingLevel } : {}),
				agentProfile: qqAgentProfileFromConfig(cfg, { scope, replyTarget }),
			});
			if (r?.sessionId) this.rememberConvSession(scope.key, cfg, r.sessionId);
			if (r?.conversationId) {
				this.userActiveConvs.set(authorId, r.conversationId);
				this.userActiveSeq.set(authorId, this.peerSessionSeq.get(authorId) || 0);
				this.recordRecentChat(r.conversationId, authorId, {
					sessionId: r.sessionId,
					clientId: r.clientId,
				});
			}
		} catch (err) {
			this.log("warn", `QQ /new 预建会话失败（下一条消息会照常新建）：${err?.message || err}`);
		}
	}

	async handleSlashCommand(cmdText, { authorId, replyTarget, cfg }) {
		const normalized = cmdText
			.trim()
			.replace(/^\S+/, (token) =>
				token.replace(/[！-～]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0)),
			);
		const match = /^\/?([^\s]*)(?:\s+([\s\S]*))?$/.exec(normalized);
		if (!match) return false;

		let rawCmd = match[1].toLowerCase();
		const args = (match[2] ?? "").trim();

		const NUMBERED_COMMANDS = {
			1: "cwd",
			2: "new",
			3: "status",
			4: "model",
			5: "thinking",
			6: "plan",
			7: "compact",
			8: "stop",
			9: "reload",
			10: "help",
		};
		if (/^\d+\/.+/.test(rawCmd)) {
			rawCmd = rawCmd.split("/")[1] || rawCmd.split("/")[0];
		}
		const cmd = NUMBERED_COMMANDS[rawCmd] ?? rawCmd;

		switch (cmd) {
			case "":
			case "?":
			case "h":
			case "help":
			case "帮助": {
				const lines = [
					"🤖 **QQ 机器人帮助与快捷指令菜单**",
					"可直接发送 /序号（如 /1 或 /2 <提示词>）快捷操作：",
					"1/cwd : 查看或切换当前项目根目录",
					"2/new : 新开一条会话（标题不变）[提示词]",
					"3/status : 查看机器人运行状态与指标",
					"4/model : 查看或切换当前模型 [模型ID]",
					"5/thinking : 设置思考强度 <off|low|medium|high|max>",
					"6/plan : 开启或关闭计划模式 [on|off]",
					"7/compact : 压缩当前会话上下文 [说明]",
					"8/abort : 中止当前正在执行的任务（/stop 同义）",
					"9/reload : 重新加载扩展与配置",
					"10/help : 显示全部命令 (或发 /)",
				];
				await this.replyMessage(replyTarget, lines.join("\n")).catch(() => {});
				return true;
			}
			case "cwd":
			case "workspace": {
				if (!args) {
					const cur = this.resolveWorkspace(authorId, cfg) || "(跟随宿主当前项目)";
					const text = [
						`📂 当前项目根目录：${cur}`,
						"",
						"提示：",
						"• 发送 /cwd <目录绝对路径> 可切换根目录",
						"• 发送 /cwd default 可恢复跟随全局配置",
					].join("\n");
					await this.replyMessage(replyTarget, text).catch(() => {});
					return true;
				}
				if (["default", "默认", "clear", "reset"].includes(args.toLowerCase())) {
					if (!(await this.resetAuthorSession(authorId, replyTarget, cfg))) return true;
					this.userWorkspaces.delete(authorId);
					this.scheduleSavePeers();
					const cur = this.resolveWorkspace(authorId, cfg) || "(跟随宿主当前项目)";
					await this.replyMessage(
						replyTarget,
						`📂 已恢复跟随全局根目录：${cur}\n✨ 已新开一条会话（标题不变）。`,
					).catch(() => {});
					return true;
				}
				const chk = checkCwdValid(args);
				if (!chk.ok) {
					await this.replyMessage(replyTarget, `⚠️ 切换失败：${chk.error}`).catch(() => {});
					return true;
				}
				if (!(await this.resetAuthorSession(authorId, replyTarget, cfg))) return true;
				this.userWorkspaces.set(authorId, chk.abs);
				this.scheduleSavePeers();
				await this.replyMessage(
					replyTarget,
					`📂 已将项目根目录切换为：${chk.abs}\n✨ 已新开一条会话（标题不变）。`,
				).catch(() => {});
				return true;
			}
			case "reset":
			case "clear":
			case "new": {
				if (!(await this.resetAuthorSession(authorId, replyTarget, cfg))) return true;
				if (args) {
					await this.replyMessage(replyTarget, "✨ 已新开一条会话（标题不变），正在执行指令…").catch(() => {});
					await this.driveAuthor(authorId, args, replyTarget);
					return true;
				}
				// 先真的开出来：网页侧栏立刻见行，而不是等下一条消息才懒创建。
				await this.precreateConversation(authorId, replyTarget, cfg);
				await this.replyMessage(replyTarget, "✨ 已新开一条会话（标题不变），接着聊即可。").catch(() => {});
				return true;
			}
			case "status": {
				const s = this.status;
				const currentWs = this.resolveWorkspace(authorId, cfg) || "(跟随宿主当前项目)";
				const currentModel = this.resolveModel(authorId, cfg) || "(跟随全局默认)";
				const currentThinking = this.resolveThinkingLevel(authorId, cfg) || "(跟随全局设置)";
				const bindActive =
					cfg.bindActive === true && !(this.peerSessionSeq.get(authorId) || 0) ? "投递到网页活跃会话" : "独立无头会话";
				const planMode = this.resolvePlanMode(authorId, cfg) ? "已开启" : "未开启";
				let pendingCount = 0;
				for (const run of this.pendingRuns.values()) {
					if (run.authorId === authorId) pendingCount++;
				}
				const statusText = [
					"🟢 **QQ 机器人状态与运行指标**",
					"",
					`- 账号名称：${s.botUsername || "QQBot"} (ID: ${this.botUser?.id || "--"})`,
					`- 运行状态：${s.state === "connected" ? "在线 (WebSocket)" : s.state}`,
					`- 项目根目录：${currentWs}`,
					`- 当前模型：${currentModel}`,
					`- 思考强度：${currentThinking}`,
					`- 计划模式：${planMode}`,
					`- 投递模式：${bindActive}`,
					`- 已接收消息：${s.messagesReceived} 条`,
					`- 已回复消息：${s.messagesReplied} 条`,
					`- 进行中任务：${pendingCount} 个`,
				].join("\n");
				await this.replyMessage(replyTarget, statusText).catch(() => {});
				return true;
			}
			case "model": {
				if (!args) {
					const cur = this.resolveModel(authorId, cfg) || "(跟随全局默认)";
					const text = [
						`🤖 当前模型：${cur}`,
						"",
						"提示：",
						"• 发送 /model <模型ID> 可切换模型（如 /model deepseek/deepseek-chat）",
						"• 发送 /model default 可恢复跟随全局默认模型",
					].join("\n");
					await this.replyMessage(replyTarget, text).catch(() => {});
					return true;
				}
				if (["default", "默认", "clear", "reset"].includes(args.toLowerCase())) {
					if (!(await this.resetAuthorSession(authorId, replyTarget, cfg))) return true;
					this.userModels.delete(authorId);
					this.scheduleSavePeers();
					await this.replyMessage(replyTarget, "🤖 已恢复跟随全局默认模型。\n✨ 已新开一条会话（标题不变）。").catch(
						() => {},
					);
					return true;
				}
				if (!(await this.resetAuthorSession(authorId, replyTarget, cfg))) return true;
				this.userModels.set(authorId, args);
				this.scheduleSavePeers();
				await this.replyMessage(replyTarget, `🤖 已将模型切换为：${args}\n✨ 已新开一条会话（标题不变）。`).catch(
					() => {},
				);
				return true;
			}
			case "thinking": {
				const ALIAS = {
					off: "off",
					minimal: "minimal",
					low: "low",
					medium: "medium",
					high: "high",
					xhigh: "xhigh",
					max: "max",
					关闭: "off",
					极简: "minimal",
					低: "low",
					中: "medium",
					高: "high",
					极高: "xhigh",
					最大: "max",
				};
				if (!args) {
					const cur = this.resolveThinkingLevel(authorId, cfg) || "(跟随全局设置)";
					const text = [
						`🧠 当前思考强度：${cur}`,
						"",
						"提示：",
						"• 发送 /thinking <档位> 可切换（off/minimal/low/medium/high/xhigh/max）",
						"• 发送 /thinking default 可恢复跟随全局设置",
					].join("\n");
					await this.replyMessage(replyTarget, text).catch(() => {});
					return true;
				}
				if (["default", "默认", "clear", "reset"].includes(args.toLowerCase())) {
					if (!(await this.resetAuthorSession(authorId, replyTarget, cfg))) return true;
					this.userThinkingLevels.delete(authorId);
					this.scheduleSavePeers();
					await this.replyMessage(
						replyTarget,
						"🧠 已恢复跟随全局思考强度设置。\n✨ 已新开一条会话（标题不变）。",
					).catch(() => {});
					return true;
				}
				const mapped = ALIAS[args.toLowerCase()];
				if (!mapped) {
					await this.replyMessage(
						replyTarget,
						`⚠️ 无效的思考强度：${args}。可用档位：off / minimal / low / medium / high / xhigh / max`,
					).catch(() => {});
					return true;
				}
				if (!(await this.resetAuthorSession(authorId, replyTarget, cfg))) return true;
				this.userThinkingLevels.set(authorId, mapped);
				this.scheduleSavePeers();
				await this.replyMessage(replyTarget, `🧠 已将思考强度设置为：${mapped}\n✨ 已新开一条会话（标题不变）。`).catch(
					() => {},
				);
				return true;
			}
			case "plan": {
				const trimmed = args.toLowerCase();
				const cur = this.resolvePlanMode(authorId, cfg);
				const next = trimmed === "on" ? true : trimmed === "off" ? false : !cur;
				this.userPlanMode.set(authorId, next);
				this.scheduleSavePeers();
				await this.replyMessage(replyTarget, `📋 计划模式已${next ? "开启" : "关闭"}`).catch(() => {});
				return true;
			}
			case "compact": {
				const seq = this.peerSessionSeq.get(authorId) || 0;
				const convId = this.userActiveConvs.get(authorId) || `qq_${String(authorId).slice(-8)}_${seq}`;
				try {
					if (this.host.compactConversation) {
						await this.host.compactConversation(convId, args || undefined);
						await this.replyMessage(replyTarget, "🗜️ 已向 agent 触发会话压缩").catch(() => {});
					} else {
						await this.replyMessage(replyTarget, "⚠️ 当前宿主不支持手动触发会话压缩").catch(() => {});
					}
				} catch (err) {
					await this.replyMessage(replyTarget, `⚠️ 压缩失败：${err.message}`).catch(() => {});
				}
				return true;
			}
			case "abort":
			case "stop": {
				let stopped = 0;
				for (const run of new Set(this.pendingRuns.values())) {
					if (run.authorId !== authorId) continue;
					const key = [...this.pendingRuns].find(([, value]) => value === run)?.[0];
					try {
						// 宿主对 `pr-…` 句柄走精确中止（`runAborter` 按前缀分流），没句柄才退回会话 id。
						const result = await this.host.abortRun?.(run.hostRunId || run.canonicalId || key);
						if (!result?.ok) throw new Error(result?.error || "宿主未确认中止");
						if (run.hostRunId) {
							this.suppressedResults.add(run.hostRunId);
							while (this.suppressedResults.size > 100) {
								this.suppressedResults.delete(this.suppressedResults.values().next().value);
							}
						}
						this.forgetRun(key, run.canonicalId);
						stopped++;
					} catch (err) {
						await this.replyMessage(replyTarget, `⚠️ 中止失败：${err.message}`).catch(() => {});
						return true;
					}
				}
				if (stopped > 0) {
					await this.replyMessage(replyTarget, `⏹️ 已中止 ${stopped} 个正在执行的任务`).catch(() => {});
				} else {
					await this.replyMessage(replyTarget, "⏹️ 当前没有正在执行的任务").catch(() => {});
				}
				return true;
			}
			case "reload": {
				await this.replyMessage(replyTarget, "🔄 正在重新加载…").catch(() => {});
				return true;
			}
			default:
				return false;
		}
	}

	forgetRun(key, ...aliasKeys) {
		const run = this.pendingRuns.get(key);
		const keys = [key, ...aliasKeys].filter(Boolean);
		for (const [k, value] of [...this.pendingRuns]) {
			if (k === key || keys.includes(k) || (run && value === run)) this.pendingRuns.delete(k);
		}
	}

	/**
	 * 通用投递信封入口（也是 host.delivery 的 sender）：
	 * 老 raw payload 仍直发；信封按 kind 分发（过程 / 交互 / 结果）。
	 */
	async sendDeliveryItem(item) {
		try {
			return await this.sendDeliveryItemInner(item);
		} catch (err) {
			// 队列会按 classify 决定重试/死信；这里同时把失败写进面板状态（lastError 可见）。
			this.status.lastError = `QQ reply delivery failed: ${err?.message || err}`;
			this.host?.broadcast?.({ type: "bot_status", status: this.getStatus() });
			throw err;
		}
	}

	async sendDeliveryItemInner(item) {
		const payload = item?.payload;
		if (!payload || typeof payload !== "object" || typeof payload.kind !== "string") {
			return this.sendRaw(item.target, payload);
		}
		const target = item.target;
		const cfg = this.getConfig?.() || {};
		if (payload.kind === "result") {
			const pending = this.clearPendingByEnvelope(payload);
			const rid = String(payload.runId || "");
			const scopeKey = pending?.scopeKey || this.conversationScope(target || {}).key;
			const alreadyReplied = this.replyTargets.wasReplied({ scopeKey, runId: rid });
			this.replyTargets.finishRun({ scopeKey, runId: rid });
			if (rid && this.suppressedResults.delete(rid)) return;
			const failed = payload.stopReason === "error" || payload.isError === true;
			if (alreadyReplied && !failed) {
				// 本轮已通过 qq_reply 主动分别回复过，不再重复发送兜底全文。
				this.host?.broadcast?.({ type: "bot_status", status: this.getStatus() });
				return;
			}
			const authorId = pending?.authorId;
			const cleanText = stripInternalMarkers(payload.text || "");
			const finalText = this.formatRunReply(cleanText, payload);
			const outText =
				payload.source === "external" && cfg.bindActive !== false ? `💻 [来自电脑网页端同步]\n${finalText}` : finalText;
			if (authorId) this.recordRecentChat(payload.conversationId, authorId, { assistantText: finalText });
			if (cfg.notifyOnRunEnd === true) {
				const durationSec = pending?.startedAt
					? Math.max(1, Math.round((Date.now() - pending.startedAt) / 1000))
					: null;
				const msg = this.formatRunEndNotification(payload.conversationId, {
					assistantText: cleanText,
					stopReason: payload.stopReason,
					durationSec,
				});
				this.broadcastToChannel(msg).catch(() => {});
			}
			await this.deliverReply(target, outText, () => true);
			this.status.messagesReplied++;
			this.status.lastReplyAt = Date.now();
			this.host?.broadcast?.({ type: "bot_status", status: this.getStatus() });
			return;
		}
		if (payload.kind === "interaction") {
			if (cfg.notifyOnQuestion === false) return;
			const text = String(payload.text || "").trim();
			if (text) await this.replyMessage(target, text);
			return;
		}
		if (payload.kind === "progress") {
			// QQ 不支持原地编辑消息：streaming 增量与工具阶段摘要都不外发（群聊里只会变成刷屏的「正在使用工具」），
			// 只保留超时心跳安抚；正式回答一律等 result 信封。
			if (payload.stage !== "heartbeat") return;
			await this.replyMessage(target, "⏳ 任务还在深度执行中，稍后把结果推给您…");
			return;
		}
	}

	clearPendingByEnvelope(payload) {
		const runId = String(payload?.runId || "").trim();
		let found = null;
		for (const [key, run] of [...this.pendingRuns]) {
			if (runId && run.hostRunId === runId) {
				found = run;
				this.pendingRuns.delete(key);
				break;
			}
		}
		if (!found && (payload?.conversationId || payload?.sessionFile)) {
			// 本轮可能是本端消息插入了另一端点已跑起来的同一轮（消息转为共享结果回来）：
			// 按对话 / 会话文件找到本地待决项并释放，不让本端卡在「仍在执行」。
			for (const [key, run] of [...this.pendingRuns]) {
				const sameConv = payload.conversationId && run.canonicalId === payload.conversationId;
				const sameSession = payload.sessionFile && run.sessionId === payload.sessionFile;
				if (sameConv || sameSession) {
					found = run;
					this.pendingRuns.delete(key);
					break;
				}
			}
		}
		if (found) {
			for (const [key, binding] of [...this.conversationBindings]) {
				if (binding.authorId === found.authorId) this.conversationBindings.delete(key);
			}
		}
		return found;
	}

	async broadcastToChannel(text) {
		const clean = stripInternalMarkers(text);
		if (!clean) return false;
		const cfg = this.getConfig?.() || {};
		const channelId = String(cfg.broadcastChannelId || cfg.defaultChannelId || "").trim();
		if (!channelId) return false;
		if (!cfg.appId || !cfg.clientSecret) return false;

		const apiBase = cfg.useSandbox ? "https://sandbox.api.sgroup.qq.com" : QQ_API_BASE;
		try {
			const token = await this.ensureAccessToken();
			if (!token) return false;
			const safeText = clean.length > 2000 ? `${clean.slice(0, 1990)}…` : clean;
			await qqApi(token, "POST", `/channels/${channelId}/messages`, { content: safeText }, { apiBase });
			this.log("info", `Broadcast notification sent to QQ channel ${channelId}`);
			return true;
		} catch (err) {
			this.log("warn", `Failed to send broadcast notification to channel ${channelId}: ${err?.message || err}`);
			return false;
		}
	}

	/**
	 * 把一轮的结局翻成给用户看的话。
	 *
	 * `run_end` 现在带结局（`stopReason` / `errorMessage` / `isError`）：失败轮（比如模型 403）正文是空的，
	 * 以前和「正常完成但没正文」长得一模一样，于是回出去的是「✅ 任务已完成（无文本输出）」——用户以为成了。
	 */
	formatRunReply(cleanText, ev = {}) {
		const reason = String(ev.errorMessage || "").trim();
		const failed = ev.stopReason === "error" || ev.isError === true;
		const aborted = ev.stopReason === "aborted" || ev.stopReason === "user_interrupt";
		if (failed) {
			const brief = reason.length > 500 ? `${reason.slice(0, 500)}…` : reason;
			const note = `❌ 任务执行失败${brief ? `：${brief}` : "（无文本输出）"}`;
			return cleanText ? `${cleanText}\n\n${note}` : note;
		}
		if (cleanText) return cleanText;
		if (aborted) return "⏹️ 任务已停止。";
		return "✅ 任务已完成（无文本输出）。";
	}

	formatRunEndNotification(conversationId, { task, assistantText, stopReason, durationSec } = {}) {
		const isAborted = stopReason === "aborted" || stopReason === "user_interrupt";
		const isFailed = stopReason === "error";
		const statusLine = isAborted
			? "⚠️ 【AI 任务已中止】"
			: isFailed
				? "❌ 【AI 任务执行失败】"
				: "✅ 【AI 任务已完成】";
		const durLine = durationSec ? `⏱️ 耗时：${durationSec} 秒` : "";

		const cleanText = stripInternalMarkers(assistantText);
		let summaryLine = "";
		if (cleanText) {
			const snippet = cleanText.length > 200 ? `${cleanText.slice(0, 197)}…` : cleanText;
			summaryLine = `📝 结果摘要：\n${snippet}`;
		} else if (!isAborted && !isFailed) {
			summaryLine = "📝 任务已顺利执行完毕。";
		}

		return [
			statusLine,
			conversationId ? `💬 对话：${conversationId}` : "",
			task ? `🎯 任务：${task}` : "",
			durLine,
			summaryLine,
		]
			.filter(Boolean)
			.join("\n");
	}
}

export function stripSecretsFromConfig(cfg) {
	const c = { ...(cfg || {}) };
	delete c.clientSecret;
	delete c.hasClientSecret;
	return c;
}

/**
 * 会话级档案字段的归一（存盘前）：数组存在才写（空数组 = 白名单为空），
 * 清空时删掉键（undefined = 跟随全局）。
 */
export function normalizeAgentConfigFields(cfg) {
	const out = { ...(cfg && typeof cfg === "object" ? cfg : {}) };
	out.agentPromptPreset = String(out.agentPromptPreset ?? "")
		.trim()
		.slice(0, 200);
	out.agentPrompt = String(out.agentPrompt ?? "").slice(0, 32000);
	out.agentPromptMode = out.agentPromptMode === "replace" ? "replace" : "append";
	for (const key of ["agentTools", "agentSkills"]) {
		if (!Array.isArray(out[key])) {
			delete out[key];
			continue;
		}
		const list = [];
		for (const raw of out[key]) {
			const item = String(raw ?? "")
				.trim()
				.slice(0, 1024);
			if (item && !list.includes(item)) list.push(item);
			if (list.length >= 512) break;
		}
		out[key] = list;
	}
	return out;
}

/** 生成 QQ 渠道会话身份提示词（私聊对象 / 群名与群 ID / 频道），让模型明确当前对话场景。 */
export function formatQqChannelContextPrompt({ scope = {}, replyTarget = {} } = {}) {
	if (replyTarget.groupOpenid) {
		const title = String(scope.title || replyTarget.title || "QQ 群").trim();
		return `当前对话场景：QQ 群聊「${title}」（group_openid: ${replyTarget.groupOpenid}）。群消息以「【昵称 | msg_id:xxx】正文」标识说话人与消息 ID；如需分别回复或引用某条消息，可调用 qq_reply(reply_to_msg_id)。`;
	}
	if (replyTarget.channelId) {
		const title = String(scope.title || replyTarget.title || "QQ 频道").trim();
		return `当前对话场景：QQ 频道「${title}」（channel_id: ${replyTarget.channelId}）。`;
	}
	const peer = String(scope.title || replyTarget.title || replyTarget.userOpenid || "").trim();
	const uid = String(replyTarget.userOpenid || "").trim();
	if (!peer && !uid) return "";
	return `当前对话场景：QQ 私聊（${peer || "QQ 用户"}${uid && !peer.includes(uid) ? `，user_openid: ${uid}` : ""}）。`;
}

/** 把 QQ 配置投影成 host.chat 的 agentProfile（无配置 = null，显式清掉会话旧档案）。 */
export function qqAgentProfileFromConfig(cfg, contextMeta) {
	const profile = {};
	const preset = String(cfg?.agentPromptPreset ?? "")
		.trim()
		.slice(0, 200);
	if (preset) profile.promptPreset = preset;
	const channelPrompt = contextMeta ? formatQqChannelContextPrompt(contextMeta) : "";
	const customPrompt = String(cfg?.agentPrompt ?? "").trim();
	const combinedPrompt = [customPrompt, channelPrompt].filter(Boolean).join("\n\n");
	if (combinedPrompt) {
		profile.systemPrompt = combinedPrompt.slice(0, 32000);
		profile.promptMode = customPrompt && cfg?.agentPromptMode === "replace" ? "replace" : "append";
	}
	for (const [src, dst] of [
		["agentTools", "tools"],
		["agentSkills", "skills"],
	]) {
		if (!Array.isArray(cfg?.[src])) continue;
		const list = [];
		for (const raw of cfg[src]) {
			const item = String(raw ?? "")
				.trim()
				.slice(0, 1024);
			if (item && !list.includes(item)) list.push(item);
			if (list.length >= 512) break;
		}
		profile[dst] = list;
	}
	return Object.keys(profile).length > 0 ? profile : null;
}

export function mergeSavedSecrets(incoming, prev = {}, savedSecrets = {}) {
	const out = { ...(prev || {}), ...(incoming || {}) };
	const existingSecret = savedSecrets[SECRET_CLIENT_SECRET] || prev.clientSecret || "";

	if (incoming.clearClientSecret || !out.appId?.trim()) {
		out.clientSecret = "";
	} else if (typeof incoming.clientSecret === "string" && incoming.clientSecret.trim()) {
		out.clientSecret = incoming.clientSecret.trim();
	} else {
		out.clientSecret = existingSecret;
	}

	delete out.clearClientSecret;
	return out;
}

export const VERSION = "0.6.10";

/**
 * 扫码绑定 = 你本人给这台机器授权：把扫码者的 openid 写进白名单。
 * 不写就掉进「绑定成功但一句话都进不来」——空名单 = 拒接所有发送者（安全默认，见 `handleInboundMessage`）。
 */
export function seedQrOwnerWhitelist(localConfig, userOpenid) {
	const owner = String(userOpenid ?? "").trim();
	if (!owner) return localConfig;
	const list = Array.isArray(localConfig?.allowedUsers) ? [...localConfig.allowedUsers] : [];
	if (!list.includes(owner)) list.push(owner);
	return { ...localConfig, allowedUsers: list };
}

export default async function activate(host) {
	let localConfig = (await host.storage.get("config")) || {};
	const savedSecrets = (await host.secrets?.getAll?.()) || {};
	localConfig = mergeSavedSecrets(localConfig, {}, savedSecrets);

	const botBridge = new QqBotBridge({
		host,
		getConfig: () => localConfig,
		log: (lvl, msg) => host.log?.(lvl, msg),
	});

	// 扫码绑定：官方 SDK 拿到的凭据与手填 AppID/ClientSecret 完全等价，落盘后走同一条连接路径。
	const qrConnector = createQrConnector({
		host,
		log: (lvl, msg) => host.log?.(lvl, msg),
		async onCredentials(creds) {
			const [first] = creds;
			localConfig.appId = String(first.appId).trim();
			localConfig.clientSecret = String(first.appSecret).trim();
			localConfig.botEnabled = true;
			// 扫码绑定 = 你本人在给这台机器授权：把扫码者的 openid 直接写进白名单。
			// 不写就掉进「绑定成功但一句话都进不来」——空名单 = 拒绝所有发送者（安全默认）。
			localConfig = seedQrOwnerWhitelist(localConfig, first.userOpenid);
			if (host.secrets) await host.secrets.set(SECRET_CLIENT_SECRET, localConfig.clientSecret);
			await host.storage.set("config", stripSecretsFromConfig(localConfig));
			await botBridge.stop().catch(() => {});
			await botBridge.start({ force: true }).catch((err) => {
				host.log?.("warn", `QQ 扫码绑定后启动失败：${err?.message || err}`);
			});
			host.notify?.(
				"info",
				`扫码连接成功，已绑定机器人 ${localConfig.appId}`,
				`QR connect succeeded, bound bot ${localConfig.appId}`,
			);
			return { appId: localConfig.appId };
		},
	});

	// 磁盘上的路由 / 聊天对象账本必须在开 socket 之前回填：否则「重启后第一条消息」就会
	// 拿不到旧的会话文件，于是另起一段对话（而重启只是重启，对话还是同一段）。
	const savedRoutes = await host.storage.get("sessionRoutes");
	if (savedRoutes && typeof savedRoutes === "object") {
		for (const entry of Array.isArray(savedRoutes.epochs) ? savedRoutes.epochs.slice(-200) : []) {
			if (Array.isArray(entry) && typeof entry[0] === "string" && Number.isSafeInteger(entry[1]) && entry[1] >= 0)
				botBridge.peerSessionSeq.set(...entry);
		}
	}
	await botBridge.loadPeers();

	if (localConfig.botEnabled && localConfig.appId && localConfig.clientSecret) {
		botBridge.start().catch((err) => {
			host.log?.("warn", `QQBot start note: ${err.message}`);
		});
	}

	// 出站交给宿主投递队列：失败有账本、按错误类别退避、死信可观测。
	let offDelivery = null;
	try {
		offDelivery = host.delivery?.register?.({
			channel: "qq",
			classify: classifyQqDeliveryError,
			send: (item) => botBridge.sendDeliveryItem(item),
		});
	} catch (err) {
		host.log?.("warn", `QQ delivery register note: ${err?.message || err}`);
	}

	host.onUiAction?.("qq:set-workspace", (_itemId, _val, target) => {
		const path = target?.id !== undefined && target?.id !== null ? String(target.id).trim() : "";
		if (!path) return;
		const chk = checkCwdValid(path);
		if (chk.ok) {
			localConfig.workspace = chk.abs;
			void host.storage.set("config", stripSecretsFromConfig(localConfig));
			host.notify?.("info", `已将 QQ 机器人根目录设为：${chk.abs}`, `Set QQ bot workspace root to: ${chk.abs}`);
		}
	});

	host.registerTool?.({
		name: "qq",
		description:
			"Send text or media (image/video/audio/file) to QQ: guild channel via channel_id, or C2C/group via user_openid/group_openid. Local file paths are uploaded automatically.",
		promptSnippet: "send QQ messages or media",
		promptGuidelines: [
			"Confirm the target and content with the user once before sending",
			"Guild channels accept only public http(s) URLs for media; local files need user_openid or group_openid",
			"Use action=status to query bot connection status",
		],
		parameters: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: ["send", "status"],
					description: "action to perform (send: send message; status: query connection status).",
				},
				channel_id: {
					type: "string",
					description: "send: target QQ guild sub-channel ID (text or public-URL media).",
				},
				user_openid: {
					type: "string",
					description: "send: target C2C user openid (required for local-file media).",
				},
				group_openid: {
					type: "string",
					description: "send: target group openid (required for local-file media).",
				},
				text: {
					type: "string",
					description: "send: text content to send (also used as media caption).",
				},
				image: {
					type: "string",
					description: "send: image path or http(s) URL.",
				},
				file: {
					type: "string",
					description: "send: any other attachment path or http(s) URL (video/audio/document).",
				},
			},
			required: ["action"],
		},
		async execute(args) {
			const action = String(args.action || "");
			switch (action) {
				case "send": {
					const channelId = args.channel_id?.trim() || localConfig.defaultChannelId?.trim();
					const userOpenid = args.user_openid?.trim() || "";
					const groupOpenid = args.group_openid?.trim() || "";
					if (!channelId && !userOpenid && !groupOpenid)
						throw new Error("channel_id / user_openid / group_openid 至少填一个。");
					if (!localConfig.appId || !localConfig.clientSecret) {
						throw new Error("QQBot AppID or ClientSecret is not configured.");
					}
					const mediaSpec = String(args.image || args.file || "").trim();
					if (mediaSpec) {
						const workspace = String(localConfig.workspace || host.cwd || "").trim();
						const media = resolveMediaSpec(mediaSpec, workspace);
						const res = await sendMediaToTarget({
							cfg: localConfig,
							target: { channelId: userOpenid || groupOpenid ? "" : channelId, userOpenid, groupOpenid },
							media,
							content: args.text || "",
						});
						return JSON.stringify(
							{ ok: true, sent: media.kind, target: userOpenid || groupOpenid || channelId, res },
							null,
							2,
						);
					}
					// 走缓存 token（ensureAccessToken），避免每次工具/面板调用都新振一个 access_token。
					const token = await botBridge.ensureAccessToken();
					const apiBase = localConfig.useSandbox ? "https://sandbox.api.sgroup.qq.com" : QQ_API_BASE;
					const res = await qqApi(
						token,
						"POST",
						`/channels/${channelId}/messages`,
						{
							content: args.text || "",
						},
						{ apiBase },
					);
					return JSON.stringify(res, null, 2);
				}
				case "status": {
					return JSON.stringify(botBridge.getStatus(), null, 2);
				}
				default:
					throw new Error(`Unknown action: ${action}`);
			}
		},
	});

	host.registerTool?.({
		name: "qq_reply",
		description:
			"Reply to a QQ message in the current QQ chat or group. In group chats, pass reply_to_msg_id (from [speaker | msg_id:xxx]) to reply to a specific user's message. You can call this multiple times in one turn to reply to different people separately, or skip calling it if no reply is needed.",
		promptSnippet: "reply to specific QQ messages (by msg_id) in the current chat",
		parameters: {
			type: "object",
			properties: {
				text: {
					type: "string",
					description: "Text content to send.",
				},
				reply_to_msg_id: {
					type: "string",
					description: "Optional inbound msg_id to reply to (defaults to the latest message in the active chat).",
				},
				image: {
					type: "string",
					description: "Optional image path or http(s) URL.",
				},
				file: {
					type: "string",
					description: "Optional attachment path or http(s) URL (video/audio/document).",
				},
			},
		},
		async execute(args) {
			const entry = botBridge.replyTargets.resolve({ msgId: args?.reply_to_msg_id });
			if (!entry) throw new Error("No active QQ message target found to reply to.");
			if (!localConfig.appId || !localConfig.clientSecret) {
				throw new Error("QQBot AppID or ClientSecret is not configured.");
			}
			const text = String(args?.text || "").trim();
			const mediaSpec = String(args?.image || args?.file || "").trim();
			if (!text && !mediaSpec) throw new Error("text, image, or file is required.");
			if (mediaSpec) {
				const workspace = String(localConfig.workspace || host.cwd || "").trim();
				const media = resolveMediaSpec(mediaSpec, workspace);
				const msgSeq = botBridge.nextMsgSeq(entry.target);
				await sendMediaToTarget({
					cfg: localConfig,
					target: { ...entry.target, msgSeq },
					media,
					content: text,
				});
			} else {
				for (const chunk of chunkMarkdownText(text, 3000)) {
					await botBridge.replyMessage(entry.target, chunk);
				}
			}
			botBridge.replyTargets.markReplied(entry.scopeKey);
			botBridge.status.messagesReplied++;
			botBridge.status.lastReplyAt = Date.now();
			host.broadcast?.({ type: "bot_status", status: botBridge.getStatus() });
			return JSON.stringify({
				ok: true,
				repliedTo: entry.target.msgId || null,
				scope: entry.scopeKey,
			});
		},
	});

	host.onClientMessage?.(async (msg, replyRaw) => {
		const __rid = msg && msg.__rid;
		const reply = (payload) =>
			__rid === undefined
				? replyRaw(payload)
				: replyRaw(payload && typeof payload === "object" && !Array.isArray(payload) ? { ...payload, __rid } : payload);
		try {
			switch (msg.type) {
				case "get_voice_options": {
					const engine = String(msg.engine || "builtin");
					reply({
						type: "voice_options",
						engine,
						engines: host.tts.listEngines(),
						voices: await host.tts.listVoices(engine),
					});
					break;
				}
				case "get_state": {
					const secrets = (await host.secrets?.getAll?.()) || {};
					let agentOptions = { promptPresets: [], tools: [], skills: [] };
					try {
						const provider = host.services?.get?.("agentOptions");
						if (typeof provider === "function") {
							agentOptions = (await provider({ cwd: localConfig.workspace || String(host.cwd ?? "") })) || agentOptions;
						}
					} catch {}
					const existingTools = Array.isArray(agentOptions.tools) ? [...agentOptions.tools] : [];
					for (const name of ["qq", "qq_reply"]) {
						if (!existingTools.some((t) => t?.name === name)) {
							existingTools.push({ name, group: "plugin", defaultOn: true });
						}
					}
					agentOptions = { ...agentOptions, tools: existingTools };
					reply({
						type: "state",
						config: {
							appId: localConfig.appId || "",
							defaultChannelId: localConfig.defaultChannelId || "",
							broadcastChannelId: localConfig.broadcastChannelId || "",
							notifyOnQuestion: localConfig.notifyOnQuestion !== false,
							notifyOnRunEnd: Boolean(localConfig.notifyOnRunEnd),
							workspace: localConfig.workspace || "",
							model: localConfig.model || "",
							thinkingLevel: localConfig.thinkingLevel || "",
							bindActive: Boolean(localConfig.bindActive),
							replyTimeoutSec: Number(localConfig.replyTimeoutSec) || 90,
							useSandbox: Boolean(localConfig.useSandbox),
							botEnabled: Boolean(localConfig.botEnabled),
							allowedUsers: localConfig.allowedUsers || [],
							allowAllSenders: localConfig.allowAllSenders === true,
							inboundMedia: localConfig.inboundMedia !== false,
							requireMention: localConfig.requireMention !== false,
							groupGateEnabled: Boolean(localConfig.groupGateEnabled),
							replyMode: localConfig.replyMode || "text",
							voiceEngine: localConfig.voiceEngine || "builtin",
							voiceSpeaker: localConfig.voiceSpeaker || "",
							voiceRate: Number(localConfig.voiceRate) || 1,
							agentPromptPreset: localConfig.agentPromptPreset || "",
							agentPrompt: localConfig.agentPrompt || "",
							agentPromptMode: localConfig.agentPromptMode === "replace" ? "replace" : "append",
							agentTools: Array.isArray(localConfig.agentTools) ? localConfig.agentTools : null,
							agentSkills: Array.isArray(localConfig.agentSkills) ? localConfig.agentSkills : null,
							hasClientSecret: Boolean(secrets[SECRET_CLIENT_SECRET] || localConfig.clientSecret),
						},
						ttsEngines: host.tts?.listEngines() || [],
						agentOptions,
						botStatus: botBridge.getStatus(),
						qrConnect: qrConnector.getState(),
						recentChats: botBridge.getRecentChats(),
						hostCwd: String(host.cwd ?? "").trim(),
					});
					break;
				}

				case "set_workspace": {
					const ws = String(msg.workspace ?? "").trim();
					if (!ws) {
						localConfig.workspace = "";
					} else {
						const chk = checkCwdValid(ws);
						if (!chk.ok) {
							reply({ type: "set_workspace_done", success: false, message: chk.error });
							break;
						}
						localConfig.workspace = chk.abs;
					}
					await host.storage.set("config", stripSecretsFromConfig(localConfig));
					reply({ type: "set_workspace_done", success: true, workspace: localConfig.workspace });
					break;
				}

				case "allow_sender": {
					// 工作台里「刚才那个人被拦了」的一键放行：只动白名单，不重启连接（配置是活读的）。
					const target = String(msg.authorId ?? "").trim();
					if (!target) {
						reply({ type: "allow_sender_done", success: false, message: "缺少发送者 openid" });
						break;
					}
					const list = Array.isArray(localConfig.allowedUsers) ? [...localConfig.allowedUsers] : [];
					if (!list.includes(target)) list.push(target);
					localConfig.allowedUsers = list;
					await host.storage.set("config", stripSecretsFromConfig(localConfig));
					botBridge.clearBlockedSender(target);
					reply({ type: "allow_sender_done", success: true, authorId: target, allowedUsers: list });
					botBridge.host?.broadcast?.({ type: "bot_status", status: botBridge.getStatus() });
					break;
				}

				case "save_config": {
					const incoming = msg.config || {};
					const secrets = (await host.secrets?.getAll?.()) || {};
					localConfig = normalizeAgentConfigFields(mergeSavedSecrets(incoming, localConfig, secrets));

					if (host.secrets) {
						if (localConfig.clientSecret) {
							await host.secrets.set(SECRET_CLIENT_SECRET, localConfig.clientSecret);
						} else if (incoming.clearClientSecret) {
							await host.secrets.delete?.(SECRET_CLIENT_SECRET);
						}
					}

					await host.storage.set("config", stripSecretsFromConfig(localConfig));

					if (localConfig.botEnabled && localConfig.appId && localConfig.clientSecret) {
						await botBridge.stop().catch(() => {});
						await botBridge.start().catch(() => {});
					} else {
						await botBridge.stop().catch(() => {});
					}

					reply({ type: "save_config_done", success: true, botStatus: botBridge.getStatus() });
					break;
				}

				case "test_config": {
					const incoming = msg.config || {};
					const secrets = (await host.secrets?.getAll?.()) || {};
					const testCfg = mergeSavedSecrets(incoming, localConfig, secrets);

					if (!testCfg.appId || !testCfg.clientSecret) {
						reply({ type: "test_config_done", success: false, message: "未填入 AppID 或 ClientSecret" });
						break;
					}

					try {
						const token = await getQqAccessToken(testCfg.appId, testCfg.clientSecret).then((r) => r.accessToken);
						const apiBase = testCfg.useSandbox ? "https://sandbox.api.sgroup.qq.com" : QQ_API_BASE;
						const me = await qqApi(token, "GET", "/users/@me", null, { apiBase });
						reply({
							type: "test_config_done",
							success: true,
							message: `连接成功！已验证 QQ 机器人账号：${me.username || "QQBot"} (ID: ${me.id})`,
						});
					} catch (err) {
						reply({ type: "test_config_done", success: false, message: `连接失败: ${err.message}` });
					}
					break;
				}

				case "list_channels": {
					if (!localConfig.appId || !localConfig.clientSecret) {
						reply({ type: "list_channels_done", success: false, message: "未配置 AppID 或 ClientSecret" });
						break;
					}
					try {
						const token = await botBridge.ensureAccessToken();
						const apiBase = localConfig.useSandbox ? "https://sandbox.api.sgroup.qq.com" : QQ_API_BASE;
						const guilds = await qqApi(token, "GET", "/users/@me/guilds", null, { apiBase });
						const result = [];
						if (Array.isArray(guilds)) {
							for (const g of guilds) {
								const channels = await qqApi(token, "GET", `/guilds/${g.id}/channels`, null, { apiBase }).catch(
									() => [],
								);
								result.push({
									guildId: g.id,
									guildName: g.name,
									channels: Array.isArray(channels)
										? channels.map((c) => ({
												id: c.id,
												name: c.name,
												type: c.type,
											}))
										: [],
								});
							}
						}
						reply({ type: "list_channels_done", success: true, guilds: result });
					} catch (err) {
						reply({ type: "list_channels_done", success: false, message: err?.message || String(err) });
					}
					break;
				}

				case "send_message": {
					const channelId = msg.channelId?.trim() || localConfig.defaultChannelId?.trim();
					const openid = String(msg.openid ?? "").trim();
					const openidType = msg.openidType === "group" ? "group" : "user";
					const mediaSpec = String(msg.media ?? "").trim();
					if (!channelId && !openid) throw new Error("channelId is required.");
					if (!localConfig.appId || !localConfig.clientSecret) {
						throw new Error("QQBot AppID or ClientSecret is not configured.");
					}
					if (mediaSpec) {
						const workspace = String(localConfig.workspace || host.cwd || "").trim();
						const media = resolveMediaSpec(mediaSpec, workspace);
						const res = await sendMediaToTarget({
							cfg: localConfig,
							target: {
								channelId: openid ? "" : channelId,
								userOpenid: openid && openidType === "user" ? openid : "",
								groupOpenid: openid && openidType === "group" ? openid : "",
							},
							media,
							content: msg.text || "",
						});
						reply({ type: "send_done", success: true, res });
						break;
					}
					if (!channelId) throw new Error("发纯文本需要子频道 Channel ID（单聊/群聊目前只支持富媒体）");
					const token = await botBridge.ensureAccessToken();
					const apiBase = localConfig.useSandbox ? "https://sandbox.api.sgroup.qq.com" : QQ_API_BASE;
					const res = await qqApi(
						token,
						"POST",
						`/channels/${channelId}/messages`,
						{
							content: msg.text || "",
						},
						{ apiBase },
					);
					reply({ type: "send_done", success: true, res });
					break;
				}

				case "qr_connect_start": {
					if (localConfig.appId && localConfig.clientSecret) {
						reply({
							type: "qr_connect_state",
							success: false,
							message: "已配置机器人凭证；如需换绑，请先清空 AppID / ClientSecret",
							...qrConnector.getState(),
						});
						break;
					}
					const state = await qrConnector.start({ source: "pi-web-ui" });
					reply({
						type: "qr_connect_state",
						success: state.status === "waiting" || state.status === "starting" || state.status === "success",
						message: state.error || "",
						...state,
					});
					break;
				}

				case "qr_connect_cancel": {
					reply({ type: "qr_connect_state", success: true, ...qrConnector.cancel() });
					break;
				}

				case "start_bot": {
					localConfig.botEnabled = true;
					await host.storage.set("config", stripSecretsFromConfig(localConfig));
					// force：即使处于 error / 退避等待中也立即重试（旧行为被 running 挡住，点了没反应）。
					await botBridge.start({ force: true });
					reply({ type: "bot_status", success: true, status: botBridge.getStatus() });
					break;
				}

				case "stop_bot": {
					localConfig.botEnabled = false;
					await host.storage.set("config", stripSecretsFromConfig(localConfig));
					await botBridge.stop();
					reply({ type: "bot_status", success: true, status: botBridge.getStatus() });
					break;
				}

				default:
					reply({ type: "error", success: false, message: `Unknown message type: ${msg.type}` });
					break;
			}
		} catch (err) {
			reply({ type: "error", success: false, message: err?.message || String(err) });
		}
	});

	return async () => {
		try {
			offDelivery?.();
		} catch {}
		qrConnector.dispose();
		await botBridge.stop().catch(() => {});
	};
}
