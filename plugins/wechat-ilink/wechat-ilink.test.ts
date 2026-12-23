import { describe, expect, it } from "vitest";
import { classifyWechatDeliveryError, formatWechatRunReply, peerAccountId, resolvePeerSession } from "./index.mjs";

describe("wechat-ilink: 出站错误分类", () => {
	it("网络 / 限流 / 鉴权 / 内容拒绝分别归类", () => {
		expect(classifyWechatDeliveryError(new Error("fetch failed"))).toBe("network");
		expect(classifyWechatDeliveryError(new Error("HTTP 429 too many requests"))).toBe("rate_limited");
		expect(classifyWechatDeliveryError(new Error("401 unauthorized"))).toBe("auth");
		expect(classifyWechatDeliveryError(new Error("invalid token"))).toBe("auth");
		expect(classifyWechatDeliveryError(new Error("content rejected by filter"))).toBe("rejected");
		expect(classifyWechatDeliveryError(new Error("boom"))).toBe("unknown");
	});
});

describe("wechat-ilink: 一轮结局的文案", () => {
	it("正常有正文原样返回", () => {
		expect(formatWechatRunReply({ text: "完成。", stopReason: "stop" })).toBe("完成。");
	});
	it("正常但无正文不伪装成失败", () => {
		expect(formatWechatRunReply({ text: "", stopReason: "stop" })).toBe("✅ 任务已完成（无文本输出）。");
	});
	it("失败带原因，绝不显示「已完成」", () => {
		const out = formatWechatRunReply({ text: "", stopReason: "error", errorMessage: "模型 403" });
		expect(out).toContain("任务执行失败");
		expect(out).toContain("模型 403");
		expect(out).not.toContain("已完成");
	});
	it("失败但有半截正文时保留正文并追加失败说明", () => {
		const out = formatWechatRunReply({ text: "写了一半", stopReason: "error", errorMessage: "超时" });
		expect(out.startsWith("写了一半")).toBe(true);
		expect(out).toContain("任务执行失败");
	});
	it("中止明确说明已停止", () => {
		expect(formatWechatRunReply({ text: "", stopReason: "aborted" })).toBe("⏹️ 任务已停止。");
	});
	it("剥离内部控制 marker", () => {
		expect(formatWechatRunReply({ text: "结果[[todo:new:下一步]]", stopReason: "stop" })).toBe("结果");
	});
});

describe("wechat-ilink: 会话账号", () => {
	it("同 peer 同代次稳定，不同代次隔离", () => {
		expect(peerAccountId("wx_user")).toBe(peerAccountId("wx_user", 0));
		expect(peerAccountId("wx_user", 1)).not.toBe(peerAccountId("wx_user", 0));
	});
});

describe("wechat-ilink: 会话文件续开", () => {
	const sessions = { wx_user: { sessionId: "s-1.jsonl", epoch: 2 } };
	it("同一代次续开同一条会话", () => {
		expect(resolvePeerSession(sessions, "wx_user", 2)).toBe("s-1.jsonl");
	});
	it("代次变化（/new、换目录/模型）后不再接回旧上下文", () => {
		expect(resolvePeerSession(sessions, "wx_user", 3)).toBe("");
	});
	it("未登录/未配对时安全返回空", () => {
		expect(resolvePeerSession(sessions, "wx_other", 2)).toBe("");
		expect(resolvePeerSession(undefined, "wx_user", 2)).toBe("");
	});
});
