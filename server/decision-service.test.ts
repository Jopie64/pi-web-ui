import { describe, expect, it, vi } from "vitest";
import { Meta } from "typebox/schema";
import { Value } from "typebox/value";
import { evaluateDecision, evaluateDecisionBatch, makeDecideTool } from "./decision-service.js";
import { normalizeToolSchemaDialect } from "./core/runtime/adapters/sdk/tool-schema-dialect.js";

/** 部分 OpenAI 兼容供应商按 2020-12 meta-schema 拒收 draft-07 元组。 */
const SCHEMA_2020_12 = Meta["https://json-schema.org/draft/2020-12/schema"];

describe("decision-service", () => {
	it("builtin 后端通过轻量 LLM 解析 noul / choice / score 并返回统一结构", async () => {
		const completeLlm = vi.fn(async () => ({
			ok: true,
			model: "google/gemini-2.5-flash",
			text: JSON.stringify({
				should_reply: { answer: true, probability: 0.94, confidence: 0.92 },
				intent: { answer: "question", confidence: 0.88 },
				urgency: { answer: 4, confidence: 0.85 },
			}),
		}));

		const res = await evaluateDecision(
			{
				state: { message: "这个报错怎么修？" },
				questions: {
					should_reply: { type: "noul", prompt: "Is the user asking the bot?" },
					intent: { type: "choice", prompt: "Category", options: ["chat", "question"] },
					urgency: { type: "score", prompt: "1-5", range: [1, 5] },
				},
			},
			{
				settings: () => ({ decisionProvider: "builtin", decisionModel: "google/gemini-2.5-flash" }),
				completeLlm,
			},
		);

		expect(res.ok).toBe(true);
		expect(res.provider).toBe("builtin");
		expect(res.model).toBe("google/gemini-2.5-flash");
		expect(res.answers.should_reply).toMatchObject({ answer: true, probability: 0.94, confidence: 0.92 });
		expect(res.answers.intent).toMatchObject({ answer: "question", confidence: 0.88 });
		expect(res.answers.urgency).toMatchObject({ answer: 4, confidence: 0.85 });
		expect(completeLlm).toHaveBeenCalledWith(expect.objectContaining({ model: "google/gemini-2.5-flash" }));
	});

	it("jev 后端按 Jev REST 契约请求并归一化概率响应", async () => {
		const fetchImpl = vi.fn(async () => ({
			ok: true,
			json: async () => ({
				model: "jev-1",
				answers: {
					should_reply: { probability: 0.91, confidence: 0.95 },
				},
			}),
		})) as unknown as typeof fetch;

		const res = await evaluateDecision(
			{
				state: "大家中午吃啥",
				questions: { should_reply: { type: "noul", prompt: "Reply?" } },
			},
			{
				settings: () => ({
					decisionProvider: "jev",
					decisionEndpoint: "https://api.example.com/v1/decide",
					decisionApiKey: "jev-key",
				}),
				fetchImpl,
			},
		);

		expect(res.ok).toBe(true);
		expect(res.provider).toBe("jev");
		expect(res.answers.should_reply).toMatchObject({ answer: true, probability: 0.91, confidence: 0.95 });
		expect(fetchImpl).toHaveBeenCalledWith(
			"https://api.example.com/v1/decide",
			expect.objectContaining({
				method: "POST",
				headers: expect.objectContaining({ Authorization: "Bearer jev-key" }),
			}),
		);
	});

	it("evaluateDecisionBatch 与 decide 工具支持批量判断并保留 id", async () => {
		const completeLlm = vi.fn(async ({ prompt }: { prompt: string }) => ({
			ok: true,
			text: JSON.stringify({
				relevant: { answer: prompt.includes("bug"), probability: prompt.includes("bug") ? 0.9 : 0.1 },
			}),
		}));
		const env = {
			settings: () => ({ decisionProvider: "builtin" as const }),
			completeLlm,
		};

		const batch = await evaluateDecisionBatch(
			[
				{ id: "m1", state: "发现一个 bug", questions: { relevant: { type: "noul", prompt: "Relevant?" } } },
				{ id: "m2", state: "午饭吃啥", questions: { relevant: { type: "noul", prompt: "Relevant?" } } },
			],
			env,
		);
		expect(batch.ok).toBe(true);
		expect(batch.results.map((r) => [r.id, r.answers.relevant.answer])).toEqual([
			["m1", true],
			["m2", false],
		]);

		const tool = makeDecideTool(env);
		const toolRes = await tool.execute(
			"tc-1",
			{
				items: [
					{ id: "x1", state: "bug here", questions: { relevant: { type: "noul", prompt: "Relevant?" } } },
					{ id: "x2", state: "hello", questions: { relevant: { type: "noul", prompt: "Relevant?" } } },
				],
			},
			undefined,
			undefined,
			undefined as any,
		);
		expect((toolRes.details as any).results).toHaveLength(2);
	});

	it("decide 的 range 本地按元组校验，出站归一后满足严格供应商的 2020-12 方言", () => {
		const parameters = makeDecideTool({} as any).parameters as any;
		const question = parameters.properties.questions.patternProperties["^.*$"];
		const batchQuestion = parameters.properties.items.items.properties.questions.patternProperties["^.*$"];

		// 本地声明保持元组语义，长度与类型照旧卡死（两个入口共用同一 range 字段）。
		const range = question.properties.range;
		expect(batchQuestion.properties.range).toEqual(range);
		expect(question.required).not.toContain("range");
		expect(Value.Errors(range, [0, 10])).toHaveLength(0);
		expect(Value.Errors(range, [0]).length).toBeGreaterThan(0);
		expect(Value.Errors(range, [0, 1, 2]).length).toBeGreaterThan(0);
		expect(Value.Errors(range, [0, "10"]).length).toBeGreaterThan(0);

		// 发往 provider 前的统一归一：整份 schema 过 2020-12 meta-schema，且保住定长约束。
		const normalized = normalizeToolSchemaDialect(parameters) as typeof parameters;
		expect(Value.Errors(SCHEMA_2020_12 as any, normalized)).toEqual([]);
		const wireRange = (normalized.properties as any).questions.patternProperties["^.*$"].properties.range;
		expect(Array.isArray(wireRange.items)).toBe(false);
		expect(wireRange.minItems).toBe(2);
		expect(wireRange.maxItems).toBe(2);
	});
});
