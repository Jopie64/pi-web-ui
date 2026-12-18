/**
 * Responsibility: 跨客户端操作（过户 / 看别处问卷 / 跨页作答 / 跳到问卷）的路由键是「持有者引擎」。
 * Invariants: 来源 runtime 在哪台引擎，就由哪台引擎执行；目标页的活动引擎只影响主聊天区，绝不参与找来源。
 *   持有者引擎没实现该能力、或目标页没挂载该引擎时，必须给出可分辨的结论（unsupported / target-detached），
 *   不许伪装成「会话不存在」。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { EngineService } from "../../server/engine-service.js";
import { findEngineHoldingClient, resolveOwnerRoute, type EngineHolder } from "../../server/engine-owner-route.js";

/** 只实现路由会碰的两件事：`get(clientId)` 与各跨客户端能力是否存在。 */
function fakeService(
	clients: string[],
	withCapabilities = true,
	convIds: Record<string, string[]> = {},
): EngineService {
	const has = (id: string) => (clients.includes(id) ? ({} as never) : undefined);
	const svc: Record<string, unknown> = {
		get: has,
		holdsConversation: (clientId: string, convId: string) => Boolean(convIds[clientId]?.includes(convId)),
	};
	if (withCapabilities) {
		svc.takeOverConversation = async () => {};
		svc.peekElsewhereQuestion = async () => {};
		svc.answerElsewhereQuestion = async () => {};
		svc.navigateQuestion = async () => {};
	}
	return svc as unknown as EngineService;
}

/** `[引擎, 它持有哪些 clientId, 是否实现了跨客户端能力, 各 clientId 握着哪些对话 id]` */
function holdersOf(entries: [string, string[], boolean?, Record<string, string[]>?][]): EngineHolder[] {
	return entries.map(([engine, clients, withCapabilities, convIds]) => ({
		engine: engine as EngineHolder["engine"],
		service: fakeService(clients, withCapabilities ?? true, convIds),
	}));
}

describe("跨客户端路由：按持有者引擎找来源", () => {
	it("同一引擎内：直接落到那台引擎", () => {
		const holders = holdersOf([
			["pi", ["A", "B"]],
			["claude", []],
		]);
		const route = resolveOwnerRoute(holders, "A", "B", "takeOverConversation");
		expect(route.kind).toBe("ok");
		expect(route.kind === "ok" && route.holder.engine).toBe("pi");
	});

	it("跨引擎：目标页当前引擎不同也照搬 —— 来源在 pi 就由 pi 执行（老口径会误报「会话不存在」）", () => {
		// 目标页 B 活动引擎是 claude，但 pi 也给它挂着 runtime（broker 全引擎挂载）。
		const holders = holdersOf([
			["pi", ["A", "B"]],
			["claude", ["B"]],
		]);
		const route = resolveOwnerRoute(holders, "A", "B", "takeOverConversation");
		expect(route.kind).toBe("ok");
		expect(route.kind === "ok" && route.holder.engine).toBe("pi");
	});

	it("持有者引擎没实现该能力：如实说 unsupported，并点名是哪台引擎", () => {
		const holders = holdersOf([
			["pi", ["B"], true],
			["claude", ["A"], false],
		]);
		const route = resolveOwnerRoute(holders, "A", "B", "takeOverConversation");
		expect(route.kind).toBe("unsupported");
		expect(route.kind === "unsupported" && route.holder.engine).toBe("claude");
	});

	it("目标页没挂载持有者引擎（未安装 / 非 broker 连接）：target-detached，不硬搬", () => {
		const holders = holdersOf([
			["pi", ["A"]],
			["claude", ["B"]],
		]);
		const route = resolveOwnerRoute(holders, "A", "B", "takeOverConversation");
		expect(route.kind).toBe("target-detached");
		expect(route.kind === "target-detached" && route.holder.engine).toBe("pi");
	});

	it("一个客户端同时挂在多台引擎上：按**握着这条对话**的那台路由（席位到处都有，只有一台真有它）", () => {
		const holders = holdersOf([
			["pi", ["A", "B"], true, {}],
			["claude", ["A", "B"], true, { A: ["c-9"] }],
		]);
		const route = resolveOwnerRoute(holders, "A", "B", "takeOverConversation", "c-9");
		expect(route.kind === "ok" && route.holder.engine).toBe("claude");
		// 找不到具体对话时退回「有这个客户端的第一个引擎」（以下由各引擎自己判「对方已经没有这条对话」）
		const fallback = resolveOwnerRoute(holders, "A", "B", "takeOverConversation", "c-gone");
		expect(fallback.kind === "ok" && fallback.holder.engine).toBe("pi");
	});

	it("谁的 runtime 都没有这条会话：no-owner", () => {
		const holders = holdersOf([
			["pi", ["B"]],
			["claude", ["B"]],
		]);
		expect(resolveOwnerRoute(holders, "A", "B", "takeOverConversation").kind).toBe("no-owner");
		expect(findEngineHoldingClient(holders, "A")).toBeUndefined();
		expect(findEngineHoldingClient(holders, "")).toBeUndefined();
	});
});

/**
 * 组合根的门面里，这四个跨客户端方法必须是「找持有者引擎」，不能退回「找目标页的活动引擎」。
 * 不写成行为测试是因为门面在 `server/index.ts`（副作用入口，不能 import），所以按源码守口径。
 */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SERVER_INDEX = readFileSync(join(ROOT, "server", "index.ts"), "utf8");

function facadeBody(method: string): string {
	const start = SERVER_INDEX.search(new RegExp(`\\n\\t(?:async )?${method}\\(`));
	const end = SERVER_INDEX.indexOf("\n\t},", start);
	expect(start, `${method} 应该在组合根门面里`).toBeGreaterThan(0);
	return SERVER_INDEX.slice(start, end);
}

describe("组合根：跨客户端操作按持有者引擎路由", () => {
	it.each([
		["takeOverConversation", "takeOverConversation"],
		["peekElsewhereQuestion", "peekElsewhereQuestion"],
		["answerElsewhereQuestion", "answerElsewhereQuestion"],
		["navigateQuestion", "navigateQuestion"],
	])("%s 不再按目标页的活动引擎找来源", (method, capability) => {
		const body = facadeBody(method);
		expect(body).toContain(capability);
		expect(body).toContain("resolveOwnerRoute(engineHolders()");
	});

	it("失败分三种可分辨的结论（no-owner / unsupported / target-detached），不是一句「会话不存在」", () => {
		const body = SERVER_INDEX.slice(
			SERVER_INDEX.indexOf("function refuseOwnerRoute("),
			SERVER_INDEX.indexOf("const service: EngineService = {"),
		);
		for (const kind of ["no-owner", "unsupported", "target-detached"]) {
			expect(body).toContain(kind);
		}
	});
});
