/**
 * keel 模型请求「瞬时失败重试」的守卫：
 * 429 / 超时 / 5xx 不该把一轮对话直接打死，也不该把空失败回复写进上下文；
 * 已吐增量、非可重试错误、已中止、上下文溢出时必须照旧一次就收。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	AgentSession,
	PiAiTransport,
	PluginHost,
	isRetryableModelError,
	modelRetryDelayMs,
	normalizeMaxRetries,
	runTurnLoop,
	shouldRetryModelStep,
	type ModelTransport,
	type PromptComposer,
	type StreamChunk,
	type ToolRegistry,
	type TurnEvent,
} from "../../keel-engine/src/index.js";
import { testKeelProfile } from "../helpers/keel-test-profile.js";
import { KeelAgentDriver } from "../../server/keel-engine/index.js";

describe("model retry policy (single source)", () => {
	it("treats 429 / timeouts / 5xx / transport drops as transient", () => {
		expect(
			isRetryableModelError(
				'429: {"type":"server_error","message":"The inference service is overloaded. Please try again later."}',
			),
		).toBe(true);
		expect(
			isRetryableModelError(
				'Request timed out. Node.js fetch timed out waiting for response headers; ...: HTTP/2: "headers timeout after 300000" (UND_ERR_HEADERS_TIMEOUT)',
			),
		).toBe(true);
		expect(isRetryableModelError("503 Service Unavailable")).toBe(true);
		expect(isRetryableModelError("overloaded_error")).toBe(true);
		expect(isRetryableModelError("Connection error.")).toBe(true);
		expect(isRetryableModelError("read ECONNRESET")).toBe(true);
		expect(isRetryableModelError("Stream ended without a final message")).toBe(true);
	});

	it("keeps deterministic failures non-retryable (4xx / model missing / context overflow)", () => {
		expect(isRetryableModelError("400: invalid request")).toBe(false);
		expect(isRetryableModelError("401: invalid api key")).toBe(false);
		expect(isRetryableModelError("404: not found")).toBe(false);
		expect(isRetryableModelError("Model not found: opencode-go/ghost")).toBe(false);
		expect(isRetryableModelError("prompt is too long: 250000 tokens > 200000 maximum")).toBe(false);
		expect(isRetryableModelError("")).toBe(false);
		expect(isRetryableModelError(undefined)).toBe(false);
	});

	it("never retries a step that already streamed, overflowed or was aborted", () => {
		const base = { stopReason: "error", errorMessage: "429: overloaded", retries: 0, maxRetries: 3 } as const;
		expect(shouldRetryModelStep({ ...base, streamed: false, overflow: false, aborted: false })).toBe(true);
		expect(shouldRetryModelStep({ ...base, streamed: true, overflow: false, aborted: false })).toBe(false);
		expect(shouldRetryModelStep({ ...base, streamed: false, overflow: true, aborted: false })).toBe(false);
		expect(shouldRetryModelStep({ ...base, streamed: false, overflow: false, aborted: true })).toBe(false);
		expect(shouldRetryModelStep({ ...base, streamed: false, overflow: false, aborted: false, retries: 3 })).toBe(false);
		expect(
			shouldRetryModelStep({ ...base, stopReason: "stop", streamed: false, overflow: false, aborted: false }),
		).toBe(false);
	});

	it("backs off exponentially, capped at 8s, and normalizes the retry count", () => {
		expect(modelRetryDelayMs(0, () => 0)).toBe(500);
		expect(modelRetryDelayMs(1, () => 0)).toBe(1000);
		expect(modelRetryDelayMs(3, () => 0)).toBe(4000);
		expect(modelRetryDelayMs(10, () => 0)).toBe(8000);
		expect(normalizeMaxRetries(undefined)).toBe(0);
		expect(normalizeMaxRetries(-3)).toBe(0);
		expect(normalizeMaxRetries(5)).toBe(5);
		expect(normalizeMaxRetries(1e6)).toBe(100);
	});
});

describe("keel turn loop transient retry", () => {
	let workspace: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "keel-retry-test-"));
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	function createFauxSetup() {
		const faux = fauxProvider({ provider: "faux-retry", models: [{ id: "m1", name: "Faux M1" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		return { faux, models, modelRef: { provider: "faux-retry", id: "m1" } };
	}

	it("retries a transient 429 and finishes the same step without committing the failed reply", async () => {
		const { faux, models, modelRef } = createFauxSetup();
		faux.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "429: overloaded, try again later" }),
			fauxAssistantMessage("recovered"),
		]);
		const host = new PluginHost(testKeelProfile({ cwd: workspace, transport: { models } }));
		await host.start();

		const session = new AgentSession({
			host,
			model: modelRef,
			getRetrySettings: () => ({ maxRetries: 2, delayMs: () => 0 }),
		});
		const events: TurnEvent[] = [];
		session.subscribe((ev) => events.push(ev));

		const result = await session.submit("hi");

		expect(result.finalMessage?.stopReason).toBe("stop");
		expect(result.finalMessage?.content[0]).toEqual({ type: "text", text: "recovered" });
		expect(result.steps).toBe(1);
		const retries = events.filter((e) => e.type === "model_retry");
		expect(retries).toHaveLength(1);
		expect(retries[0]).toMatchObject({ attempt: 1, maxRetries: 2, errorMessage: "429: overloaded, try again later" });
		// 重试发生在落账之前：上下文里只有 user + 最终那条 assistant。
		expect(session.getMessages()).toHaveLength(2);

		await session.dispose();
		await host.dispose();
	});

	it("gives up after maxRetries and surfaces the error as before", async () => {
		const { faux, models, modelRef } = createFauxSetup();
		faux.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "429: overloaded" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "429: overloaded" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "429: overloaded" }),
		]);
		const host = new PluginHost(testKeelProfile({ cwd: workspace, transport: { models } }));
		await host.start();

		const session = new AgentSession({
			host,
			model: modelRef,
			getRetrySettings: () => ({ maxRetries: 2, delayMs: () => 0 }),
		});
		const events: TurnEvent[] = [];
		session.subscribe((ev) => events.push(ev));

		const result = await session.submit("hi");

		expect(result.finalMessage?.stopReason).toBe("error");
		expect(result.finalMessage?.errorMessage).toBe("429: overloaded");
		expect(events.filter((e) => e.type === "model_retry")).toHaveLength(2);
		expect(session.getMessages()).toHaveLength(2);

		await session.dispose();
		await host.dispose();
	});

	it("does not retry a deterministic 400 and leaves the error visible", async () => {
		const { faux, models, modelRef } = createFauxSetup();
		faux.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "400: bad request" }),
			fauxAssistantMessage("must never be reached"),
		]);
		const host = new PluginHost(testKeelProfile({ cwd: workspace, transport: { models } }));
		await host.start();

		const session = new AgentSession({
			host,
			model: modelRef,
			getRetrySettings: () => ({ maxRetries: 3, delayMs: () => 0 }),
		});
		const events: TurnEvent[] = [];
		session.subscribe((ev) => events.push(ev));

		const result = await session.submit("hi");

		expect(result.finalMessage?.stopReason).toBe("error");
		expect(result.finalMessage?.errorMessage).toBe("400: bad request");
		expect(events.filter((e) => e.type === "model_retry")).toHaveLength(0);

		await session.dispose();
		await host.dispose();
	});

	it("wires the host retryMaxAttempts setting all the way into the turn loop", async () => {
		const { faux, models, modelRef } = createFauxSetup();
		faux.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "429: overloaded" }),
			fauxAssistantMessage("after retry"),
		]);
		const driver = new KeelAgentDriver(workspace, {
			dataDir: workspace,
			transport: new PiAiTransport({ models }),
			getSettings: () => ({ retryMaxAttempts: 1 }),
		});
		await driver.setModel(`${modelRef.provider}/${modelRef.id}`);

		let text = "";
		const retries: Array<{ attempt: number; maxRetries: number }> = [];
		const errors: string[] = [];
		await driver.sendPrompt("hi", undefined, {
			onTextDelta: (delta) => {
				text += delta;
			},
			onThinkingDelta: () => {},
			onToolStart: () => {},
			onToolEnd: () => {},
			onTurnComplete: () => {},
			onRetry: (info) => retries.push({ attempt: info.attempt, maxRetries: info.maxRetries }),
			onError: (err) => errors.push(String(err)),
		});

		expect(errors).toEqual([]);
		expect(retries).toEqual([{ attempt: 1, maxRetries: 1 }]);
		expect(text).toBe("after retry");
		await driver.dispose();
	});

	it("does not retry once the failed attempt already streamed deltas (no duplicated UI text)", async () => {
		const attempts: StreamChunk[][] = [
			[
				{ type: "text_delta", delta: "half an answer" },
				{
					type: "done",
					message: {
						role: "assistant",
						content: [],
						stopReason: "error",
						errorMessage: "429: overloaded",
						timestamp: 1,
					},
				},
			],
			[
				{
					type: "done",
					message: { role: "assistant", content: [{ type: "text", text: "second" }], stopReason: "stop", timestamp: 2 },
				},
			],
		];
		let calls = 0;
		const transport = {
			stream: () =>
				(async function* () {
					for (const chunk of attempts[calls++] ?? []) yield chunk;
				})(),
			isContextOverflow: () => false,
			getModelInfo: () => undefined,
			listModels: async () => [],
			validateToolArgs: (_tool: unknown, _id: string, args: Record<string, unknown>) => args,
		} as unknown as ModelTransport;

		const events: TurnEvent[] = [];
		const result = await runTurnLoop({
			sessionId: "s1",
			transport,
			tools: {
				resolveActive: () => ({ schemas: [], guidelines: [] }),
				get: () => undefined,
				execute: async () => ({ content: [] }),
			} as unknown as ToolRegistry,
			promptComposer: { compose: () => "sys" } as unknown as PromptComposer,
			getModel: () => ({ provider: "p", id: "m" }),
			getPolicy: () => ({}),
			messages: [],
			drainSteer: () => [],
			onEvent: (ev) => events.push(ev),
			signal: new AbortController().signal,
			maxRetries: 3,
			retryDelayMs: () => 0,
		});

		expect(calls).toBe(1);
		expect(result.finalMessage?.stopReason).toBe("error");
		expect(events.filter((e) => e.type === "model_retry")).toHaveLength(0);
	});

	it("stops retrying when the run is aborted during the backoff", async () => {
		const attempts: StreamChunk[][] = [
			[
				{
					type: "done",
					message: {
						role: "assistant",
						content: [],
						stopReason: "error",
						errorMessage: "429: overloaded",
						timestamp: 1,
					},
				},
			],
			[{ type: "done", message: { role: "assistant", content: [], stopReason: "stop", timestamp: 2 } }],
		];
		let calls = 0;
		const transport = {
			stream: () =>
				(async function* () {
					for (const chunk of attempts[calls++] ?? []) yield chunk;
				})(),
			isContextOverflow: () => false,
			getModelInfo: () => undefined,
			listModels: async () => [],
			validateToolArgs: (_tool: unknown, _id: string, args: Record<string, unknown>) => args,
		} as unknown as ModelTransport;
		const abort = new AbortController();

		const result = await runTurnLoop({
			sessionId: "s2",
			transport,
			tools: {
				resolveActive: () => ({ schemas: [], guidelines: [] }),
				get: () => undefined,
				execute: async () => ({ content: [] }),
			} as unknown as ToolRegistry,
			promptComposer: { compose: () => "sys" } as unknown as PromptComposer,
			getModel: () => ({ provider: "p", id: "m" }),
			getPolicy: () => ({}),
			messages: [],
			drainSteer: () => [],
			onEvent: (ev) => {
				if (ev.type === "model_retry") abort.abort();
			},
			signal: abort.signal,
			maxRetries: 3,
			retryDelayMs: () => 60_000,
		});

		expect(calls).toBe(1);
		expect(result.finalMessage?.stopReason).toBe("error");
	});
});
