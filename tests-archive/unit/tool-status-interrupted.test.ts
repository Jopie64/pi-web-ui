import { describe, expect, it } from "vitest";
import { resolveToolStatusState } from "../../web/src/features/toolcall/toolcall-helpers.js";
import type { ToolView } from "../../web/src/features/toolcall/toolcall-types.js";

/**
 * 工具卡片的「已中断」判定（#1113 前端半截）。
 *
 * 判据必须看**回合级** streaming：pi 引擎会把中间那条 assistant 消息先落进 messages，
 * 多工具回合里第一个工具结果到达后，该消息不再是 streamingMessage —— 若用消息级标记，
 * 仍在执行的第二个工具会被误判成「已中断」（红卡 + bash 丢停止键）。
 */

const t = ((key: string) => key) as unknown as Parameters<typeof resolveToolStatusState>[0]["t"];

const view = (over: Partial<ToolView> = {}): ToolView => ({ streaming: false, ...over });

describe("工具卡片状态：运行中 / 等待模型 / 已中断", () => {
	it("回合还在跑、消息不在流式（多工具回合的中途）：仍是排队态，不算中断", () => {
		const status = resolveToolStatusState({ view: view({ turnStreaming: true }), t });
		expect(status.interrupted).toBe(false);
		expect(status.running).toBe(false);
		expect(status.statusLabel).toBe("toolQueued");
		expect(status.statusClass).toBe("idle");
	});

	it("正在流式执行的那条消息：running（不是中断）", () => {
		const status = resolveToolStatusState({ view: view({ streaming: true, turnStreaming: true }), t });
		expect(status.interrupted).toBe(false);
		expect(status.running).toBe(true);
		expect(status.statusLabel).toBe("running");
	});

	it("有工具状态帧：等模型（不是中断）", () => {
		const status = resolveToolStatusState({
			view: view({ status: { isError: false } as never, turnStreaming: true }),
			t,
		});
		expect(status.interrupted).toBe(false);
		expect(status.waitingModel).toBe(true);
	});

	it("回合已停、没有结果也没有状态：判「已中断」（历史转录里的孤儿靠这条自愈）", () => {
		const status = resolveToolStatusState({ view: view({ turnStreaming: false }), t });
		expect(status.interrupted).toBe(true);
		expect(status.statusLabel).toBe("toolInterrupted");
		expect(status.statusClass).toBe("err");
	});

	it("有结果时永远不是中断（成功 / 失败各归各的状态）", () => {
		const ok = resolveToolStatusState({ view: view({ result: { id: "r", role: "toolResult", content: [] } }), t });
		expect(ok.interrupted).toBe(false);
		expect(ok.done).toBe(true);
		const failed = resolveToolStatusState({
			view: view({ result: { id: "r", role: "toolResult", content: [], isError: true } }),
			t,
		});
		expect(failed.interrupted).toBe(false);
		expect(failed.isError).toBe(true);
	});
});
