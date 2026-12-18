// @vitest-environment jsdom
/**
 * 确认草案失败必须讲原因，而且草案不能被当成已消失。
 *
 * 以前失败原因被塞进列表加载错误（横幅只渲染「加载失败」+ 重试），用户看不到「目录无效 / Bot 忙」这类
 * 真正可行动的原因。这里守三件事：原因贴在待确认区、失败后草案仍在、重试直接重发同一次确认。
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotDraftInlineCard, resolveAgentBotDraftDetail } from "../../web/src/components/BotDraftInlineCard";
import {
	INLINE_TOOL_CONTINUE_PREFIX,
	isInlineToolContinueMessage,
	subscribeInlineToolContinue,
} from "../../web/src/components/InlineToolCard";
import { clusterMessages } from "../../web/src/features/messages/list/message-clustering";
import { closeContextMenu } from "../../web/src/context-menu-state";

vi.mock("../../web/src/i18n", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../web/src/i18n")>();
	return {
		...actual,
		useI18n: () => ({ locale: "zh" }),
		isZhLocale: () => true,
		// 只翻译测试用得到的几个键（其余返回键名，渲染不依赖具体文案）。
		useT: () => (key: string) =>
			({
				agentBotsApprove: "创建",
				agentBotsApproving: "创建中...",
				agentBotsDraftBusy: "Bot 正在执行任务，等它跑完再试。",
				localBotPromptPureOnly: "仅 Bot 提示词",
			})[key] ?? key,
	};
});

const draft = {
	id: "draft-1",
	name: "审 PR 助手",
	description: "只读审查",
	systemPrompt: "你是 PR 审查助手。",
	cwd: "D:/project",
	tools: ["read"],
	skills: [],
	mcpServers: [],
	trigger: "on_demand",
	bootstrap: true,
	highPrivilegeTools: [] as string[],
};

const response = (data: unknown, status = 200) =>
	({
		ok: status < 400,
		status,
		headers: new Headers({ "content-type": "application/json" }),
		json: async () => data,
		text: async () => JSON.stringify(data),
	}) as unknown as Response;

let root: Root | undefined;
let host: HTMLDivElement;

function stubApi(onApprove: (attempt: number) => Response, panelDraft: Record<string, unknown> = draft) {
	let attempts = 0;
	const fetcher = vi.fn(async (url: string | URL | Request) => {
		const rawUrl = typeof url === "string" ? url : url instanceof Request ? url.url : String(url);
		const path = rawUrl.split("/api/device-center/")[1]?.split("?")[0] ?? "";
		if (path === "bot-panel") return response({ bots: [], drafts: [panelDraft] });
		if (path === "local-bot-options") {
			return response({
				cwd: "D:/project",
				defaultCwd: "D:/project",
				models: [],
				tools: [],
				skills: [],
				mcpServers: [],
				projects: [],
			});
		}
		if (path === `bot-drafts/${draft.id}/approve`) return onApprove(++attempts);
		return response({});
	});
	vi.stubGlobal("fetch", fetcher);
	return fetcher;
}

async function settle(check: () => boolean) {
	for (let i = 0; i < 20 && !check(); i++) {
		await act(async () => {
			await Promise.resolve();
		});
	}
}

async function render(cardDraft: Record<string, unknown> = draft) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root!.render(createElement(BotDraftInlineCard, { draft: cardDraft as never })));
	await settle(() => {
		const b = button("创建");
		return Boolean(b && !b.disabled);
	});
}

const button = (label: string, scope: ParentNode = host) =>
	[...scope.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);

afterEach(() => {
	closeContextMenu();
	vi.unstubAllGlobals();
	act(() => root?.unmount());
	root = undefined;
	host?.remove();
});

describe("待确认草案的失败提示", () => {
	it("没有 detail 时按 code 给出可行动原因，草案仍在，可直接重试", async () => {
		const fetcher = stubApi(() => response({ code: "BOT_BUSY", error: "Bot is busy" }, 409));
		await render();

		await act(async () => button("创建")!.click());
		await settle(() => Boolean(host.querySelector(".lp-bot-drafts-error")));

		const banner = host.querySelector(".lp-bot-drafts-error")!;
		expect(banner.getAttribute("role")).toBe("alert");
		expect(banner.textContent).toContain("Bot 正在执行任务，等它跑完再试。");
		// 失败不等于草案消失：卡还在，重试才有意义。
		expect(host.querySelector(".bot-draft-inline")).toBeTruthy();

		await act(async () => button("创建")!.click());
		await settle(() => fetcher.mock.calls.filter(([url]) => String(url).endsWith("/approve")).length > 1);
		expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith("/approve"))).toHaveLength(2);
	});

	it("后端 detail 原样展示，失败后草案仍可再创建", async () => {
		const fetcher = stubApi(() => response({ code: "BOT_CWD_INVALID", detail: "目录不存在：D:/gone" }, 400));
		await render();

		await act(async () => button("创建")!.click());
		await settle(() => Boolean(host.querySelector(".lp-bot-drafts-error")));
		expect(host.querySelector(".lp-bot-drafts-error")!.textContent).toContain("目录不存在：D:/gone");
		expect(host.querySelector(".bot-draft-inline")).toBeTruthy();

		await act(async () => button("创建")!.click());
		await settle(() => fetcher.mock.calls.filter(([url]) => String(url).endsWith("/approve")).length > 1);
		expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith("/approve"))).toHaveLength(2);
	});
});

describe("resolveAgentBotDraftDetail", () => {
	const argsText = JSON.stringify({ op: "draft", name: "AI视频制作助手", description: "视频全流程", cwd: "/tmp/proj" });
	const liveDraftText = JSON.stringify({
		op: "draft",
		draft: { id: "draft-live", name: "AI视频制作助手", description: "视频全流程", cwd: "/tmp/proj", tools: [] },
	});

	it("工具调用失败时即使入参或流式文本有草案也返回 null", () => {
		expect(
			resolveAgentBotDraftDetail({
				argumentsText: argsText,
				liveText: liveDraftText,
				result: { isError: true, details: undefined },
			}),
		).toBeNull();
		expect(
			resolveAgentBotDraftDetail({
				argumentsText: argsText,
				liveText: liveDraftText,
				statusIsError: true,
			}),
		).toBeNull();
	});

	it("工具已结束但结果无草案详情时不回落参数", () => {
		expect(
			resolveAgentBotDraftDetail({
				argumentsText: argsText,
				liveText: liveDraftText,
				result: { isError: false, details: { op: "list", drafts: [] } },
			}),
		).toBeNull();
	});

	it("工具执行中尚无完整草案详情时不提前渲染半成品表单，有流式完整草案才展示", () => {
		expect(resolveAgentBotDraftDetail({ argumentsText: argsText })).toBeNull();
		expect(resolveAgentBotDraftDetail({ argumentsText: argsText, liveText: liveDraftText })?.id).toBe("draft-live");
	});

	it("工具成功返回草案详情时正常解析", () => {
		const resolved = resolveAgentBotDraftDetail({
			argumentsText: argsText,
			result: {
				isError: false,
				details: {
					op: "draft",
					draft: { id: "draft-ok", name: "AI视频制作助手", description: "视频全流程", cwd: "/tmp/proj", tools: [] },
					status: "created",
					botId: "bot-1",
				},
			},
		});
		expect(resolved?.id).toBe("draft-ok");
		expect(resolved?.settledStatus).toBe("created");
	});

	it("MCP 等引擎仅返回 content 文本而不带 details 时也能稳定解析", () => {
		const resolved = resolveAgentBotDraftDetail({
			argumentsText: argsText,
			result: {
				isError: false,
				content: [{ type: "text", text: liveDraftText }],
			},
		});
		expect(resolved?.id).toBe("draft-live");
		expect(resolved?.name).toBe("AI视频制作助手");
		expect(resolved?.blocking).toBe(true);
	});

	it("blocking 为 false 时解析为非阻塞纯展示模式", () => {
		const nonBlockingText = JSON.stringify({
			op: "draft",
			blocking: false,
			draft: { id: "draft-nb", name: "只读卡片", description: "纯展示", cwd: "/tmp/proj", tools: [] },
		});
		const resolved = resolveAgentBotDraftDetail({
			argumentsText: argsText,
			result: { isError: false, content: [{ type: "text", text: nonBlockingText }] },
		});
		expect(resolved?.blocking).toBe(false);
	});
});

describe("InlineToolCard 阻塞续接机制", () => {
	it("订阅者能收到静默续接消息，且聊天流会隐藏该用户气泡", async () => {
		const received: string[] = [];
		const off = subscribeInlineToolContinue((text) => received.push(text));
		const fetcher = stubApi(() => response({ bot: { id: "bot-created" }, synced: true }, 200));
		await render();
		await act(async () => button("创建")!.click());
		await settle(() => fetcher.mock.calls.some(([url]) => String(url).endsWith("/approve")));
		off();
		expect(received).toHaveLength(1);
		expect(received[0].startsWith(INLINE_TOOL_CONTINUE_PREFIX)).toBe(true);
		expect(received[0]).toContain("审 PR 助手");
		expect(received[0]).toContain("bot-created");

		const continueMsg = {
			id: "u-cont",
			role: "user" as const,
			content: [{ type: "text" as const, text: received[0] }],
		};
		expect(isInlineToolContinueMessage(continueMsg)).toBe(true);
		const clustered = clusterMessages(
			[
				{
					id: "a1",
					role: "assistant",
					content: [{ type: "toolCall", id: "t1", name: "agent_bot", argumentsText: "{}" }],
				},
				continueMsg,
				{ id: "a2", role: "assistant", content: [{ type: "text", text: "已就绪" }] },
			],
			{ mergeTurns: true },
		);
		expect(clustered).toHaveLength(1);
		expect(clustered[0]?.type).toBe("tool_cluster");
		if (clustered[0]?.type === "tool_cluster") {
			expect(clustered[0].messages.map((m) => m.id)).toEqual(["a1", "a2"]);
		}
	});

	it("草案自带的 useGlobalPrompt=false 与 promptSections=[] 原样透传给确认接口", async () => {
		// 内联卡不再提供「仅 Bot 提示词」开关：纯 Bot 提示词由草案自己携带
		// （`agent_bot(op="draft")` 的入参），确认时不得被卡片改写或补默认段。
		const pureDraft = { ...draft, useGlobalPrompt: false, promptSections: [] as string[] };
		const fetcher = stubApi(() => response({ bot: { id: "bot-pure" }, synced: true }, 200), pureDraft);
		await render(pureDraft);
		await act(async () => button("创建")!.click());
		await settle(() => fetcher.mock.calls.some(([url]) => String(url).endsWith("/approve")));
		const approveCall = fetcher.mock.calls.find(([url]) => String(url).endsWith("/approve"));
		const body = JSON.parse(
			String(((approveCall as unknown[] | undefined)?.[1] as RequestInit | undefined)?.body ?? "{}"),
		) as Record<string, unknown>;
		expect(body.useGlobalPrompt).toBe(false);
		expect(body.promptSections).toEqual([]);
	});
});
