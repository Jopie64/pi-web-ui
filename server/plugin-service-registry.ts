/**
 * 插件服务与代理注册表：provide/on 的生命周期、代理前缀占用与查找。
 * 从 server/plugins.ts 拆出；三张表仍归 PluginManager（端口 PluginServiceRegistryHost）。
 */
import { matchProxyPrefix, normalizeProxyPrefix, normalizeProxyTarget } from "./plugin-proxy.js";

export interface PluginServiceRegistryHost {
	proxyRoutes(): Map<string, { pluginId: string; host: string; port: number }>;
	pluginServices(): Map<string, { pluginId: string; service: unknown }>;
	serviceListeners(): Map<string, Set<(service: unknown | undefined) => void>>;
}

const SERVICE_NAME_RE = /^[A-Za-z0-9_.-]+$/;

export function registerPluginProxy(
	host: PluginServiceRegistryHost,
	pluginId: string,
	prefix: string,
	target: unknown,
): string | null {
	const p = normalizeProxyPrefix(prefix);
	const t = normalizeProxyTarget(target);
	if (!p || !t) return null;
	const taken = host.proxyRoutes().get(p);
	if (taken && taken.pluginId !== pluginId) return null;
	host.proxyRoutes().set(p, { pluginId, host: t.host, port: t.port });
	return p;
}

export function unregisterPluginProxy(host: PluginServiceRegistryHost, pluginId: string, prefix: string): boolean {
	const p = normalizeProxyPrefix(prefix);
	if (!p) return false;
	if (host.proxyRoutes().get(p)?.pluginId !== pluginId) return false;
	return host.proxyRoutes().delete(p);
}

export function providePluginService(
	host: PluginServiceRegistryHost,
	pluginId: string,
	name: string,
	service: unknown,
): () => void {
	const trimmed = String(name ?? "").trim();
	if (!trimmed || !SERVICE_NAME_RE.test(trimmed) || trimmed.length > 64) {
		throw new Error(`provide: 非法服务名 "${name}"（需由字母、数字、下划线、点或短横线组成，1-64 字符）`);
	}
	const existing = host.pluginServices().get(trimmed);
	if (existing && existing.pluginId !== pluginId) {
		throw new Error(`provide: 服务 "${trimmed}" 已由插件 "${existing.pluginId}" 注册`);
	}
	host.pluginServices().set(trimmed, { pluginId, service });
	const listeners = host.serviceListeners().get(trimmed);
	if (listeners) {
		for (const fn of listeners) {
			try {
				fn(service);
			} catch (err) {
				console.error(`[plugin:${pluginId}] service listener failed for "${trimmed}":`, err);
			}
		}
	}
	let revoked = false;
	return () => {
		if (revoked) return;
		revoked = true;
		const current = host.pluginServices().get(trimmed);
		if (current && current.pluginId === pluginId) {
			host.pluginServices().delete(trimmed);
			const currentListeners = host.serviceListeners().get(trimmed);
			if (currentListeners) {
				for (const fn of currentListeners) {
					try {
						fn(undefined);
					} catch (err) {
						console.error(`[plugin:${pluginId}] service revoked listener failed for "${trimmed}":`, err);
					}
				}
			}
		}
	};
}

export function getPluginService<T>(host: PluginServiceRegistryHost, name: string): T | undefined {
	const trimmed = String(name ?? "").trim();
	return host.pluginServices().get(trimmed)?.service as T | undefined;
}

export function hasPluginService(host: PluginServiceRegistryHost, name: string): boolean {
	const trimmed = String(name ?? "").trim();
	return host.pluginServices().has(trimmed);
}

export function listPluginServices(host: PluginServiceRegistryHost): Array<{ name: string; pluginId: string }> {
	const res: Array<{ name: string; pluginId: string }> = [];
	for (const [name, entry] of host.pluginServices().entries()) {
		res.push({ name, pluginId: entry.pluginId });
	}
	return res;
}

export function onPluginService<T>(
	host: PluginServiceRegistryHost,
	name: string,
	handler: (service: T | undefined) => void,
): () => void {
	const trimmed = String(name ?? "").trim();
	if (!trimmed || typeof handler !== "function") return () => {};
	let set = host.serviceListeners().get(trimmed);
	if (!set) {
		set = new Set();
		host.serviceListeners().set(trimmed, set);
	}
	set.add(handler as (service: unknown | undefined) => void);
	const current = host.pluginServices().get(trimmed);
	if (current !== undefined) {
		try {
			handler(current.service as T);
		} catch (err) {
			console.error(`[service:${trimmed}] initial onService handler failed:`, err);
		}
	}
	return () => {
		set?.delete(handler as (service: unknown | undefined) => void);
		if (set && set.size === 0) {
			host.serviceListeners().delete(trimmed);
		}
	};
}

export function findPluginProxy(
	host: PluginServiceRegistryHost,
	path: string,
): { prefix: string; pluginId: string; host: string; port: number } | undefined {
	const p = matchProxyPrefix(String(path ?? "").toLowerCase(), host.proxyRoutes().keys());
	if (!p) return undefined;
	const hit = host.proxyRoutes().get(p);
	if (!hit) return undefined;
	return { prefix: p, ...hit };
}
