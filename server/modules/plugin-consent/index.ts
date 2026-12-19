/**
 * 插件授权 / 权限 / DOM 同意三类人工确认的状态机：挂到 PluginManager 的
 * pathAccessRequester、permissionRequester 与 grants 回调上，并向所有客户端广播。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。
 */
import { randomUUID } from "node:crypto";
import { WebSocket, type WebSocketServer } from "ws";
import type { ServerLang } from "../../i18n.js";
import type { PluginManager } from "../../plugins.js";
import { confirmPluginInstall } from "../../plugin-installer.js";

export interface PluginConsentDeps {
	pluginMgr: PluginManager;
	wss: WebSocketServer;
	cwd: string;
}

export interface PendingPathRequest {
	resolve: (ok: boolean) => void;
	timer: ReturnType<typeof setTimeout>;
	recipients: Set<string>;
}

export interface PendingPermissionRequest {
	resolve: (ans: { ok: boolean; remember: boolean }) => void;
	timer: ReturnType<typeof setTimeout>;
	recipients: Set<string>;
}

export interface PendingDomConsent {
	id: string;
	pluginId: string;
	recipients: Set<string>;
	timer: ReturnType<typeof setTimeout>;
}

export function createPluginConsentState(deps: PluginConsentDeps): {
	reloadPluginsAndPush: (lang?: () => ServerLang) => Promise<void>;
	pendingPathRequests: Map<string, PendingPathRequest>;
	pendingPermissionRequests: Map<string, PendingPermissionRequest>;
	pendingDomConsents: Map<string, PendingDomConsent>;
	findDomConsentById: (id: string) => PendingDomConsent | undefined;
	pushPluginGrants: () => void;
	pushPluginPermissions: () => void;
	confirmPluginInstallHelper: (items: Array<{ id: string; source: string }>) => Promise<boolean>;
} {
	const { pluginMgr, wss, cwd } = deps;

	const reloadPluginsAndPush = async (lang?: () => ServerLang): Promise<void> => {
		await pluginMgr.reload(lang);
		await pluginMgr.pushToAll();
		await pluginMgr.pushCatalog();
	};

	const pendingPathRequests = new Map<string, PendingPathRequest>();
	const pushPluginGrants = (): void => {
		const grants = pluginMgr.grants.list();
		const payload = JSON.stringify({ type: "plugin_grants", grants });
		for (const client of wss.clients) {
			if (client.readyState === WebSocket.OPEN) {
				try {
					client.send(payload);
				} catch {}
			}
		}
	};
	pluginMgr.pathAccessRequester = (pluginId, dir, reason) =>
		new Promise<boolean>((resolve) => {
			const id = randomUUID();
			const timer = setTimeout(() => {
				pendingPathRequests.delete(id);
				resolve(false);
			}, 120_000);
			const recipients = new Set(pluginMgr.onlineClientIds());
			pendingPathRequests.set(id, { resolve, timer, recipients });
			const payload = JSON.stringify({
				type: "plugin_path_request",
				id,
				pluginId,
				path: dir,
				...(reason ? { reason } : {}),
				cwd,
			});
			for (const client of wss.clients) {
				if (client.readyState === WebSocket.OPEN) {
					try {
						client.send(payload);
					} catch {}
				}
			}
		});

	pluginMgr.onGrantsChanged = () => pushPluginGrants();

	const pendingPermissionRequests = new Map<string, PendingPermissionRequest>();
	const pushPluginPermissions = (): void => {
		const payload = JSON.stringify({ type: "plugin_permissions", grants: pluginMgr.permGrants.list() });
		for (const client of wss.clients) {
			if (client.readyState === WebSocket.OPEN) {
				try {
					client.send(payload);
				} catch {}
			}
		}
	};
	pluginMgr.permissionRequester = (pluginId, req) =>
		new Promise<{ ok: boolean; remember: boolean }>((resolve) => {
			const id = randomUUID();
			const resolved = JSON.stringify({ type: "plugin_permission_resolved", id });
			const timer = setTimeout(() => {
				pendingPermissionRequests.delete(id);
				for (const client of wss.clients) {
					if (client.readyState === WebSocket.OPEN) {
						try {
							client.send(resolved);
						} catch {}
					}
				}
				resolve({ ok: false, remember: false });
			}, 120_000);
			const recipients = new Set(pluginMgr.onlineClientIds());
			pendingPermissionRequests.set(id, { resolve, timer, recipients });
			const ask = JSON.stringify({
				type: "plugin_permission_request",
				id,
				pluginId,
				family: req.family,
				...(req.hosts ? { hosts: req.hosts } : {}),
				...(req.models ? { models: req.models } : {}),
				...(req.reason ? { reason: req.reason } : {}),
				...(req.reasonEn ? { reasonEn: req.reasonEn } : {}),
			});
			for (const client of wss.clients) {
				if (client.readyState === WebSocket.OPEN) {
					try {
						client.send(ask);
					} catch {}
				}
			}
		});
	pluginMgr.onPermGrantsChanged = () => pushPluginPermissions();

	const pendingDomConsents = new Map<string, PendingDomConsent>();
	const findDomConsentById = (id: string): PendingDomConsent | undefined => {
		for (const p of pendingDomConsents.values()) if (p.id === id) return p;
		return undefined;
	};

	const confirmPluginInstallHelper = async (items: Array<{ id: string; source: string }>): Promise<boolean> => {
		return confirmPluginInstall(items, {
			permGrants: pluginMgr.permGrants,
			permissionRequester: pluginMgr.permissionRequester,
			onGrantsChanged: pushPluginPermissions,
		});
	};

	return {
		reloadPluginsAndPush,
		pendingPathRequests,
		pendingPermissionRequests,
		pendingDomConsents,
		findDomConsentById,
		pushPluginGrants,
		pushPluginPermissions,
		confirmPluginInstallHelper,
	};
}
