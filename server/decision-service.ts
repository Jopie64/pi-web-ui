import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

export type DecisionProviderKind = "builtin" | "jev" | "openai-json";

export type DecisionQuestion =
	| {
			type: "noul";
			prompt: string;
	  }
	| {
			type: "choice";
			prompt: string;
			options: string[];
	  }
	| {
			type: "score";
			prompt: string;
			range?: [number, number];
	  };

export interface DecisionRequest {
	state: unknown;
	questions: Record<string, DecisionQuestion>;
	model?: string;
	timeoutMs?: number;
}

export interface DecisionAnswer {
	answer: boolean | string | number | null;
	probability?: number;
	confidence?: number;
	reason?: string;
}

export interface DecisionResult {
	ok: boolean;
	answers: Record<string, DecisionAnswer>;
	provider?: DecisionProviderKind;
	model?: string;
	latencyMs?: number;
	error?: string;
}

export interface DecisionBatchItem extends DecisionRequest {
	id?: string;
}

export interface DecisionBatchResult {
	ok: boolean;
	results: Array<DecisionResult & { id?: string }>;
	error?: string;
}

export interface DecisionSettings {
	decisionProvider?: DecisionProviderKind;
	decisionModel?: string | null;
	decisionEndpoint?: string | null;
	decisionApiKey?: string | null;
}

export interface DecisionEnv {
	settings: () => DecisionSettings;
	completeLlm?: (req: {
		prompt: string;
		system?: string;
		model?: string;
		maxChars?: number;
		timeoutMs?: number;
	}) => Promise<{ ok: boolean; text?: string; model?: string; error?: string }>;
	fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_BATCH_CONCURRENCY = 6;

function clampTimeout(ms: number | undefined): number {
	const raw = Number(ms);
	if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_TIMEOUT_MS;
	return Math.max(1000, Math.min(MAX_TIMEOUT_MS, Math.round(raw)));
}

function serializeState(state: unknown): string {
	if (typeof state === "string") return state;
	try {
		return JSON.stringify(state ?? {});
	} catch {
		return String(state ?? "");
	}
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
	const trimmed = String(raw || "").trim();
	if (!trimmed) return null;
	const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const candidate = fenced ? fenced[1].trim() : trimmed;
	try {
		const parsed = JSON.parse(candidate);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
	} catch {
		const start = candidate.indexOf("{");
		const end = candidate.lastIndexOf("}");
		if (start >= 0 && end > start) {
			try {
				const parsed = JSON.parse(candidate.slice(start, end + 1));
				return parsed && typeof parsed === "object" && !Array.isArray(parsed)
					? (parsed as Record<string, unknown>)
					: null;
			} catch {
				return null;
			}
		}
		return null;
	}
}

function normalizeAnswerEntry(q: DecisionQuestion, raw: unknown): DecisionAnswer {
	if (raw && typeof raw === "object" && !Array.isArray(raw)) {
		const r = raw as Record<string, unknown>;
		const prob = typeof r.probability === "number" ? r.probability : undefined;
		const conf = typeof r.confidence === "number" ? r.confidence : undefined;
		const reason = typeof r.reason === "string" ? r.reason : undefined;
		let answer: boolean | string | number | null = null;
		if (q.type === "noul") {
			if (typeof r.answer === "boolean") answer = r.answer;
			else if (typeof r.value === "boolean") answer = r.value;
			else if (typeof prob === "number") answer = prob >= 0.5;
			else if (typeof r.answer === "string") answer = r.answer.toLowerCase() === "true" || r.answer === "yes";
		} else if (q.type === "score") {
			const num = Number(r.answer ?? r.score ?? r.value);
			answer = Number.isFinite(num) ? num : null;
		} else {
			const val = r.answer ?? r.choice ?? r.value;
			answer = typeof val === "string" ? val : val !== undefined && val !== null ? String(val) : null;
		}
		return {
			answer,
			...(prob !== undefined ? { probability: prob } : {}),
			...(conf !== undefined ? { confidence: conf } : {}),
			...(reason ? { reason } : {}),
		};
	}
	if (q.type === "noul") {
		if (typeof raw === "boolean") return { answer: raw, probability: raw ? 1 : 0, confidence: 1 };
		if (typeof raw === "number") return { answer: raw >= 0.5, probability: raw };
		if (typeof raw === "string") {
			const yes = raw.trim().toLowerCase() === "true" || raw.trim().toLowerCase() === "yes";
			return { answer: yes, probability: yes ? 1 : 0 };
		}
	}
	if (q.type === "score") {
		const num = Number(raw);
		return { answer: Number.isFinite(num) ? num : null };
	}
	if (typeof raw === "string") return { answer: raw };
	return { answer: null };
}

function normalizeAnswersMap(
	questions: Record<string, DecisionQuestion>,
	rawMap: Record<string, unknown>,
): Record<string, DecisionAnswer> {
	const out: Record<string, DecisionAnswer> = {};
	for (const [key, q] of Object.entries(questions)) {
		out[key] = normalizeAnswerEntry(q, rawMap[key]);
	}
	return out;
}

function buildBuiltinPrompt(req: DecisionRequest): { system: string; prompt: string } {
	const schemaLines = Object.entries(req.questions).map(([key, q]) => {
		if (q.type === "noul") {
			return `- "${key}" (boolean): ${q.prompt} -> return {"answer": boolean, "probability": 0..1, "confidence": 0..1}`;
		}
		if (q.type === "choice") {
			return `- "${key}" (choice from ${JSON.stringify(q.options)}): ${q.prompt} -> return {"answer": string, "confidence": 0..1}`;
		}
		const [min, max] = q.range ?? [0, 10];
		return `- "${key}" (number in [${min}, ${max}]): ${q.prompt} -> return {"answer": number, "confidence": 0..1}`;
	});
	return {
		system:
			"You are a fast, strict decision classifier. Output ONLY a valid JSON object mapping each question key to its structured decision object. No markdown, no prose.",
		prompt: `State:\n${serializeState(req.state)}\n\nQuestions:\n${schemaLines.join("\n")}\n\nRespond with JSON only:`,
	};
}

async function evaluateViaJev(
	req: DecisionRequest,
	cfg: DecisionSettings,
	fetchImpl: typeof fetch,
): Promise<DecisionResult> {
	const endpoint = String(cfg.decisionEndpoint || "").trim();
	if (!endpoint) return { ok: false, answers: {}, provider: "jev", error: "decisionEndpoint is not configured" };
	const startedAt = Date.now();
	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(), clampTimeout(req.timeoutMs));
	try {
		const headers: Record<string, string> = { "Content-Type": "application/json" };
		const apiKey = String(cfg.decisionApiKey || "").trim();
		if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
		const res = await fetchImpl(endpoint, {
			method: "POST",
			headers,
			body: JSON.stringify({
				state: req.state,
				questions: req.questions,
				...(req.model || cfg.decisionModel ? { model: req.model || cfg.decisionModel } : {}),
			}),
			signal: ac.signal,
		});
		if (!res.ok) {
			const body = await res.text().catch(() => "");
			return {
				ok: false,
				answers: {},
				provider: "jev",
				latencyMs: Date.now() - startedAt,
				error: `Jev endpoint HTTP ${res.status}: ${body.slice(0, 200)}`,
			};
		}
		const data = (await res.json()) as Record<string, unknown>;
		const rawAnswers = (data.answers ?? data.decisions ?? data.results ?? data) as Record<string, unknown>;
		if (!rawAnswers || typeof rawAnswers !== "object") {
			return { ok: false, answers: {}, provider: "jev", error: "Invalid Jev JSON payload" };
		}
		return {
			ok: true,
			answers: normalizeAnswersMap(req.questions, rawAnswers),
			provider: "jev",
			...(typeof data.model === "string" ? { model: data.model } : {}),
			latencyMs: Date.now() - startedAt,
		};
	} catch (err) {
		return {
			ok: false,
			answers: {},
			provider: "jev",
			latencyMs: Date.now() - startedAt,
			error: (err as Error).message,
		};
	} finally {
		clearTimeout(timer);
	}
}

async function evaluateViaOpenAiJson(
	req: DecisionRequest,
	cfg: DecisionSettings,
	fetchImpl: typeof fetch,
): Promise<DecisionResult> {
	const endpoint = String(cfg.decisionEndpoint || "").trim();
	if (!endpoint)
		return { ok: false, answers: {}, provider: "openai-json", error: "decisionEndpoint is not configured" };
	const startedAt = Date.now();
	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(), clampTimeout(req.timeoutMs));
	try {
		const { system, prompt } = buildBuiltinPrompt(req);
		const headers: Record<string, string> = { "Content-Type": "application/json" };
		const apiKey = String(cfg.decisionApiKey || "").trim();
		if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
		const model = String(req.model || cfg.decisionModel || "").trim();
		const res = await fetchImpl(endpoint, {
			method: "POST",
			headers,
			body: JSON.stringify({
				...(model ? { model } : {}),
				temperature: 0,
				response_format: { type: "json_object" },
				messages: [
					{ role: "system", content: system },
					{ role: "user", content: prompt },
				],
			}),
			signal: ac.signal,
		});
		if (!res.ok) {
			const body = await res.text().catch(() => "");
			return {
				ok: false,
				answers: {},
				provider: "openai-json",
				latencyMs: Date.now() - startedAt,
				error: `Decision HTTP ${res.status}: ${body.slice(0, 200)}`,
			};
		}
		const data = (await res.json()) as {
			model?: string;
			choices?: Array<{ message?: { content?: string } }>;
		};
		const content = data?.choices?.[0]?.message?.content ?? "";
		const parsed = extractJsonObject(content);
		if (!parsed) {
			return {
				ok: false,
				answers: {},
				provider: "openai-json",
				latencyMs: Date.now() - startedAt,
				error: "Decision model did not return valid JSON",
			};
		}
		return {
			ok: true,
			answers: normalizeAnswersMap(req.questions, parsed),
			provider: "openai-json",
			...(typeof data.model === "string" ? { model: data.model } : model ? { model } : {}),
			latencyMs: Date.now() - startedAt,
		};
	} catch (err) {
		return {
			ok: false,
			answers: {},
			provider: "openai-json",
			latencyMs: Date.now() - startedAt,
			error: (err as Error).message,
		};
	} finally {
		clearTimeout(timer);
	}
}

async function evaluateViaBuiltin(
	req: DecisionRequest,
	cfg: DecisionSettings,
	env: DecisionEnv,
): Promise<DecisionResult> {
	if (!env.completeLlm) {
		return { ok: false, answers: {}, provider: "builtin", error: "Host LLM completion is not available" };
	}
	const startedAt = Date.now();
	const { system, prompt } = buildBuiltinPrompt(req);
	const model = String(req.model || cfg.decisionModel || "").trim() || undefined;
	const res = await env.completeLlm({
		system,
		prompt,
		...(model ? { model } : {}),
		maxChars: 4000,
		timeoutMs: clampTimeout(req.timeoutMs),
	});
	if (!res.ok) {
		return {
			ok: false,
			answers: {},
			provider: "builtin",
			latencyMs: Date.now() - startedAt,
			error: res.error || "Decision LLM failed",
		};
	}
	const parsed = extractJsonObject(res.text || "");
	if (!parsed) {
		return {
			ok: false,
			answers: {},
			provider: "builtin",
			...(res.model ? { model: res.model } : {}),
			latencyMs: Date.now() - startedAt,
			error: "Decision LLM did not return valid JSON",
		};
	}
	return {
		ok: true,
		answers: normalizeAnswersMap(req.questions, parsed),
		provider: "builtin",
		...(res.model ? { model: res.model } : {}),
		latencyMs: Date.now() - startedAt,
	};
}

export async function evaluateDecision(req: DecisionRequest, env: DecisionEnv): Promise<DecisionResult> {
	if (!req || !req.questions || typeof req.questions !== "object" || Object.keys(req.questions).length === 0) {
		return { ok: false, answers: {}, error: "questions must be a non-empty object" };
	}
	const cfg = env.settings();
	const provider: DecisionProviderKind = cfg.decisionProvider ?? "builtin";
	const fetchImpl = env.fetchImpl ?? fetch;
	if (provider === "jev") return evaluateViaJev(req, cfg, fetchImpl);
	if (provider === "openai-json") return evaluateViaOpenAiJson(req, cfg, fetchImpl);
	return evaluateViaBuiltin(req, cfg, env);
}

export async function evaluateDecisionBatch(
	items: readonly DecisionBatchItem[],
	env: DecisionEnv,
	opts: { concurrency?: number } = {},
): Promise<DecisionBatchResult> {
	if (!Array.isArray(items) || items.length === 0) {
		return { ok: true, results: [] };
	}
	const concurrency = Math.max(1, Math.min(16, opts.concurrency ?? DEFAULT_BATCH_CONCURRENCY));
	const results: Array<DecisionResult & { id?: string }> = new Array(items.length);
	let nextIndex = 0;
	const worker = async () => {
		while (nextIndex < items.length) {
			const idx = nextIndex++;
			const item = items[idx];
			const res = await evaluateDecision(item, env);
			results[idx] = {
				...(item.id !== undefined ? { id: item.id } : {}),
				...res,
			};
		}
	};
	await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
	return {
		ok: results.every((r) => r.ok),
		results,
	};
}

const DecisionQuestionSchema = Type.Object({
	type: Type.Union([Type.Literal("noul"), Type.Literal("choice"), Type.Literal("score")]),
	prompt: Type.String(),
	options: Type.Optional(Type.Array(Type.String())),
	// 定长数对 `[下限, 上限]`：不能用 `Type.Tuple`——TypeBox 1.x 只产出 draft-07 的
	// `items: [...]` + `additionalItems`，按 2020-12 校验的供应商（DeepSeek）会因此 400 整轮（#1232）。
	// `minItems/maxItems` 是元组语义的等价物，也是这两个数的唯一校验点（handler 不重复判长度）。
	range: Type.Optional(Type.Array(Type.Number(), { minItems: 2, maxItems: 2 })),
});

const DecideParamsSchema = Type.Object({
	state: Type.Optional(Type.Unknown()),
	questions: Type.Optional(Type.Record(Type.String(), DecisionQuestionSchema)),
	items: Type.Optional(
		Type.Array(
			Type.Object({
				id: Type.Optional(Type.String()),
				state: Type.Unknown(),
				questions: Type.Record(Type.String(), DecisionQuestionSchema),
				model: Type.Optional(Type.String()),
			}),
		),
	),
	model: Type.Optional(Type.String()),
	timeoutMs: Type.Optional(Type.Number()),
});

export function makeDecideTool(env: DecisionEnv): ToolDefinition {
	return {
		name: "decide",
		label: "Decision Model",
		description:
			"Evaluate one state or a batch of items with the configured fast decision model (noul/choice/score primitives).",
		promptSnippet: "fast structured decision/classification model (single or batch)",
		parameters: DecideParamsSchema,
		async execute(_toolCallId, params) {
			const p = (params ?? {}) as {
				state?: unknown;
				questions?: Record<string, DecisionQuestion>;
				items?: DecisionBatchItem[];
				model?: string;
				timeoutMs?: number;
			};
			if (Array.isArray(p.items) && p.items.length > 0) {
				const batch = await evaluateDecisionBatch(
					p.items.map((item) => ({
						...item,
						...(p.model && !item.model ? { model: p.model } : {}),
						...(p.timeoutMs ? { timeoutMs: p.timeoutMs } : {}),
					})),
					env,
				);
				return {
					content: [{ type: "text", text: JSON.stringify(batch, null, 2) }],
					details: batch,
				};
			}
			if (!p.questions || Object.keys(p.questions).length === 0) {
				throw new Error("decide: provide either { state, questions } or non-empty { items }");
			}
			const res = await evaluateDecision(
				{
					state: p.state,
					questions: p.questions,
					...(p.model ? { model: p.model } : {}),
					...(p.timeoutMs ? { timeoutMs: p.timeoutMs } : {}),
				},
				env,
			);
			return {
				content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
				details: res,
			};
		},
	};
}
