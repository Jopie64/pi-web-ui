/**
 * QQ 群聊事件回归：群 @ 没反应的两类根因。
 *
 * 1. QQ 开放平台把群消息拆成两个事件（API v2）：
 *    - `GROUP_AT_MESSAGE_CREATE`：只在 @ 机器人时推送，且 `content` 已被平台剥掉 @ 前缀；
 *      旧代码拿 `content` 里有没有 `<@!botId>` 做 requireMention 过滤，等于把所有群 @ 全丢。
 *    - `GROUP_MESSAGE_CREATE`：开启「接收全部消息」后的全量事件；插件以前完全没订阅，
 *      全量模式下的群 @ 也走这个事件，于是「私聊能回、群里 @ 没反应」。
 * 2. 群消息发送者只有 `author.member_openid`（单聊是 `user_openid`）；白名单 / 会话身份要认它，
 *    且 `allowAllSenders=true` 必须是「允许所有人」而不是被非空白名单反压。
 */
import { describe, expect, it, vi } from "vitest";
import { eventMentionsBot, QqBotBridge } from "./index.mjs";

const BOT_ID = "123456";

function groupEvent(overrides: Record<string, unknown> = {}) {
	return {
		id: "g-msg-1",
		group_openid: "group-1",
		author: { id: "member-1", member_openid: "member-1", username: "小明" },
		content: "你好呀",
		...overrides,
	};
}

function makeBridge(cfg: Record<string, unknown> = {}) {
	const chat = vi.fn(async (_req: any) => ({
		conversationId: "c-group",
		clientId: "plugin:qq:c-group",
		sessionId: "/tmp/sessions/group.jsonl",
		runId: "pr-1",
	}));
	const bridge = new QqBotBridge({
		host: { chat },
		getConfig: () => ({ allowAllSenders: true, ...cfg }),
	});
	bridge.botUser = { id: BOT_ID, username: "keel" };
	bridge.groupTitle = vi.fn(async () => "研发群");
	bridge.groupSpeakerLabel = vi.fn(async () => "小明");
	bridge.replyMessage = vi.fn(async () => {});
	return { bridge, chat };
}

describe("QQ 群 @ 事件（GROUP_AT_MESSAGE_CREATE）", () => {
	it("平台已剥离 @ 前缀时，默认 requireMention 也必须进回合", async () => {
		const { bridge, chat } = makeBridge({ requireMention: true });
		await bridge.onInboundMessage(groupEvent({ content: "帮我看看" }), "GROUP_AT_MESSAGE_CREATE");
		expect(chat).toHaveBeenCalledTimes(1);
		expect(chat.mock.calls[0]?.[0]).toMatchObject({ text: "【小明 | msg_id:g-msg-1】帮我看看", title: "研发群" });
	});

	it("eventMentionsBot 认 mentions 数组里的机器人（含 bot:true 与 id 命中）", () => {
		expect(eventMentionsBot({ content: "hi", mentions: [{ bot: true }] }, BOT_ID)).toBe(true);
		expect(eventMentionsBot({ content: "hi", mentions: [{ id: BOT_ID }] }, BOT_ID)).toBe(true);
		expect(eventMentionsBot({ content: ` <@!${BOT_ID}> hi`, mentions: [] }, BOT_ID)).toBe(true);
		expect(eventMentionsBot({ content: "hi", mentions: [{ id: "someone-else" }] }, BOT_ID)).toBe(false);
		expect(eventMentionsBot({ content: "hi" }, BOT_ID)).toBe(false);
	});
});

describe("QQ 群全量事件（GROUP_MESSAGE_CREATE）", () => {
	it("默认只回 @ 我的那条：未 @ 忽略，@ 了进回合", async () => {
		const { bridge, chat } = makeBridge({ requireMention: true });
		await bridge.onInboundMessage(groupEvent({ id: "g-a" }), "GROUP_MESSAGE_CREATE");
		expect(chat).not.toHaveBeenCalled();
		await bridge.onInboundMessage(
			groupEvent({ id: "g-b", mentions: [{ id: BOT_ID, bot: true }] }),
			"GROUP_MESSAGE_CREATE",
		);
		expect(chat).toHaveBeenCalledTimes(1);
	});

	it("requireMention=false 时全量消息都进回合", async () => {
		const { bridge, chat } = makeBridge({ requireMention: false });
		await bridge.onInboundMessage(groupEvent({ id: "g-c" }), "GROUP_MESSAGE_CREATE");
		expect(chat).toHaveBeenCalledTimes(1);
	});

	it("网关分发认得 GROUP_MESSAGE_CREATE（不再静默丢弃）", () => {
		const { bridge } = makeBridge();
		const onInbound = vi.fn(async (_data: any, _eventType: string) => {});
		bridge.onInboundMessage = onInbound;
		bridge.handleGatewayPayload(
			JSON.stringify({ op: 0, s: 7, t: "GROUP_MESSAGE_CREATE", d: groupEvent({ id: "g-d" }) }),
		);
		expect(onInbound).toHaveBeenCalledTimes(1);
		expect(onInbound.mock.calls[0]?.[1]).toBe("GROUP_MESSAGE_CREATE");
	});

	it("同一消息 id 的 @ 事件与全量事件共用一个入站幂等键", async () => {
		const { bridge } = makeBridge({ requireMention: false });
		const claims: string[] = [];
		bridge.host = {
			chat: vi.fn(async () => ({ conversationId: "c", runId: "r" })),
			inbox: {
				claim: vi.fn((key: string) => {
					claims.push(key);
					return { status: "new", id: key, attempts: 1 };
				}),
				complete: vi.fn(),
				fail: vi.fn(),
			},
		} as any;
		await bridge.onInboundMessage(groupEvent({ id: "same-id" }), "GROUP_AT_MESSAGE_CREATE");
		await bridge.onInboundMessage(groupEvent({ id: "same-id" }), "GROUP_MESSAGE_CREATE");
		expect(claims).toEqual(["msg:group:same-id", "msg:group:same-id"]);
	});
});

describe("QQ 身份显示（昵称优先，不直接露 openid / hash）", () => {
	it("单聊标题用昵称，最近聊天记下可读标签而不是裸 openid", async () => {
		const { bridge, chat } = makeBridge({ requireMention: false });
		await bridge.onInboundMessage(
			{ id: "c2c-name", author: { user_openid: "u-abcdef", username: "小红" }, content: "你好" },
			"C2C_MESSAGE_CREATE",
		);
		expect(chat.mock.calls[0]?.[0]).toMatchObject({ title: "QQ 私聊 小红" });
		const recent = bridge.getRecentChats()[0];
		expect(recent.authorLabel).toContain("小红");
		expect(recent.authorLabel).not.toBe(recent.authorId);
	});

	it("群聊最近聊天用「群名 · 昵称」，不再是一串 hash", async () => {
		const { bridge } = makeBridge({ requireMention: false });
		await bridge.onInboundMessage(groupEvent({ id: "g-name" }), "GROUP_AT_MESSAGE_CREATE");
		const recent = bridge.getRecentChats()[0];
		expect(recent.authorLabel).toBe("研发群 · 【小明】");
		expect(recent.authorLabel).not.toBe(recent.authorId);
	});

	it("同一个人的昵称能跨场景复用（union_openid 一致）", () => {
		const { bridge } = makeBridge();
		bridge.rememberPeerName(["union-1", "group-member-1"], "小明");
		expect(bridge.lookupPeerName(["union-1"])).toBe("小明");
		expect(bridge.lookupPeerName(["dm-openid", "union-1"])).toBe("小明");
	});
});

describe("QQ 群消息身份与白名单", () => {
	it("白名单按群 member_openid 命中即放行（allowAllSenders=false）", async () => {
		const { bridge, chat } = makeBridge({
			allowAllSenders: false,
			allowedUsers: ["member-1"],
			requireMention: false,
		});
		await bridge.onInboundMessage(groupEvent(), "GROUP_AT_MESSAGE_CREATE");
		expect(chat).toHaveBeenCalledTimes(1);
	});

	it("allowAllSenders=false 且不在白名单时拦截（即使白名单非空）", async () => {
		const { bridge, chat } = makeBridge({
			allowAllSenders: false,
			allowedUsers: ["someone-else"],
			requireMention: false,
		});
		await bridge.onInboundMessage(groupEvent({ id: "g-blocked" }), "GROUP_AT_MESSAGE_CREATE");
		expect(chat).not.toHaveBeenCalled();
		expect(bridge.status.blockedSenders?.some((b: any) => b.id === "member-1")).toBe(true);
	});

	it("allowAllSenders=true 时任何人（群/私聊）都放行，不被遗留白名单反压", async () => {
		const { bridge, chat } = makeBridge({
			allowAllSenders: true,
			allowedUsers: ["only-someone-else"],
			requireMention: false,
		});
		await bridge.onInboundMessage(groupEvent({ id: "g-open" }), "GROUP_AT_MESSAGE_CREATE");
		expect(chat).toHaveBeenCalledTimes(1);
		const c2c = { id: "c2c-1", author: { user_openid: "u-999" }, content: "单聊" };
		await bridge.onInboundMessage(c2c, "C2C_MESSAGE_CREATE");
		expect(chat).toHaveBeenCalledTimes(2);
	});
});
