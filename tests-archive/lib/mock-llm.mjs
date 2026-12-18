import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * 可编程的本地 OpenAI-compatible Mock LLM 服务器（支持 SSE 流式、tool_calls 与错误注入）。
 * 用于在离线 E2E 测试中确定性地驱动完整的 AI 对话、工具调用与错误恢复链路。
 */
export async function startMockLlmServer({ port = 0, host = "127.0.0.1" } = {}) {
	/** @type {Array<{ match?: string | RegExp, sticky?: boolean, nonStream?: boolean, text?: string, chunks?: string[], delayMs?: number, status?: number, errorBody?: unknown, toolCalls?: Array<{ id: string, name: string, arguments: string }> }>} */
	const queue = [];
	/** @type {unknown[]} */
	const requests = [];

	const server = createServer(async (req, res) => {
		if (req.method === "GET" && req.url === "/health") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true }));
			return;
		}
		if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: `Unknown route ${req.method} ${req.url}` } }));
			return;
		}

		let raw = "";
		for await (const chunk of req) raw += chunk;
		let body = {};
		try {
			body = JSON.parse(raw || "{}");
		} catch {}
		requests.push(body);

		const isStream = body.stream !== false;
		const messagesBlob = JSON.stringify(body.messages ?? []);
		const idx = queue.findIndex((item) => {
			if (isStream === false && item.nonStream !== true) return false;
			if (!item.match) return true;
			return typeof item.match === "string" ? messagesBlob.includes(item.match) : item.match.test(messagesBlob);
		});
		const step =
			idx >= 0 ? (queue[idx].sticky ? queue[idx] : queue.splice(idx, 1)[0]) : { text: "Mock LLM default reply." };
		if (step.status && step.status >= 400) {
			res.writeHead(step.status, { "content-type": "application/json" });
			res.end(JSON.stringify(step.errorBody ?? { error: { message: `Mock error ${step.status}` } }));
			return;
		}

		const id = `chatcmpl-mock-${Date.now()}`;
		const model = typeof body.model === "string" ? body.model : "mock-gpt";
		const stream = body.stream !== false;
		const delayMs = step.delayMs ?? 15;

		if (!stream) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					id,
					object: "chat.completion",
					created: Math.floor(Date.now() / 1000),
					model,
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: step.text ?? (step.chunks ?? []).join("") },
							finish_reason: "stop",
						},
					],
				}),
			);
			return;
		}

		res.writeHead(200, {
			"content-type": "text/event-stream; charset=utf-8",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});

		const sendEvent = (payload) => {
			res.write(`data: ${JSON.stringify(payload)}\n\n`);
		};

		sendEvent({
			id,
			object: "chat.completion.chunk",
			model,
			choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
		});

		if (step.toolCalls?.length) {
			for (let i = 0; i < step.toolCalls.length; i++) {
				const tc = step.toolCalls[i];
				sendEvent({
					id,
					object: "chat.completion.chunk",
					model,
					choices: [
						{
							index: 0,
							delta: {
								tool_calls: [
									{
										index: i,
										id: tc.id,
										type: "function",
										function: { name: tc.name, arguments: tc.arguments },
									},
								],
							},
							finish_reason: null,
						},
					],
				});
				if (delayMs > 0) await sleep(delayMs);
			}
			sendEvent({
				id,
				object: "chat.completion.chunk",
				model,
				choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
			});
		} else {
			const chunks =
				step.chunks && step.chunks.length > 0 ? step.chunks : ((step.text ?? "").match(/.{1,12}/gs) ?? [""]);
			for (const piece of chunks) {
				sendEvent({
					id,
					object: "chat.completion.chunk",
					model,
					choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
				});
				if (delayMs > 0) await sleep(delayMs);
			}
			sendEvent({
				id,
				object: "chat.completion.chunk",
				model,
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			});
		}

		res.write("data: [DONE]\n\n");
		res.end();
	});

	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, () => resolve());
	});
	const addr = server.address();
	const actualPort = typeof addr === "object" && addr ? addr.port : port;
	const baseUrl = `http://${host}:${actualPort}/v1`;

	return {
		baseUrl,
		port: actualPort,
		requests,
		enqueue(step) {
			queue.push(step);
		},
		clear() {
			queue.length = 0;
			requests.length = 0;
		},
		async close() {
			await new Promise((resolve) => server.close(() => resolve()));
		},
	};
}
