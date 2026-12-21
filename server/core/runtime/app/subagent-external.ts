/**
 * 跨引擎子代理桥（宿主注入）：别的引擎（codex/dsh/…）的会话挂在 pi 对话下当子代理时，
 * 状态/操作都经这里现查。跨引擎的登记表、快照适配、wait/stop/steer 桥接都收在本模块，
 * 不把运行时装配文件撑过 600 行。
 */
import type { SubagentSnapshot, SubagentSteerReceipt } from "../subagents.js";
import type { SubagentSpawnSpec } from "../domains/subagents/host.js";
import type { SubagentRegistry } from "../domains/subagents/registry.js";
import type { ClientRuntime } from "./client-runtime.js";

export interface ExternalSubagentBridge {
	engineIds?: readonly string[];
	spawn: (input: {
		engine: string;
		clientId: string;
		parentId: string;
		cwd: string;
		prompt: string;
		type?: string;
		templateName?: string;
		model?: string;
		thinking?: string;
		notifyOnDone?: boolean | "manual";
		persist?: boolean;
		title?: string;
	}) => Promise<{ convId?: string } | undefined>;
	get(
		id: string,
		clientId?: string,
	): SubagentSnapshot | { convId: string; detached: true; parentId?: undefined } | undefined;
	steer?(
		id: string,
		message: string,
		clientId?: string,
	): Promise<{ state?: string } | undefined> | { state?: string } | undefined;
	stop?(id: string, clientId?: string): Promise<void> | void;
	wait?(
		ids: string[],
		opts: { timeoutMs: number; signal?: AbortSignal },
		clientId?: string,
	):
		| Promise<{ reason: "settled" | "timeout" | "aborted" } | "settled" | "timeout" | "aborted">
		| { reason: "settled" | "timeout" | "aborted" }
		| "settled"
		| "timeout"
		| "aborted";
	parentIds?(): Iterable<string>;
}

interface ExternalRunMeta {
	parentId: string;
	type?: string;
	title?: string;
	prompt?: string;
}

export interface ExternalSubagentSupport {
	snapshot(id: string): SubagentSnapshot | undefined;
	appendSnapshots(list: SubagentSnapshot[]): void;
	spawnForEngine(spec: SubagentSpawnSpec, engine: string, parentId: string): Promise<string>;
	handles(id: string): boolean;
	stop(id: string): Promise<void>;
	steer(id: string, message: string): Promise<SubagentSteerReceipt | undefined>;
	parentIds(): Set<string>;
	wrapRegistry<T extends SubagentRegistry>(registry: T): T;
}

export function createExternalSubagentSupport(input: {
	runtime: ClientRuntime;
	bridge: ExternalSubagentBridge | undefined;
}): ExternalSubagentSupport {
	const { runtime, bridge } = input;
	// 这些子代理不在 pi 注册表里：状态从宿主桥现查；这里只保留登记表 + 快照适配。
	const externalRuns = new Map<string, ExternalRunMeta>();

	const snapshot = (id: string): SubagentSnapshot | undefined => {
		let meta = externalRuns.get(id);
		let snap: SubagentSnapshot | { convId: string; detached: true; parentId?: undefined } | undefined;
		try {
			snap = bridge?.get?.(id, runtime.clientId);
		} catch {
			snap = undefined;
		}
		// 脱离父子关系后通用引擎的会话仍在、但已经没有父边：不能再当子代理列给父对话。
		if (snap && "detached" in snap) {
			externalRuns.delete(id);
			return undefined;
		}
		if (!meta) {
			// 重启后 externalRuns 清空：宿主桥还能查到子代理快照（已落盘的跨引擎子会话）就照常认它。
			if (!snap) return undefined;
			meta = { parentId: snap.parentId ?? "", type: snap.type, title: snap.title, prompt: snap.prompt };
		}
		if (snap) return { ...snap, parentId: snap.parentId ?? meta.parentId };
		return {
			convId: id,
			type: meta.type ?? "general",
			title: meta.title ?? id,
			prompt: meta.prompt ?? "",
			state: "done",
			streaming: false,
			messageCount: 0,
			output: "",
			parentId: meta.parentId,
			persisted: false,
		};
	};

	const handles = (id: string): boolean => {
		if (externalRuns.has(id)) return true;
		try {
			return Boolean(bridge?.get?.(id, runtime.clientId));
		} catch {
			return false;
		}
	};

	const appendSnapshots = (list: SubagentSnapshot[]): void => {
		const seen = new Set(list.map((s) => s.convId));
		for (const id of externalRuns.keys()) {
			if (seen.has(id)) continue;
			const snap = snapshot(id);
			if (snap) list.push(snap);
		}
	};

	const spawnForEngine = async (spec: SubagentSpawnSpec, engine: string, parentId: string): Promise<string> => {
		if (!bridge || typeof bridge.spawn !== "function")
			throw new Error("跨引擎子代理不可用：宿主没有接上 externalSubagents 桥");
		const parentConv = runtime.registry.get(parentId);
		const titleLine = (spec.prompt.split("\n")[0] ?? "").trim().slice(0, 40) || spec.prompt.slice(0, 40);
		const res = await bridge.spawn({
			engine,
			clientId: runtime.clientId,
			parentId,
			cwd: spec.cwd ?? parentConv?.meta.cwd ?? runtime.cwd,
			prompt: spec.prompt,
			type: spec.type,
			...(spec.templateName ? { templateName: spec.templateName } : {}),
			...(spec.model ? { model: spec.model } : {}),
			...(spec.thinking ? { thinking: spec.thinking } : {}),
			...(spec.notifyOnDone !== undefined ? { notifyOnDone: spec.notifyOnDone } : {}),
			// 跨引擎子代理默认持久（落历史、不标临时对话）；显式 persist:false 才是一次性。
			persist: spec.persist !== false,
			title: titleLine,
		});
		const xconvId = res?.convId;
		if (!xconvId) throw new Error(`跨引擎子代理启动失败（${engine} 引擎没有返回会话 id）`);
		externalRuns.set(xconvId, { parentId, type: spec.type, title: titleLine, prompt: spec.prompt });
		return xconvId;
	};

	const stop = async (id: string): Promise<void> => {
		try {
			await bridge?.stop?.(id, runtime.clientId);
		} catch {}
	};

	const steer = async (id: string, message: string): Promise<SubagentSteerReceipt | undefined> => {
		if (!handles(id)) return undefined;
		try {
			const res = await bridge?.steer?.(id, message, runtime.clientId);
			const state = res?.state;
			return {
				state:
					state === "delivered" || state === "queued" || state === "restarted" || state === "missed"
						? state
						: ("queued" as const),
			};
		} catch {
			return { state: "missed" };
		}
	};

	const parentIds = (): Set<string> => {
		const out = new Set<string>();
		for (const [id, meta] of externalRuns) {
			let alive = true;
			try {
				alive = Boolean(bridge?.get?.(id));
			} catch {
				alive = false;
			}
			if (alive && meta.parentId) out.add(meta.parentId);
		}
		// 重启后 externalRuns 是空的：从宿主桥现查「父不在本引擎的通用引擎子代理会话」补上。
		try {
			for (const id of bridge?.parentIds?.() ?? []) out.add(id);
		} catch {}
		return out;
	};

	const wrapRegistry = <T extends SubagentRegistry>(registry: T): T => {
		// 等待面：本地 run 走注册表，跨引擎 run 走宿主桥（事件驱动唤醒）；谁先变就回谁。
		const wrapped = Object.create(registry) as T;
		wrapped.waitForSettle = (async (ids: string[], opts: { timeoutMs: number; signal?: AbortSignal }) => {
			const localIds = ids.filter((id) => !externalRuns.has(id));
			const remoteIds = ids.filter((id) => externalRuns.has(id));
			if (remoteIds.length === 0) return registry.waitForSettle(ids, opts);
			const waits: Promise<{ reason: "settled" | "timeout" | "aborted" }>[] = [];
			if (localIds.length > 0) waits.push(registry.waitForSettle(localIds, opts));
			if (bridge && typeof bridge.wait === "function") {
				waits.push(
					Promise.resolve(bridge.wait(remoteIds, opts, runtime.clientId)).then((r) =>
						typeof r === "string" ? { reason: r } : r,
					),
				);
			}
			if (waits.length === 0) return registry.waitForSettle(localIds, opts);
			return Promise.race(waits);
		}) as T["waitForSettle"];
		return wrapped;
	};

	return { snapshot, appendSnapshots, spawnForEngine, handles, stop, steer, parentIds, wrapRegistry };
}
