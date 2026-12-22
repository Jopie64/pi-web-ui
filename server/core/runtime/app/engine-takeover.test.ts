/**
 * 跨端问答定位：不再迁移对话所有权，改为把目标端附着到持有方对话的共享视图。
 */
import { describe, expect, it, vi } from "vitest";
import { navigateQuestion, type TakeoverDeps } from "./engine-takeover.js";

function makeHarness(options: { attachShared?: boolean } = {}) {
	const notices: Array<{ clientId: string; text?: string }> = [];
	const targetConv: any = {
		id: "local-1",
		meta: { id: "local-1", clientId: "browser-1", cwd: "/w", title: "本地" },
	};
	const ownerConv: any = {
		id: "c-qq",
		meta: { id: "c-qq", clientId: "plugin:qq:acct", cwd: "/other", title: "QQ 群" },
	};
	const target: any = {
		clientId: "browser-1",
		cwd: "/w",
		registry: {
			has: (id: string) => id === targetConv.id,
			get: (id: string) => (id === targetConv.id ? targetConv : undefined),
			activate: vi.fn(),
		},
		pushConversations: vi.fn(),
		publisher: { flush: vi.fn() },
	};
	const owner: any = {
		clientId: "plugin:qq:acct",
		cwd: "/other",
		registry: {
			get: (id: string) => (id === ownerConv.id ? ownerConv : undefined),
		},
	};
	const question = { id: "q-1", conversationId: "c-qq", questions: [] };
	const waiter: any = { list: () => [question] };
	const attachShared = vi.fn(() => true);
	const deps: TakeoverDeps = {
		runtimes: new Map<string, any>([
			["browser-1", target],
			["plugin:qq:acct", owner],
		]),
		sendNotice: (clientId, notice) => {
			notices.push({ clientId, text: (notice as { text?: string }).text });
		},
		askWaiters: new Map([["plugin:qq:acct", waiter]]),
		...(options.attachShared === false ? {} : { attachShared }),
	};
	return { deps, attachShared, notices, target, ownerConv, owner };
}

describe("navigateQuestion 共享视图附着", () => {
	it("别处问卷：附着到持有方对话的共享视图（不迁移所有权、不要求同项目）", async () => {
		const h = makeHarness();
		await navigateQuestion(h.deps, "browser-1", "q-1");
		expect(h.attachShared).toHaveBeenCalledWith("browser-1", "plugin:qq:acct", "c-qq");
		expect(h.notices.at(-1)).toMatchObject({ clientId: "browser-1" });
		expect(h.notices.at(-1)?.text).toContain("共享视图");
		// 对话仍在宿主 runtime 的注册表里
		expect(h.owner.registry.get("c-qq")).toBe(h.ownerConv);
	});

	it("没有共享附着能力时如实告知无法定位来源（不静默失败）", async () => {
		const h = makeHarness({ attachShared: false });
		await navigateQuestion(h.deps, "browser-1", "q-1");
		expect(h.notices.at(-1)?.text).toContain("无法定位来源");
	});
});
