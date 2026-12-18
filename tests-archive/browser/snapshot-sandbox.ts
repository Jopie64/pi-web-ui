import type { ClientMessage, ServerMessage } from "../../web/src/types.js";

type WsListener = (ev: Event | MessageEvent | CloseEvent) => void;

/**
 * 内存级 WebSocket 快照沙盒：在真实 Chromium 里替换 `globalThis.WebSocket`，
 * 让前端组件/完整 App 在零后端进程下接收确定性的 `ServerMessage` 快照帧。
 */
export class InMemoryWsSandbox {
	readonly sent: ClientMessage[] = [];
	readonly sockets: MockBrowserWebSocket[] = [];
	private readonly OriginalWebSocket = globalThis.WebSocket;
	private installed = false;

	install(): this {
		if (this.installed) return this;
		this.installed = true;
		const sandbox = this;

		class SandboxWebSocket extends MockBrowserWebSocket {
			constructor(url: string | URL, protocols?: string | string[]) {
				super(url, protocols, sandbox);
				sandbox.sockets.push(this);
				queueMicrotask(() => this.open());
			}
		}

		globalThis.WebSocket = SandboxWebSocket as unknown as typeof WebSocket;
		return this;
	}

	/** 向所有已打开的连接推送一条服务端协议消息（如 state 快照或流式 delta）。 */
	pushServerMessage(msg: ServerMessage): void {
		const payload = JSON.stringify(msg);
		for (const sock of this.sockets) {
			sock.receive(payload);
		}
	}

	/** 模拟网络闪断，用于测试前端重连与 rev 增量续传。 */
	simulateClose(code = 1006, reason = "network_drop"): void {
		for (const sock of this.sockets) {
			sock.forceClose(code, reason);
		}
	}

	dispose(): void {
		if (!this.installed) return;
		this.installed = false;
		globalThis.WebSocket = this.OriginalWebSocket;
		this.sockets.length = 0;
		this.sent.length = 0;
	}
}

/**
 * 轻量级 HTTP/fetch 沙盒：拦截完整 `App` 启动时发起的 `/api/*`、`/themes/*`、`/plugins/*` 请求，
 * 返回确定性的空/最小 JSON 响应，避免无后端环境下产生网络噪音或挂载阻塞。
 */
export class InMemoryFetchSandbox {
	readonly requests: string[] = [];
	private readonly OriginalFetch = globalThis.fetch;
	private installed = false;

	install(routes: Record<string, unknown> = {}): this {
		if (this.installed) return this;
		this.installed = true;
		const sandbox = this;

		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const path = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0] ?? url;
			sandbox.requests.push(`${init?.method ?? "GET"} ${path}`);

			if (path in routes) {
				return new Response(JSON.stringify(routes[path]), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (path === "/api/health") {
				return new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (path.startsWith("/api/") || path.startsWith("/themes") || path.startsWith("/plugins")) {
				return new Response(JSON.stringify({}), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return sandbox.OriginalFetch(input, init);
		}) as typeof fetch;
		return this;
	}

	dispose(): void {
		if (!this.installed) return;
		this.installed = false;
		globalThis.fetch = this.OriginalFetch;
		this.requests.length = 0;
	}
}

class MockBrowserWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;

	readonly url: string;
	readonly protocol: string;
	readyState = MockBrowserWebSocket.CONNECTING;

	onopen: ((ev: Event) => void) | null = null;
	onmessage: ((ev: MessageEvent) => void) | null = null;
	onclose: ((ev: CloseEvent) => void) | null = null;
	onerror: ((ev: Event) => void) | null = null;

	private readonly listeners = new Map<string, Set<WsListener>>();
	private readonly sandbox: InMemoryWsSandbox;

	constructor(url: string | URL, protocols: string | string[] | undefined, sandbox: InMemoryWsSandbox) {
		this.url = String(url);
		this.protocol = Array.isArray(protocols) ? (protocols[0] ?? "") : (protocols ?? "");
		this.sandbox = sandbox;
	}

	addEventListener(type: string, fn: WsListener): void {
		let set = this.listeners.get(type);
		if (!set) {
			set = new Set();
			this.listeners.set(type, set);
		}
		set.add(fn);
	}

	removeEventListener(type: string, fn: WsListener): void {
		this.listeners.get(type)?.delete(fn);
	}

	send(data: string): void {
		if (this.readyState !== MockBrowserWebSocket.OPEN) return;
		try {
			this.sandbox.sent.push(JSON.parse(data) as ClientMessage);
		} catch {
			// 非 JSON 控制帧忽略
		}
	}

	close(code = 1000, reason = ""): void {
		this.forceClose(code, reason);
	}

	open(): void {
		if (this.readyState !== MockBrowserWebSocket.CONNECTING) return;
		this.readyState = MockBrowserWebSocket.OPEN;
		this.dispatch("open", new Event("open"));
	}

	receive(data: string): void {
		if (this.readyState !== MockBrowserWebSocket.OPEN) return;
		this.dispatch("message", new MessageEvent("message", { data }));
	}

	forceClose(code = 1006, reason = ""): void {
		if (this.readyState === MockBrowserWebSocket.CLOSED) return;
		this.readyState = MockBrowserWebSocket.CLOSED;
		this.dispatch("close", new CloseEvent("close", { code, reason, wasClean: code === 1000 }));
	}

	private dispatch(type: string, ev: Event | MessageEvent | CloseEvent): void {
		const handler =
			type === "open"
				? this.onopen
				: type === "message"
					? this.onmessage
					: type === "close"
						? this.onclose
						: this.onerror;
		handler?.(ev as never);
		for (const fn of this.listeners.get(type) ?? []) {
			fn(ev);
		}
	}
}
