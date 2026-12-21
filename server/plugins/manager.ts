import type { Request, Response } from "express";
import { handlePluginHttp, savePluginSettings } from "./http-serving.js";
import { deliveryFor, deliveryStats, inboxFor } from "./manager-delivery.js";
import {
	alwaysOnSnapshot,
	dispose,
	ensureAlwaysOnLoaded,
	ensureLoaded,
	flushPersistence,
	rescanAlwaysOn,
} from "./lifecycle.js";
import {
	agentToolsSnapshot,
	backgroundTasks,
	deliverAll,
	emitClientModelChanged,
	emitConversationChanged,
	emitRunEvent,
	emitStats,
	emitStreaming,
	ensurePanelSweep,
	findCommand,
	getActiveConversation,
	getAgentTools,
	getAgentToolsGrouped,
	isInsideWorkspace,
	listCommands,
	panelGroups,
	schedulePanelPush,
	stopBackgroundTask,
	uiOf,
} from "./events.js";
import {
	type PluginAgentTool,
	type PluginCommandDef,
	type PluginLoadScope,
	type PluginToolEvent,
	type PluginRunEvent,
	type PluginConversationQuery,
	type PluginConversationSnapshot,
} from "./contracts.js";
import { appendPluginLog, clearPluginLogs, getPluginLogs } from "./plugin-diagnostics.js";
import { addSender, broadcast, handleMessage, notifyAll, onlineClientIds, pushToAll, sendTo } from "./messaging.js";
import {
	type UiPluginInfo,
	type UiPluginUi,
	type BgServer,
	type UiPluginCatalogEntry,
	type ServerMessage,
	type PluginStats,
	type PluginPanelGroup,
	type UiPluginAgentTool,
} from "../../shared/protocol.js";
import { type PluginLogEntry, type PluginLogLevel } from "../plugin-logs.js";
import { join } from "node:path";
import { type ServerLang, pick } from "../i18n.js";
import { ID_RE } from "../plugin-ui.js";
import { readCatalog, type CatalogAddInput, addCustomEntry, removeCustomEntry } from "../plugin-catalog.js";
import { type ToolPreRequest, type ToolPostRequest } from "../plugin-tool-guard.js";
import {
	evaluatePluginToolPre,
	evaluatePluginToolPost,
	pluginGuardDenialText,
	type ToolGuardDenialVerdict,
	type ToolGuardVerdict,
} from "../plugin-tool-guards.js";
import { PluginInbox } from "../plugin-inbox.js";
import { DeliveryQueue } from "../plugin-delivery.js";
import { createManagerHost, type PluginManagerHost } from "./manager-host.js";
import { PluginManagerState } from "./manager-state.js";

export class PluginManager extends PluginManagerState {
	listCommands(): PluginCommandDef[] {
		return listCommands(this.managerHost());
	}
	findCommand(name: string): { def: PluginCommandDef; pluginId: string } | null {
		return findCommand(this.managerHost(), name);
	}
	bgTasks(): BgServer[] {
		return backgroundTasks(this.managerHost());
	}
	stopPluginBgTask(taskId: string): boolean {
		return stopBackgroundTask(this.managerHost(), taskId);
	}
	savePluginSettings(pluginId: string, values: Record<string, unknown>, lang?: () => ServerLang): { error?: string } {
		return savePluginSettings(this.managerHost(), pluginId, values, lang);
	}
	get epoch(): number {
		return this.epochCounter;
	}
	get customCatalogPath(): string {
		return join(this.dataDir, "plugin-catalog.json");
	}
	get communityCatalogPath(): string {
		return join(this.dataDir, "community-catalog.json");
	}
	catalog(): UiPluginCatalogEntry[] {
		return this.builtinCatalogPath
			? readCatalog(this.builtinCatalogPath, this.customCatalogPath, this.communityCatalogPath)
			: [];
	}
	get catalogEpochValue(): number {
		return this.catalogEpoch;
	}
	async pushCatalog(): Promise<void> {
		deliverAll(this.managerHost(), { type: "plugin_catalog", entries: this.catalog(), epoch: this.catalogEpoch });
	}
	async pushPermissions(): Promise<void> {
		deliverAll(this.managerHost(), { type: "plugin_permissions", grants: this.permGrants.list() });
	}
	addCatalogEntry(input: CatalogAddInput, lang?: () => ServerLang): { error?: string } {
		try {
			addCustomEntry(this.customCatalogPath, input, lang);
			this.catalogEpoch += 1;
			void this.pushCatalog();
			return {};
		} catch (err) {
			return { error: (err as Error).message };
		}
	}
	removeCatalogEntry(id: string, lang?: () => ServerLang): { error?: string } {
		const l = lang?.() ?? "en";
		try {
			const ok = removeCustomEntry(this.customCatalogPath, id);
			if (!ok)
				return {
					error: pick(
						l,
						"未找到该条目，或它是内置/社区条目（不可移除）",
						"Entry not found, or it is a built-in/community entry (cannot be removed)",
						"plugins.catalog.entry.cannot.remove",
					),
				};
			this.catalogEpoch += 1;
			void this.pushCatalog();
			return {};
		} catch (err) {
			return { error: (err as Error).message };
		}
	}
	addSender(send: (msg: ServerMessage) => void, cid: () => string | null): () => void {
		return addSender(this.managerHost(), send, cid);
	}
	onlineClientIds(): string[] {
		return onlineClientIds(this.managerHost());
	}
	handleMessage(pluginId: string, payload: unknown, from?: string): void {
		handleMessage(this.managerHost(), pluginId, payload, from);
	}
	handleHttp(
		pluginId: string,
		method: string,
		pathIn: string,
		req: Request,
		res: Response,
		workspace?: { cwd: string; roots?: readonly string[] },
	): void {
		handlePluginHttp(this, pluginId, method, pathIn, req, res, workspace);
	}
	broadcast(pluginId: string, payload: unknown): void {
		broadcast(this.managerHost(), pluginId, payload);
	}
	notifyAll(level: "info" | "warning" | "error", text: string, textEn?: string): void {
		notifyAll(this.managerHost(), level, text, textEn);
	}
	sendTo(clientId: string, pluginId: string, payload: unknown): void {
		sendTo(this.managerHost(), clientId, pluginId, payload);
	}
	async pushToAll(): Promise<void> {
		await pushToAll(this.managerHost());
	}
	isDomBundleBlocked(pluginId: string): boolean {
		if (!this.domWants.get(pluginId)) return false;
		return !this.domConsentStore.has(pluginId);
	}
	isDomPlugin(pluginId: string): boolean {
		return this.domWants.get(pluginId) === true;
	}
	async setDomConsent(pluginId: string, granted: boolean): Promise<{ changed: boolean; error?: string }> {
		const id = String(pluginId ?? "").trim();
		if (!ID_RE.test(id)) return { changed: false, error: "非法插件 id" };
		if (!this.domWants.get(id)) return { changed: false, error: "该插件未声明 dom 能力，无需授权" };
		const changed = await this.domConsentStore.set(id, granted);
		if (!changed) return { changed: false };
		this.epochCounter += 1;
		void this.pushToAll().catch(() => {});
		return { changed: true };
	}
	reload(lang?: () => ServerLang): Promise<UiPluginInfo[]> {
		if (this.reloading) return this.reloading;
		void this.dispose();
		this.epochCounter += 1;
		const generation = this.lifecycleGeneration;
		const pending = this.ensureLoaded(lang)
			.then((list) => {
				if (generation !== this.lifecycleGeneration) return [];
				for (const s of this.senders) {
					const cid = s.cid();
					if (cid) this.notifyAttach(cid);
				}
				return list;
			})
			.finally(() => {
				if (this.reloading === pending) this.reloading = undefined;
			});
		this.reloading = pending;
		return pending;
	}
	notifyAttach(clientId: string): void {
		for (const [id, p] of this.loaded) {
			for (const h of p.attachHandlers) {
				try {
					h(clientId);
				} catch (err) {
					console.error(`[plugin:${id}] onAttach handler failed:`, err);
				}
			}
		}
	}
	emitToolEvent(ev: PluginToolEvent): void {
		for (const p of this.loaded.values()) {
			for (const h of p.toolHandlers) {
				try {
					h(ev);
				} catch (err) {
					console.error(`[plugin:${p.info.id}] tool-event handler failed:`, err);
				}
			}
		}
	}
	async evaluateToolPre(
		req: ToolPreRequest,
		lang: string = "en",
	): Promise<{ verdict: ToolGuardVerdict; pluginId?: string }> {
		return evaluatePluginToolPre(this.managerHost(), req, lang);
	}
	async evaluateToolPost(
		req: ToolPostRequest,
		lang: string = "en",
	): Promise<{ content?: Array<{ type: string; text?: string }>; pluginIds: string[] } | undefined> {
		return evaluatePluginToolPost(this.managerHost(), req, lang);
	}
	guardDenialText(verdict: ToolGuardDenialVerdict, pluginId: string, lang: string = "en"): string {
		return pluginGuardDenialText(verdict, pluginId, lang);
	}
	emitStats(s: PluginStats): void {
		emitStats(this.managerHost(), s);
	}
	emitStreaming(ev: { conversationId?: string; delta: string }): void {
		emitStreaming(this.managerHost(), ev);
	}
	getActiveConversation(options?: PluginConversationQuery): PluginConversationSnapshot | null {
		return getActiveConversation(this.managerHost(), options);
	}
	emitClientModelChanged(snap: PluginConversationSnapshot): void {
		emitClientModelChanged(this.managerHost(), snap);
	}
	emitConversationChanged(): void {
		emitConversationChanged(this.managerHost());
	}
	emitRunEvent(ev: PluginRunEvent): void {
		emitRunEvent(this.managerHost(), ev);
	}
	agentToolsSnapshot(pluginId: string): UiPluginAgentTool[] {
		return agentToolsSnapshot(this.managerHost(), pluginId);
	}
	getAgentToolsGrouped(): { pluginId: string; tools: UiPluginAgentTool[] }[] {
		return getAgentToolsGrouped(this.managerHost());
	}
	getAgentTools(): PluginAgentTool[] {
		return getAgentTools(this.managerHost());
	}
	isInsideWorkspace(p: string): boolean {
		return isInsideWorkspace(this.managerHost(), p);
	}
	uiOf(pluginId: string): UiPluginUi | undefined {
		return uiOf(this.managerHost(), pluginId);
	}
	appendPluginLog(pluginId: string, level: PluginLogLevel, text: string): void {
		appendPluginLog(this.managerHost(), pluginId, level, text);
	}
	getPluginLogs(pluginId: string): PluginLogEntry[] {
		return getPluginLogs(this.managerHost(), pluginId);
	}
	clearPluginLogs(pluginId: string): void {
		clearPluginLogs(this.managerHost(), pluginId);
	}
	schedulePanelPush(): void {
		schedulePanelPush(this.managerHost());
	}
	ensurePanelSweep(): void {
		ensurePanelSweep(this.managerHost());
	}
	panelGroups(): PluginPanelGroup[] {
		return panelGroups(this.managerHost());
	}
	private managerHostCache: PluginManagerHost | undefined;
	/** 组合根唯一适配点：宿主面在 manager-host 装配并缓存，这里只负责取用。 */
	private managerHost(): PluginManagerHost {
		return (this.managerHostCache ??= createManagerHost(this, this));
	}
	async list(lang?: () => ServerLang): Promise<UiPluginInfo[]> {
		return this.managerHost().scan(lang);
	}
	ensureLoaded(lang?: () => ServerLang, opts?: { scope?: PluginLoadScope }): Promise<UiPluginInfo[]> {
		return ensureLoaded(this.managerHost(), lang, opts);
	}
	inboxFor(pluginId: string): PluginInbox {
		return inboxFor(this.managerHost(), pluginId);
	}
	deliveryFor(pluginId: string): DeliveryQueue {
		return deliveryFor(this.managerHost(), pluginId);
	}
	deliveryStats(): {
		plugins: Record<string, { queued: number; due: number; dead: number; done: number; inboxDead: number }>;
		totalQueued: number;
		totalDead: number;
	} {
		return deliveryStats(this.managerHost());
	}
	ensureAlwaysOnLoaded(lang?: () => ServerLang): Promise<UiPluginInfo[]> {
		return ensureAlwaysOnLoaded(this.managerHost(), lang);
	}
	rescanAlwaysOn(lang?: () => ServerLang): Promise<UiPluginInfo[]> {
		return rescanAlwaysOn(this.managerHost(), lang);
	}
	alwaysOnSnapshot(): { id: string; version?: string; active: boolean; error?: string; diagnostics: string[] }[] {
		return alwaysOnSnapshot(this.managerHost());
	}
	async dispose(): Promise<void> {
		await dispose(this.managerHost());
	}
	async flushPersistence(): Promise<void> {
		await flushPersistence(this.managerHost());
	}
}
