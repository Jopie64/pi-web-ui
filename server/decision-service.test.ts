import { describe, expect, it, vi } from "vitest";
import { evaluateDecision, evaluateDecisionBatch, makeDecideTool } from "./decision-service.js";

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
});
