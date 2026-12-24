import { describe, expect, it, vi } from "vitest";
import { createSubagentToolHost, type SubagentHostInput } from "../domains/subagents/host.js";
import { SubagentRegistry } from "../domains/subagents/registry.js";
import type { SubagentSnapshot } from "../subagents.js";
import { createExternalSubagentSupport, type ExternalSubagentBridge } from "./subagent-external.js";

function snapshot(over: Partial<SubagentSnapshot> & { convId: string }): SubagentSnapshot {
	return {
		type: "general",
		title: over.convId,
		prompt: "work",
		state: "done",
		streaming: false,
		messageCount: 1,
		output: "ok",
		...over,
	};
}

describe("domains/subagents · 父身份别名互认", () => {
	it("跨引擎子代理的 parentId 是 session uuid，调用方只报进程内 id 时仍归属本对话", () => {
		const snap = snapshot({ convId: "subconv-1", parentId: "uuid-parent" });
		const input: SubagentHostInput = {
			registry: new SubagentRegistry({ now: () => 1_000 }),
			snapshots: { get: (id) => (id === snap.convId ? snap : undefined), list: () => [snap] },
			spawn: vi.fn(async () => "child"),
			stop: vi.fn(async () => {}),
			steer: vi.fn(async () => {}),
			templates: () => [],
			now: () => 1_000,
			selfId: () => "c-1",
			aliasesOf: (id) => (id === "c-1" ? ["uuid-parent"] : []),
		};
		const host = createSubagentToolHost(input);
		expect(host.listSubagents("all", "c-1").map((s) => s.convId)).toEqual(["subconv-1"]);
		// 没有别名时按原样比较：对不上就不过滤出来
		const hostNoAlias = createSubagentToolHost({ ...input, aliasesOf: undefined });
		expect(hostNoAlias.listSubagents("all", "c-1")).toEqual([]);
	});
});

describe("core/runtime/app · 跨引擎子代理支撑", () => {
	function supportOf(bridge: Partial<ExternalSubagentBridge>, parentOver: Record<string, unknown> = {}) {
		const parent = {
			id: "c-1",
			meta: { sessionFile: "/s/2026-12-24T00-00-00_11111111-2222-3333-4444-555555555555.jsonl" },
		};
		const runtime = {
			clientId: "client-a",
			cwd: "/repo/app",
			registry: { get: (id: string) => (id === "c-1" ? parent : undefined) },
			options: { sessions: new Map() },
			...parentOver,
		};
		return createExternalSubagentSupport({ runtime: runtime as never, bridge: bridge as ExternalSubagentBridge });
	}

	it("spawnForEngine 把父身份落成稳定 session uuid（不是进程内 id）", async () => {
		const spawn = vi.fn(async () => ({ convId: "subconv-9" }));
		const support = supportOf({ spawn });
		await support.spawnForEngine({ prompt: "干活", cwd: "/repo/app" } as never, "codex", "c-1");
		expect(spawn).toHaveBeenCalledWith(
			expect.objectContaining({
				engine: "codex",
				parentId: "11111111-2222-3333-4444-555555555555",
				persist: true,
			}),
		);
	});

	it("resume 走外部桥 continue，并把调用方身份（进程内 id + uuid）交给父校验", async () => {
		const cont = vi.fn(async () => ({ ok: true, convId: "subconv-1", parentId: "uuid-parent", previousState: "done" }));
		const support = supportOf({ continue: cont });
		const res = await support.resume("subconv-1", ["c-1", "uuid-parent"], "接着干");
		expect(cont).toHaveBeenCalledWith("subconv-1", "接着干", "client-a", ["c-1", "uuid-parent"]);
		expect(res).toMatchObject({
			ok: true,
			runId: "subconv-1",
			convId: "subconv-1",
			mode: "continue",
			previousState: "done",
		});
	});

	it("resume 遇到别的父对话 → parent_missing；桥没接 → undefined", async () => {
		const cont = vi.fn(async () => ({
			ok: true,
			convId: "subconv-1",
			parentId: "other-parent",
			previousState: "done",
		}));
		const support = supportOf({ continue: cont });
		expect(await support.resume("subconv-1", ["c-1"], "x")).toMatchObject({ ok: false, error: "parent_missing" });
		const noBridge = supportOf({});
		expect(await noBridge.resume("subconv-1", ["c-1"], "x")).toBeUndefined();
	});

	it("appendSnapshots 补回重启后未登记、但已落盘的跨引擎子代理", () => {
		const persisted = snapshot({ convId: "subconv-disk", parentId: "uuid-parent", persisted: true });
		const support = supportOf({ listPersisted: () => [persisted] });
		const list: SubagentSnapshot[] = [];
		support.appendSnapshots(list);
		expect(list.map((s) => s.convId)).toEqual(["subconv-disk"]);
		// 已在列表里的不重复追加
		support.appendSnapshots(list);
		expect(list).toHaveLength(1);
		// 会话尚未加载进内存（bridge.get 查不到）时，snapshot 也能从落盘列表认回并缓存
		expect(support.snapshot("subconv-disk")?.title).toBe("subconv-disk");
	});
});
