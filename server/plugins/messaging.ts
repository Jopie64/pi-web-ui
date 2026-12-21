/** 插件消息通道：发送者登记、消息/日志下行、通知广播与状态推送去重；只依赖 PluginManager 的最小视图。 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerMessage, UiPluginInfo } from "../../shared/protocol.js";
import { writeJsonAtomic } from "../atomic-file.js";
import { type PluginLogEntry, type PluginLogsWireDown, isPluginLogsRequest } from "../plugin-logs.js";
import { ID_RE } from "../plugin-ui.js";
import type { Sender } from "./contracts.js";

export const MESSAGE_TIMEOUT_MS = 30_000;
/** 消息通道所需的 PluginManager 视图。 */
export interface PluginMessagingHost {
	readonly senders: Set<Sender>;
	readonly lastPluginData: WeakMap<Sender, Map<string, string>>;
	readonly messageHandlers: Map<string, Set<(payload: unknown, from?: string) => void>>;
	readonly epochCounter: number;
	scan: () => Promise<UiPluginInfo[]>;
	deliverAll: (msg: ServerMessage) => void;
	clearPluginLogs: (pluginId: string) => void;
	getPluginLogs: (pluginId: string) => PluginLogEntry[];
	pushToAll(): Promise<void>;
	notifyAll(level: "info" | "warning" | "error", text: string, textEn?: string): void;
}
export function addSender(
	host: PluginMessagingHost,
	send: (msg: ServerMessage) => void,
	cid: () => string | null,
): () => void {
	const s: Sender = { cid, send };
	host.senders.add(s);
	return () => host.senders.delete(s);
}
export function onlineClientIds(host: PluginMessagingHost): string[] {
	const out = new Set<string>();
	for (const s of host.senders) {
		const cid = s.cid();
		if (cid) out.add(cid);
	}
	return [...out];
}
export function handleMessage(host: PluginMessagingHost, pluginId: string, payload: unknown, from?: string): void {
	if (!ID_RE.test(pluginId)) return;
	if (isPluginLogsRequest(payload)) {
		if (!from) return;
		const cleared = payload.op === "clear";
		if (cleared) host.clearPluginLogs(pluginId);
		const down: PluginLogsWireDown = {
			__host: "logs",
			logs: host.getPluginLogs(pluginId),
			...(cleared ? { cleared: true as const } : {}),
		};
		sendTo(host, from, pluginId, down);
		return;
	}
	const handlers = host.messageHandlers.get(pluginId);
	if (!handlers) return;
	for (const h of handlers) {
		try {
			const ret = h(payload, from) as unknown;
			if (ret instanceof Promise) {
				ret.catch((err) => {
					console.error(`[plugin:${pluginId}] async message handler failed:`, err);
				});
				const timer = setTimeout(() => {
					console.error(`[plugin:${pluginId}] message handler 超时（>${MESSAGE_TIMEOUT_MS}ms），已不再等待`);
				}, MESSAGE_TIMEOUT_MS);
				void ret.finally(() => clearTimeout(timer));
			}
		} catch (err) {
			console.error(`[plugin:${pluginId}] message handler failed:`, err);
		}
	}
}
export async function maybeConsentNotice(
	host: PluginMessagingHost,
	info: UiPluginInfo,
	stateDir: string,
	perms: string[],
): Promise<void> {
	try {
		const markerFile = join(stateDir, ".pi-approved");
		const key = createHash("sha256").update(JSON.stringify(perms)).digest("hex").slice(0, 32);
		let prev = "";
		try {
			prev = JSON.parse(readFileSync(markerFile, "utf8"))?.key ?? "";
		} catch {}
		if (prev === key) return;
		const list = perms.length ? perms.join(", ") : "无";
		notifyAll(
			host,
			perms.length ? "warning" : "info",
			`插件「${info.name}」已激活（${prev ? "能力清单变更" : "首次安装"}；声明能力：${list}）——请确认来源可信`,
			`Plugin "${info.nameEn || info.name}" activated (${prev ? "capability list changed" : "first install"}; declared: ${list}) — verify the source is trusted`,
		);
		// 状态目录可能还没建（新装/刚迁移），原子写自带 mkdir；直接 writeFileSync 会 ENOENT 且每次都重报
		await writeJsonAtomic(markerFile, { v: 1, key, perms });
	} catch (err) {
		console.error(`[plugin:${info.id}] consent notice failed:`, err);
	}
}
export function broadcast(host: PluginMessagingHost, pluginId: string, payload: unknown): void {
	const message: ServerMessage = { type: "plugin_data", pluginId, payload };
	const fingerprint = pluginDataFingerprint(payload);
	for (const s of host.senders) {
		if (fingerprint === null) {
			try {
				s.send(message);
			} catch {}
			continue;
		}
		let seen = host.lastPluginData.get(s);
		if (!seen) host.lastPluginData.set(s, (seen = new Map()));
		if (seen.get(pluginId) === fingerprint) continue;
		try {
			s.send(message);
		} catch {
			continue;
		}
		seen.set(pluginId, fingerprint);
		// 插件数量多但活跃的少：只保留最近推过的几个，别让「每连接 × 每插件」无限长。
		if (seen.size > PLUGIN_DATA_DEDUPE_TRACKED) {
			const oldest = seen.keys().next().value;
			if (oldest !== undefined && oldest !== pluginId) seen.delete(oldest);
		}
	}
}
export function notifyAll(
	host: PluginMessagingHost,
	level: "info" | "warning" | "error",
	text: string,
	textEn?: string,
): void {
	host.deliverAll({ type: "notice", level, text, textEn });
}
export function sendTo(host: PluginMessagingHost, clientId: string, pluginId: string, payload: unknown): void {
	for (const s of host.senders) {
		if (s.cid() !== clientId) continue;
		try {
			s.send({ type: "plugin_data", pluginId, payload });
		} catch {}
	}
}
export async function pushToAll(host: PluginMessagingHost): Promise<void> {
	const list = await host.scan();
	host.deliverAll({ type: "plugins", plugins: list, epoch: host.epochCounter });
}
const PLUGIN_DATA_DEDUPE_MAX_BYTES = 8 * 1024 * 1024;
const PLUGIN_DATA_HASH_THRESHOLD = 4096;
export const PLUGIN_DATA_DEDUPE_TRACKED = 64;
/** 状态推送的内容指纹；`null` = 不参与抑制（循环引用 / 过大）：短载荷存序列化结果，大载荷存 SHA-256 摘要。 */
export function pluginDataFingerprint(payload: unknown): string | null {
	try {
		const json = JSON.stringify(payload) ?? "";
		if (json.length > PLUGIN_DATA_DEDUPE_MAX_BYTES) return null;
		if (json.length > PLUGIN_DATA_HASH_THRESHOLD) {
			return `h:${createHash("sha256").update(json).digest("hex")}`;
		}
		return json;
	} catch {
		return null;
	}
}
