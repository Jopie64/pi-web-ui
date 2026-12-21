/**
 * 浏览器页面 / 手机操控的挂起表：帧发给本客户端连接，Promise 由会话收回。
 *
 * 为什么单列一个邻居文件：两张挂起表、序号与超时清理只服务这对请求-应答，
 * 与对话/轮次的运行态无关；连接状态由端口 `PageCallBridgeHost` 提供。
 */
import type { PageCallRequest, PageCallResult } from "../core/runtime/browser-page-tool.js";
import type { PhoneCallRequest, PhoneCallResult } from "../core/runtime/contracts/phone.js";
import { normalizePhoneBridgeTimeoutMs } from "../core/runtime/domains/ui-bridge/timeout.js";
import type { ServerMessage } from "../../shared/protocol.js";

export interface PageCallBridgeHost {
	send(message: ServerMessage): void;
	/** 当前是否还有已连接的客户端；没有就立即失败，不挂起。 */
	hasActiveClient(): boolean;
}

export class PageCallBridge {
	private readonly pendingPageCalls = new Map<
		string,
		{ resolve: (res: PageCallResult) => void; timer: NodeJS.Timeout }
	>();
	private readonly pendingPhoneCalls = new Map<
		string,
		{ resolve: (res: PhoneCallResult) => void; timer: NodeJS.Timeout }
	>();
	private pageCallSeq = 0;
	private phoneCallSeq = 0;

	pageCall(
		req: PageCallRequest,
		signal: { aborted?: boolean },
		host: PageCallBridgeHost,
		_conversationId?: string,
	): Promise<PageCallResult> {
		if (signal?.aborted) return Promise.resolve({ ok: false, error: "aborted" });
		if (!host.hasActiveClient()) return Promise.resolve({ ok: false, error: "no active client" });
		return new Promise<PageCallResult>((resolve) => {
			const timeoutMs =
				typeof req.timeoutMs === "number" && req.timeoutMs > 0 ? Math.min(req.timeoutMs, 120_000) : 30_000;
			const id = `upage-${++this.pageCallSeq}-${Date.now()}`;
			const timer = setTimeout(() => {
				if (this.pendingPageCalls.delete(id)) {
					resolve({ ok: false, error: "page_request timed out" });
				}
			}, timeoutMs);
			this.pendingPageCalls.set(id, { resolve, timer });
			host.send({ type: "page_request", id, op: req.op, args: req.args, target: req.target, timeoutMs });
		});
	}

	resolvePageCall(id: string, ok: boolean, result?: unknown, error?: string): void {
		const entry = this.pendingPageCalls.get(id);
		if (!entry) return;
		this.pendingPageCalls.delete(id);
		clearTimeout(entry.timer);
		entry.resolve(ok ? { ok: true, result } : { ok: false, error: error?.trim() || "page_request failed" });
	}

	/**
	 * 手机操控的发起端（与 `pageCall` 同一手法）：帧发给本客户端连接，挂起表归会话。
	 * universal 引擎之前只有 `page_request`，`phone` 工具因此没有可调的口——这里补齐。
	 */
	phoneCall(
		req: PhoneCallRequest,
		signal: { aborted?: boolean },
		host: PageCallBridgeHost,
		_conversationId?: string,
	): Promise<PhoneCallResult> {
		if (signal?.aborted) return Promise.resolve({ ok: false, error: "aborted" });
		if (!host.hasActiveClient()) return Promise.resolve({ ok: false, error: "no active client" });
		return new Promise<PhoneCallResult>((resolve) => {
			const timeoutMs = normalizePhoneBridgeTimeoutMs(req.timeoutMs);
			const id = `uphone-${++this.phoneCallSeq}-${Date.now()}`;
			const timer = setTimeout(() => {
				if (this.pendingPhoneCalls.delete(id)) {
					resolve({ ok: false, error: "phone_request timed out" });
				}
			}, timeoutMs);
			this.pendingPhoneCalls.set(id, { resolve, timer });
			host.send({ type: "phone_request", id, op: req.op, args: req.args, timeoutMs });
		});
	}

	resolvePhoneCall(id: string, ok: boolean, result?: unknown, error?: string): void {
		const entry = this.pendingPhoneCalls.get(id);
		if (!entry) return;
		this.pendingPhoneCalls.delete(id);
		clearTimeout(entry.timer);
		entry.resolve(ok ? { ok: true, result } : { ok: false, error: error?.trim() || "phone_request failed" });
	}

	/** 会话销毁：所有等待中的请求立即以 `disposed` 收尾。 */
	dispose(): void {
		for (const entry of this.pendingPageCalls.values()) {
			clearTimeout(entry.timer);
			entry.resolve({ ok: false, error: "disposed" });
		}
		this.pendingPageCalls.clear();
		for (const entry of this.pendingPhoneCalls.values()) {
			clearTimeout(entry.timer);
			entry.resolve({ ok: false, error: "disposed" });
		}
		this.pendingPhoneCalls.clear();
	}
}
