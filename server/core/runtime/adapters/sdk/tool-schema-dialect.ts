/**
 * 出站工具 schema 方言归一（#1232）。
 *
 * 工具声明层按语义自由使用 TypeBox（`Type.Tuple` 等），运行时执行也在本地做完整校验；
 * 部分 OpenAI 兼容供应商对 JSON Schema 方言校验极严（拒收 draft-07 元组的 `items: [...]` /
 * `additionalItems`，以及 2020-12 的 `prefixItems` / `unevaluated*`），一个字段不合规会
 * 400 掉整轮请求。
 *
 * 归一只发生在发往 provider 前的 `before_provider_request` 请求体上：
 *   - 元组 `items: [...]`（含 `additionalItems: false` 未带 `maxItems` 的 TypeBox 1.x 产物）
 *     → `items: { anyOf: [...] }` + 显式 `minItems`/`maxItems` 保持定长约束；
 *   - `prefixItems: [...]` → 同样的 `anyOf` 元素 + 长度上下界；
 *   - 去掉 `unevaluatedProperties` / `unevaluatedItems`。
 *
 * 无改动时原样返回引用（钩子返回 `undefined` 保持请求体原引用，零开销）。
 */
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

const UNSUPPORTED_KEYWORDS = new Set(["prefixItems", "unevaluatedProperties", "unevaluatedItems"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeToolSchemaDialect(schema: unknown): unknown {
	if (Array.isArray(schema)) {
		let changed = false;
		const next = schema.map((entry) => {
			const normalized = normalizeToolSchemaDialect(entry);
			if (normalized !== entry) changed = true;
			return normalized;
		});
		return changed ? next : schema;
	}
	if (!isPlainObject(schema)) return schema;

	let changed = false;
	for (const key of Object.keys(schema)) {
		if (UNSUPPORTED_KEYWORDS.has(key)) {
			changed = true;
			break;
		}
	}

	const tupleItems = Array.isArray(schema.items) ? (schema.items as unknown[]) : undefined;
	const prefixItems = Array.isArray(schema.prefixItems) ? (schema.prefixItems as unknown[]) : undefined;
	if (tupleItems || prefixItems || "additionalItems" in schema) changed = true;

	if (!changed) {
		let deepChanged = false;
		const next: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(schema)) {
			const normalized = normalizeToolSchemaDialect(value);
			if (normalized !== value) deepChanged = true;
			next[key] = normalized;
		}
		return deepChanged ? next : schema;
	}

	const next: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(schema)) {
		if (UNSUPPORTED_KEYWORDS.has(key) || key === "items" || key === "additionalItems") continue;
		next[key] = normalizeToolSchemaDialect(value);
	}

	if (prefixItems || tupleItems) {
		const positional = prefixItems ?? tupleItems ?? [];
		const options = positional.map((item) => normalizeToolSchemaDialect(item));
		if (prefixItems) {
			// 2020-12: items:false 表示封闭元组；items:{...} 表示第 N+1 位起的元素类型。
			if (schema.items === false) {
				if (next.maxItems === undefined || (typeof next.maxItems === "number" && next.maxItems > positional.length)) {
					next.maxItems = positional.length;
				}
			} else if (isPlainObject(schema.items)) {
				options.push(normalizeToolSchemaDialect(schema.items));
			}
		} else if (schema.additionalItems === false) {
			// draft-07 TypeBox Tuple 只写 minItems 不写 maxItems，封闭性在 additionalItems:false。
			if (next.maxItems === undefined || (typeof next.maxItems === "number" && next.maxItems > positional.length)) {
				next.maxItems = positional.length;
			}
		} else if (isPlainObject(schema.additionalItems)) {
			options.push(normalizeToolSchemaDialect(schema.additionalItems));
		}

		next.items = options.length === 1 ? options[0] : { anyOf: options };
	} else if (isPlainObject(schema.items)) {
		next.items = normalizeToolSchemaDialect(schema.items);
	} else if ("items" in schema) {
		next.items = schema.items;
	}

	return next;
}

/** 遍历各家 provider 工具容器里存放 JSON Schema 的位置。 */
function normalizeToolsInPlace(tools: unknown): unknown[] | undefined {
	if (!Array.isArray(tools)) return undefined;
	let changed = false;
	const next = tools.map((entry) => {
		if (!isPlainObject(entry)) return entry;
		const nextEntry: Record<string, unknown> = { ...entry };
		let entryChanged = false;

		const patch = (obj: Record<string, unknown>, key: string) => {
			if (!(key in obj)) return;
			const normalized = normalizeToolSchemaDialect(obj[key]);
			if (normalized !== obj[key]) {
				obj[key] = normalized;
				entryChanged = true;
			}
		};

		if (isPlainObject(entry.function)) {
			const normalized = normalizeToolSchemaDialect(entry.function.parameters);
			if (normalized !== entry.function.parameters) {
				nextEntry.function = { ...entry.function, parameters: normalized };
				entryChanged = true;
			}
		}
		patch(nextEntry, "parameters");
		patch(nextEntry, "input_schema");
		patch(nextEntry, "parametersJsonSchema");

		if (Array.isArray(entry.functionDeclarations)) {
			nextEntry.functionDeclarations = entry.functionDeclarations.map((decl) => {
				if (!isPlainObject(decl)) return decl;
				const nextDecl = { ...decl };
				patch(nextDecl, "parameters");
				patch(nextDecl, "parametersJsonSchema");
				return nextDecl;
			});
			if (nextEntry.functionDeclarations !== entry.functionDeclarations) entryChanged = true;
		}

		if (!entryChanged) return entry;
		changed = true;
		return nextEntry;
	});
	return changed ? next : undefined;
}

/** 把请求体里的工具 schema 归一到严格 provider 支持的子集；未改动返回 undefined。 */
export function normalizeToolSchemasInPayload(payload: unknown): Record<string, unknown> | undefined {
	if (!isPlainObject(payload)) return undefined;
	if ("tools" in payload) {
		const tools = normalizeToolsInPlace(payload.tools);
		if (tools) return { ...payload, tools };
	}
	return undefined;
}

export function createToolSchemaDialectExtension(): ExtensionFactory {
	return (pi) => {
		pi.on("before_provider_request", (event) => normalizeToolSchemasInPayload(event.payload));
	};
}
