/**
 * 责任：ModelAdminService 写 models.json 的无密钥服务商口径回归（占位密钥 / 内置服务商豁免 / UI hasApiKey）。
 * 边界：只用临时 agentDir 与真实 SDK ModelRuntime，不联网、不起服务。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { KEYLESS_API_KEY, ModelAdminService, type ModelAdminHost } from "./model-admin.js";
import type { ServerMessage, UiModelConfigEntry, UiProviderConfig } from "../shared/protocol.js";

const MODELS: UiModelConfigEntry[] = [{ id: "qwen2.5" }];

function createHost(agentDir: string, messages: ServerMessage[] = []): ModelAdminHost {
	return {
		agentDir,
		emit: (msg) => messages.push(msg),
		flushSnapshot: () => {},
		isDisposed: () => false,
		invalidatePiConfig: () => {},
		pushModels: async () => {},
	};
}

function readProviders(agentDir: string): Record<string, Record<string, unknown>> {
	const parsed = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8")) as {
		providers: Record<string, Record<string, unknown>>;
	};
	return parsed.providers;
}

function lastModelsConfig(messages: ServerMessage[]): UiProviderConfig[] {
	const frames = messages.filter(
		(msg): msg is Extract<ServerMessage, { type: "models_config" }> => msg.type === "models_config",
	);
	return frames.at(-1)?.providers ?? [];
}

async function withAgentDir(run: (agentDir: string) => Promise<void>): Promise<void> {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-web-ui-model-admin-"));
	try {
		await run(agentDir);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
}

describe("saveModelConfig 无密钥服务商", () => {
	it("自定义服务商留空密钥落占位密钥，SDK 判定已配置且模型可用", async () => {
		await withAgentDir(async (agentDir) => {
			const messages: ServerMessage[] = [];
			const service = new ModelAdminService(createHost(agentDir, messages));
			await service.saveModelConfig("local-llm", {
				providerId: "local-llm",
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:11434/v1",
				models: MODELS,
			});
			expect(readProviders(agentDir)["local-llm"].apiKey).toBe(KEYLESS_API_KEY);

			// SDK 只认能解析出的 apiKey：没占位密钥时 getAvailable 会整个过滤掉该服务商。
			const runtime = await ModelRuntime.create({
				authPath: join(agentDir, "auth.json"),
				modelsPath: join(agentDir, "models.json"),
				allowModelNetwork: false,
			});
			expect(runtime.getProviderAuthStatus("local-llm").configured).toBe(true);
			expect((await runtime.getAvailable("local-llm")).map((m) => m.id)).toContain("qwen2.5");
			service.dispose();
		});
	});

	it("UI 把占位密钥当无密钥；纯占位不算已保存密钥", async () => {
		await withAgentDir(async (agentDir) => {
			const messages: ServerMessage[] = [];
			const service = new ModelAdminService(createHost(agentDir, messages));
			const base = {
				providerId: "local-llm",
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:11434/v1",
				models: MODELS,
			};
			await service.saveModelConfig("local-llm", base);
			expect(lastModelsConfig(messages).find((p) => p.providerId === "local-llm")?.hasApiKey).toBe(false);

			await service.saveModelConfig("local-llm", base);
			expect(readProviders(agentDir)["local-llm"].apiKey).toBe(KEYLESS_API_KEY);

			await service.saveModelConfig("local-llm", { ...base, apiKey: "sk-real" });
			expect(readProviders(agentDir)["local-llm"].apiKey).toBe("sk-real");
			await service.listModelsConfig();
			expect(lastModelsConfig(messages).find((p) => p.providerId === "local-llm")?.hasApiKey).toBe(true);
			service.dispose();
		});
	});

	it("SDK 内置服务商留空密钥不塞占位密钥（环境变量 / auth.json 认证不被遮蔽）", async () => {
		await withAgentDir(async (agentDir) => {
			const service = new ModelAdminService(createHost(agentDir));
			await service.saveModelConfig("openai", { providerId: "openai", models: [{ id: "gpt-5.2" }] });
			expect("apiKey" in readProviders(agentDir)["openai"]).toBe(false);
			service.dispose();
		});
	});

	it("扩展注册的服务商留空密钥不塞占位密钥", async () => {
		await withAgentDir(async (agentDir) => {
			const host: ModelAdminHost = {
				...createHost(agentDir),
				modelRuntime: () =>
					({
						refresh: async () => {},
						getRegisteredProviderIds: () => ["ext-llm"],
					}) as unknown as ModelRuntime,
			};
			const service = new ModelAdminService(host);
			await service.saveModelConfig("ext-llm", {
				providerId: "ext-llm",
				api: "openai-completions",
				baseUrl: "https://ext.test/v1",
				models: MODELS,
			});
			expect("apiKey" in readProviders(agentDir)["ext-llm"]).toBe(false);
			service.dispose();
		});
	});
});
