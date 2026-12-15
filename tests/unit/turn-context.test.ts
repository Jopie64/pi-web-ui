import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	shouldDeliverTurnContext,
	turnContextKey,
	turnContextNoteOf,
} from "../../server/core/runtime/contracts/turn-context.js";
import { attachTurnContext, TURN_CONTEXT_CUSTOM_TYPE } from "../../server/core/runtime/domains/turns/turn-context.js";
import type { TurnCapableSession } from "../../server/core/runtime/contracts/session.js";

/**
 * #1190 的**通道**守卫：宿主要告诉模型的当前事实，只能以「持久旁注 / 正文」的形式投放，
 * 绝不能是「本次请求临时追加的尾部 system 消息」——那条东西在下一请求里无法成为前缀，
 * Anthropic 的最深缓存断点（打在本请求最后一条消息上）就会每轮全量失效。
 *
 * 三条不变量（`contracts/turn-context.ts`）：持久、位置唯一、不重复。前两条钉在投递点上，
 * 第三条钉在指纹判定上；末尾两条静态守卫钉住「`context` 钩子不许加长消息列表」。
 */
const ROOT = fileURLToPath(new URL("../..", import.meta.url));

function fakeSession(send?: (msg: unknown, opts?: unknown) => Promise<void>) {
	const sent: Array<{ message: Record<string, unknown>; options?: Record<string, unknown> }> = [];
	const session = {
		dispose: () => {},
		...(send
			? {
					sendCustomMessage: async (message: unknown, options?: unknown) => {
						sent.push({
							message: message as Record<string, unknown>,
							options: options as Record<string, unknown> | undefined,
						});
						await send(message, options);
					},
				}
			: {}),
	} as unknown as TurnCapableSession;
	return { session, sent };
}

function productionSources(): string[] {
	const out: string[] = [];
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === "node_modules") continue;
				walk(full);
			} else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) out.push(full);
		}
	};
	walk(join(ROOT, "server"));
	return out;
}

describe("turn context：事实的投递形态（#1190）", () => {
	it("能追加旁注的会话：投一条 display:false 的旁注，并交给 SDK 在下一轮起手处落盘", () => {
		const { session, sent } = fakeSession(async () => {});
		const input = { text: "改登录", visibleText: "改登录" };
		const out = attachTurnContext(session, input, { key: "k1", text: "[Parallel runs] 1 active" });

		// 载荷原样返回：旁注走会话，不再改写用户正文。
		expect(out).toBe(input);
		expect(sent).toHaveLength(1);
		expect(sent[0].message.customType).toBe(TURN_CONTEXT_CUSTOM_TYPE);
		// 不进界面：它是上下文，不是对话内容。
		expect(sent[0].message.display).toBe(false);
		// 关键：必须由 SDK 在**本轮用户消息之后**落进转录，否则前缀对不上。
		expect(sent[0].options).toEqual({ deliverAs: "nextTurn" });
	});

	it("不能追加旁注的引擎（ACP 等）：拼进用户正文，且不改 visibleText", () => {
		const { session, sent } = fakeSession();
		const out = attachTurnContext(
			session,
			{ text: "改登录", visibleText: "改登录" },
			{ key: "k1", text: "[Parallel runs] 1 active" },
		) as { text: string; visibleText: string };

		expect(sent).toHaveLength(0);
		expect(out.text).toBe("改登录\n\n[Parallel runs] 1 active");
		// 标题 / 乐观回显只认人话。
		expect(out.visibleText).toBe("改登录");
	});

	it("字符串输入同样按引擎能力选形态", () => {
		expect(attachTurnContext(fakeSession().session, "改登录", { key: "k", text: "T" })).toBe("改登录\n\nT");
		expect(attachTurnContext(fakeSession(async () => {}).session, "改登录", { key: "k", text: "T" })).toBe("改登录");
	});

	it("没有事实 = 一个字节都不动（不投、不改写）", () => {
		const { session, sent } = fakeSession(async () => {});
		const input = { text: "改登录", visibleText: "改登录" };
		expect(attachTurnContext(session, input, undefined)).toBe(input);
		expect(sent).toHaveLength(0);
	});

	it("投递失败不许把一轮拖下水（事实是锦上添花）", () => {
		const { session } = fakeSession(async () => {
			throw new Error("boom");
		});
		expect(() => attachTurnContext(session, "改登录", { key: "k", text: "T" })).not.toThrow();
	});
});

describe("turn context：指纹与去重", () => {
	it("同一段文本指纹稳定；不同文本不同指纹", () => {
		expect(turnContextKey("a")).toBe(turnContextKey("a"));
		expect(turnContextKey("a")).not.toBe(turnContextKey("b"));
		// 长度参与指纹：截断过的文本不会撞进同一个 key。
		expect(turnContextKey("aa")).not.toBe(turnContextKey("a"));
	});

	it("空串 / 纯空白 = 这一轮没有事实", () => {
		expect(turnContextNoteOf(undefined)).toBeUndefined();
		expect(turnContextNoteOf("   \n ")).toBeUndefined();
		expect(turnContextNoteOf(" x ")).toEqual({ key: turnContextKey("x"), text: "x" });
	});

	it("同 key 不重复投；key 变了才说第二遍；第一次必投", () => {
		const note = { key: turnContextKey("T"), text: "T" };
		expect(shouldDeliverTurnContext(undefined, note)).toBe(true);
		expect(shouldDeliverTurnContext(note.key, note)).toBe(false);
		expect(shouldDeliverTurnContext(turnContextKey("旧"), note)).toBe(true);
		expect(shouldDeliverTurnContext(undefined, undefined)).toBe(false);
	});
});

describe("静态守卫：请求期钩子不许新增消息（#1190 的形状）", () => {
	/**
	 * `pi.on("context")` 拿到的是**单次请求**的投影：往里 append 一条消息，下一请求的整段序列
	 * 就不再以本请求为前缀。生产代码里允许的 `context` 钩子只有「裁剪 / 改写」，绝不允许加长。
	 */
	it("没有任何 context 钩子把消息列表展开后又加长", () => {
		const offenders: string[] = [];
		for (const file of productionSources()) {
			const src = readFileSync(file, "utf8");
			const at = src.indexOf('pi.on("context"');
			if (at < 0) continue;
			const body = src.slice(at, at + 4000);
			// 只认「把旧列表展开成新列表」这一种形状：`[...event.messages, x]` 或 spread 后 append。
			if (/\[\.\.\.\s*(event\.|visible|current)Messages\s*,/.test(body)) offenders.push(file.replace(ROOT, ""));
		}
		expect(offenders).toEqual([]);
	});

	it("事实的投递点唯一：适配器层不许自己往会话里塞 nextTurn 旁注", () => {
		for (const file of productionSources()) {
			const rel = file.replace(ROOT, "");
			if (!rel.startsWith("server/core/runtime/adapters/")) continue;
			expect(readFileSync(file, "utf8"), `${rel} 不应自己投递事实`).not.toContain('deliverAs: "nextTurn"');
		}
	});
});

describe("缓存性质：事实进的是「可复现的前缀」，不是一次性的请求尾巴（#1190）", () => {
	/**
	 * 这条用例用**真 SDK** 把两件事钉死（而不是只测我们自己造的假体）：
	 * 1. `display: false` 的旁注照样进模型上下文（否则模型看不到认领表）；
	 * 2. 它的位置在用户消息**之后**、助手回复之前 —— 于是下一轮请求的整段序列**以本轮为前缀**，
	 *    Anthropic 打在本轮最后一条消息上的缓存断点在下一轮仍然有效。
	 */
	it("display:false 的旁注进模型上下文，且落在用户消息之后", async () => {
		const { convertToLlm } = await import("@earendil-works/pi-coding-agent");
		const turn1 = convertToLlm([
			{ role: "user", content: "改登录", timestamp: 1 },
			{
				role: "custom",
				customType: TURN_CONTEXT_CUSTOM_TYPE,
				content: [{ type: "text", text: "[Parallel runs] 1 active" }],
				display: false,
				timestamp: 2,
			},
			{ role: "assistant", content: [{ type: "text", text: "好" }], timestamp: 3 },
		] as never);

		// 模型确实看得到（这是「事实」而不是「界面装饰」）。
		expect(JSON.stringify(turn1)).toContain("[Parallel runs] 1 active");

		// 下一轮：同一段转录再加一轮用户输入。前缀必须逐字保持 —— 这就是缓存能命中的判据。
		const turn2 = convertToLlm([
			{ role: "user", content: "改登录", timestamp: 1 },
			{
				role: "custom",
				customType: TURN_CONTEXT_CUSTOM_TYPE,
				content: [{ type: "text", text: "[Parallel runs] 1 active" }],
				display: false,
				timestamp: 2,
			},
			{ role: "assistant", content: [{ type: "text", text: "好" }], timestamp: 3 },
			{ role: "user", content: "继续", timestamp: 4 },
		] as never);

		expect(turn2.slice(0, turn1.length)).toEqual(turn1);
	});

	it("旁注不会挤在用户消息前面（那样会改写本轮请求的第一条消息）", async () => {
		const { convertToLlm } = await import("@earendil-works/pi-coding-agent");
		const out = convertToLlm([
			{ role: "user", content: "改登录", timestamp: 1 },
			{
				role: "custom",
				customType: TURN_CONTEXT_CUSTOM_TYPE,
				content: [{ type: "text", text: "T" }],
				display: false,
				timestamp: 2,
			},
		] as never);
		expect(out[0]).toEqual({ role: "user", content: "改登录", timestamp: 1 });
	});
});

describe("静态守卫：去重记账的两处实现必须同口径", () => {
	/**
	 * pi 通道（`TurnRunner.lastTurnContext`）与 ACP 通道（`UniversalSession.turnContextKeys`）各记一份账，
	 * 判据必须一致：同一份事实不重复，但「这一轮没有事实」要清空记账 —— 否则并行结束再开始时
	 * 文案逐字相同，模型永远不知道它又在并行了。
	 */
	it("两处都在「没有事实」时删掉指纹，且记账只在投递成功之后", () => {
		for (const file of ["server/core/runtime/domains/turns/turn-runner.ts", "server/universal/universal-session.ts"]) {
			const src = readFileSync(join(ROOT, file), "utf8");
			expect(src, `${file} 丢了「无事实 = 清空记账」`).toMatch(/(lastTurnContext|turnContextKeys)\.delete\(conv/);
			// 记账必须收在一个专门的「已投递」出口里（先投后记），不能在解析事实时顺手写。
			expect(src, `${file} 应在投递之后才记账`).toMatch(/claimTurnContext|commitTurnContext/);
		}
	});
});
