/** 插件投递账本：入站 inbox 与出站 delivery 三元组的获取、聚合统计；只依赖存储层。 */
import { DeliveryQueue } from "../plugin-delivery.js";
import { PluginInbox } from "../plugin-inbox.js";
import { PluginLedgerStore } from "../plugin-ledger.js";

/** 单个插件的账本三元组：同一份存储同时承载入站与出站。 */
export interface PluginDeliveryEntry {
	ledger: PluginLedgerStore;
	inbox: PluginInbox;
	delivery: DeliveryQueue;
}
/** 存储层需要的最小宿主视图（由入口装配）。 */
export interface PluginDeliveryHost {
	readonly dataDir: string;
	readonly ledgers: Map<string, PluginDeliveryEntry>;
	readonly inboxes: Map<string, PluginInbox>;
}
export function ledgerFor(host: PluginDeliveryHost, pluginId: string): PluginDeliveryEntry {
	const id = String(pluginId ?? "plugin").replace(/[^A-Za-z0-9_-]/g, "") || "plugin";
	const existing = host.ledgers.get(id);
	if (existing) return existing;
	const ledger = new PluginLedgerStore({ dataDir: host.dataDir, pluginId: id });
	const inbox = new PluginInbox({ dataDir: host.dataDir, pluginId: id, ledger });
	const delivery = new DeliveryQueue({ ledger });
	// 出站重试必须有后台 pump，否则入队的消息永远不会再发。
	delivery.start();
	const entry = { ledger, inbox, delivery };
	host.ledgers.set(id, entry);
	host.inboxes.set(id, inbox);
	return entry;
}
export function inboxFor(host: PluginDeliveryHost, pluginId: string): PluginInbox {
	return ledgerFor(host, pluginId).inbox;
}
export function deliveryFor(host: PluginDeliveryHost, pluginId: string): DeliveryQueue {
	return ledgerFor(host, pluginId).delivery;
}
/** 所有渠道的出站人数聚合（供 /api/health）。 */
export function deliveryStats(host: PluginDeliveryHost): {
	plugins: Record<string, { queued: number; due: number; dead: number; done: number; inboxDead: number }>;
	totalQueued: number;
	totalDead: number;
} {
	const plugins: Record<string, { queued: number; due: number; dead: number; done: number; inboxDead: number }> = {};
	let totalQueued = 0;
	let totalDead = 0;
	for (const [id, entry] of host.ledgers) {
		const out = entry.delivery.stats();
		const inboxDead = entry.inbox.dead().length;
		plugins[id] = { ...out, inboxDead };
		totalQueued += out.queued;
		totalDead += out.dead + inboxDead;
	}
	return { plugins, totalQueued, totalDead };
}
