import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	createToolSchemaDialectExtension,
	normalizeToolSchemaDialect,
	normalizeToolSchemasInPayload,
} from "./tool-schema-dialect.js";

describe("normalizeToolSchemaDialect (#1232)", () => {
	it("downgrades TypeBox Tuple items:[...] to anyOf with exact min/max bounds", () => {
		const tuple = Type.Tuple([Type.Number(), Type.String()]);
		expect(tuple).toHaveProperty("items");

		const normalized = normalizeToolSchemaDialect(tuple) as Record<string, unknown>;
		expect(Array.isArray(normalized.items)).toBe(false);
		expect(normalized.items).toEqual({
			anyOf: [{ type: "number" }, { type: "string" }],
		});
		expect(normalized.minItems).toBe(2);
		expect(normalized.maxItems).toBe(2);
		expect("additionalItems" in normalized).toBe(false);
	});

	it("converts 2020-12 prefixItems tuples and strips unsupported keywords recursively", () => {
		const input = {
			type: "object",
			properties: {
				pair: {
					type: "array",
					prefixItems: [{ type: "integer" }, { type: "boolean" }],
					items: false,
					unevaluatedItems: false,
				},
			},
			unevaluatedProperties: false,
		};
		const normalized = normalizeToolSchemaDialect(input) as Record<string, unknown>;
		const serialized = JSON.stringify(normalized);
		expect(serialized).not.toContain("prefixItems");
		expect(serialized).not.toContain("unevaluated");
		const pair = (normalized.properties as Record<string, Record<string, unknown>>).pair;
		expect(pair.minItems ?? 0).toBe(0);
		expect(pair.maxItems).toBe(2);
		expect(pair.items).toEqual({ anyOf: [{ type: "integer" }, { type: "boolean" }] });
	});

	it("returns the original reference when nothing changes", () => {
		const plain = Type.Object({ name: Type.String() });
		expect(normalizeToolSchemaDialect(plain)).toBe(plain);
	});

	it("covers all provider tool container shapes in before_provider_request payloads", () => {
		const tupleSchema = () => ({ type: "array", items: [{ type: "number" }], additionalItems: false });
		const openAiChat = {
			model: "deepseek-chat",
			tools: [{ type: "function", function: { name: "f", parameters: tupleSchema() } }],
		};
		const responses = { tools: [{ type: "function", name: "f", parameters: tupleSchema() }] };
		const anthropic = { tools: [{ name: "f", input_schema: tupleSchema() }] };
		const google = { tools: [{ functionDeclarations: [{ name: "f", parameters: tupleSchema() }] }] };

		for (const payload of [openAiChat, responses, anthropic, google]) {
			const next = normalizeToolSchemasInPayload(payload);
			expect(next).toBeDefined();
			expect(JSON.stringify(next)).not.toContain("additionalItems");
			expect(next?.model ?? "deepseek-chat").toBe("model" in payload ? payload.model : "deepseek-chat");
		}
		expect(normalizeToolSchemasInPayload({ model: "m", messages: [] })).toBeUndefined();
	});

	it("keeps runtime values valid for provider-normalized tuples and unchanged schemas for reference", () => {
		const pair = normalizeToolSchemaDialect(Type.Tuple([Type.Number(), Type.Number()])) as Record<string, unknown>;
		expect(Value.Errors(pair as never, [1, 2])).toHaveLength(0);
		expect(Value.Errors(pair as never, [1]).length).toBeGreaterThan(0);
		expect(Value.Errors(pair as never, [1, 2, 3]).length).toBeGreaterThan(0);
	});

	it("registers on before_provider_request through the extension factory", () => {
		const handlers: Record<string, (event: unknown) => unknown> = {};
		createToolSchemaDialectExtension()({
			on: (event: string, handler: (event: unknown) => unknown) => {
				handlers[event] = handler;
			},
		} as unknown as ExtensionAPI);
		expect(handlers.before_provider_request).toBeTypeOf("function");
		const out = handlers.before_provider_request({
			type: "before_provider_request",
			payload: { tools: [{ type: "function", function: { name: "x", parameters: Type.Tuple([Type.Number()]) } }] },
		}) as { tools: Array<{ function: { parameters: Record<string, unknown> } }> };
		expect(out.tools[0].function.parameters.items).not.toBeInstanceOf(Array);
	});
});
