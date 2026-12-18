import { afterEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { createElement } from "react";
import "../../web/src/styles.css";
import { MessageList } from "../../web/src/components/MessageList.js";
import { TemplateProvider } from "../../web/src/components/PromptTemplates.js";
import { resetAppGlobals, setAppGlobals, setAppSend } from "../../web/src/app-globals.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import type { UiMessage, UiState } from "../../web/src/types.js";
import { makeAssistantMessage, makeUiState, makeUserMessage } from "./golden-snapshots.js";

/**
 * 向上滚动触发「加载更早历史」时，前插进来的那一页不许把用户正在读的位置顶走。
 *
 * 曾经的根因：`settlePrepend()` 自己去读 `pendingAnchorRef.current`，而调用点刚把
 * ref 清成 null —— 服务端分页前插的滚动补偿整条路是**死的**，用户滚一下，视口就被
 * 前插的内容整体推走一页（表现就是「中间略过一大段」）。
 * 第二处：补偿必须按**增量**加（锚点在内容坐标里涨了多少就补多少），
 * 用「请求发起那一刻的偏移」当基准会把这段时间里用户的滚动再算一遍。
 */
const TOTAL = 140;
const WINDOW = 80;
const PAGE = 30;
/** 服务端回包延迟：留出足够长的窗口，让「补偿前」与「补偿后」两次取样不会互相污染。 */
const SERVER_DELAY_MS = 500;

function makeHistory(): UiMessage[] {
	const out: UiMessage[] = [];
	for (let i = 0; i < TOTAL; i++) {
		out.push(
			i % 2 === 0
				? makeUserMessage(`u-${i}`, `问题 ${i}：请解释第 ${i} 段内容`, 1_700_000_000_000 + i * 1000)
				: makeAssistantMessage(
						`a-${i}`,
						[{ type: "text", text: `回答 ${i}\n\n` + `第 ${i} 段正文撑高消息区。`.repeat(6) }],
						{ timestamp: 1_700_000_000_000 + i * 1000 },
					),
		);
	}
	return out;
}

const history = makeHistory();

function windowState(start: number): UiState {
	return makeUiState({
		messages: history.slice(start),
		historyStart: start,
		historyTotal: TOTAL,
		historyGeneration: "gen-1",
	});
}

function shell(state: UiState, reversePagination: boolean) {
	return createElement(
		"div",
		{ className: "app-shell", style: { height: "100vh", display: "flex", flexDirection: "column" } },
		createElement(
			LanguageProvider,
			null,
			createElement(TemplateProvider, {
				currentModelId: null,
				children: createElement(MessageList, {
					state,
					liveOutputs: new Map(),
					toolStatuses: new Map(),
					active: true,
					reversePagination,
				}),
			}),
		),
	);
}

const transcriptEl = () => document.querySelector("[data-chat-transcript]") as HTMLElement | null;

/**
 * 视口顶部第一条渲染单元的身份 + 它距容器顶的偏移（用户「在看什么」的唯一量度）。
 * 用 `data-lazy-id`：占位与真身都有这一层，`data-msg-id` 在占位期不存在（身份会跳）。
 */
function topAnchor() {
	const el = transcriptEl();
	if (!el) return { id: "", top: 0 };
	const cTop = el.getBoundingClientRect().top;
	for (const n of el.querySelectorAll<HTMLElement>("[data-lazy-id]")) {
		const r = n.getBoundingClientRect();
		if (r.bottom > cTop + 2) return { id: n.dataset.lazyId ?? "", top: Math.round(r.top - cTop) };
	}
	return { id: "", top: 0 };
}

async function frames(n = 4) {
	for (let i = 0; i < n; i++) await new Promise<void>((r) => requestAnimationFrame(() => r()));
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface Rec {
	type?: string;
	count?: number;
	all?: boolean;
}

/** 真实链路：客户端发 load_earlier_messages → 服务端延迟回一页 → 客户端前插。 */
async function mountAndServeEarlier(reversePagination: boolean) {
	await page.viewport(1280, 900);
	setAppGlobals({ ready: true });
	let start = TOTAL - WINDOW;
	const handle = await render(shell(windowState(start), reversePagination));
	await expect.element(page.getByText(/回答 139/)).toBeVisible();
	const requests: Rec[] = [];
	setAppSend((msg) => {
		const rec = msg as Rec;
		requests.push(rec);
		if (rec.type !== "load_earlier_messages") return true;
		const next = rec.all ? 0 : Math.max(0, start - (rec.count ?? PAGE));
		setTimeout(() => {
			start = next;
			void handle.rerender(shell(windowState(start), reversePagination));
		}, SERVER_DELAY_MS);
		return true;
	});
	// 首屏那次自动预加载（挂载 150ms 后的那一次）先让它跑完，后面只观察受控的这一页。
	await wait(SERVER_DELAY_MS + 700);
	await frames(6);
	return { requests };
}

/** 真实 wheel 事件：`useChatScroll.handleWheel` 据此判定「用户向上意图」与预加载水位线。 */
function wheelUp(el: HTMLElement, deltaY = -200) {
	el.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }));
	el.scrollTop = Math.max(0, el.scrollTop + deltaY);
}

describe("向上分页前插时的滚动锚点", () => {
	afterEach(() => {
		resetAppGlobals();
		setAppSend(null);
	});

	it.each([false, true])(
		"前插更早历史后视口顶部那条消息原地不动（reversePagination=%s）",
		async (reversePagination) => {
			const { requests } = await mountAndServeEarlier(reversePagination);
			const el = transcriptEl()!;
			const beforeReqs = requests.length;

			// 退出贴底，再停到预加载水位线内（scrollTop ≤ max(2×900, 0.5×sh, 800)）
			wheelUp(el, -600);
			await frames(4);
			el.scrollTop = 900;
			await frames(6);

			const shBefore = Math.round(el.scrollHeight);
			// 触发这一次请求（服务端 500ms 后才回，这段时间里用户还会继续滚）
			wheelUp(el, -150);
			await wait(80);
			// 「用户的滚动已经发生、前插还没到」这一瞬间的阅读位置
			const before = topAnchor();
			expect(before.id).not.toBe("");
			expect(requests.length).toBeGreaterThan(beforeReqs);

			await wait(SERVER_DELAY_MS + 600);
			await frames(10);

			const after = topAnchor();
			const shAfter = Math.round(el.scrollHeight);
			// 前插确实发生了一整页（否则这条用例什么都没验证）
			expect(shAfter).toBeGreaterThan(shBefore + 1500);
			// 用户刚才在看的那条消息，前插落地后仍钉在视口同一位置
			expect(after.id).toBe(before.id);
			expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(8);
		},
	);

	it("前插补偿不许把请求期间的滚动算两遍", async () => {
		const { requests } = await mountAndServeEarlier(true);
		const el = transcriptEl()!;
		const beforeReqs = requests.length;

		wheelUp(el, -600);
		await frames(4);
		el.scrollTop = 1200;
		await frames(6);
		const shBefore = Math.round(el.scrollHeight);

		wheelUp(el, -100);
		await wait(60);
		// 请求在飞时用户继续向上滚了一大段
		el.scrollTop = Math.max(0, el.scrollTop - 300);
		const stAfterUser = Math.round(el.scrollTop);
		const anchorAfterUser = topAnchor();
		expect(requests.length).toBeGreaterThan(beforeReqs);

		await wait(SERVER_DELAY_MS + 600);
		await frames(10);

		const shAfter = Math.round(el.scrollHeight);
		const stFinal = Math.round(el.scrollTop);
		const anchorFinal = topAnchor();
		// 前插涨了多少内容，scrollTop 就该涨多少（不多不少）
		expect(Math.abs(stFinal - stAfterUser - (shAfter - shBefore))).toBeLessThanOrEqual(12);
		expect(anchorFinal.id).toBe(anchorAfterUser.id);
		expect(Math.abs(anchorFinal.top - anchorAfterUser.top)).toBeLessThanOrEqual(8);
	});
});
