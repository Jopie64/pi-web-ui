import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ENGINE_CATALOG, isBuiltinEngineId, isNativeCliEngineId } from "../../server/engine-catalog.js";
import { DEFAULT_CLIENT_CAPABILITIES } from "../../server/universal/acp/index.js";
import { extractAcpToolOutput } from "../../server/universal/acp/protocol-helpers.js";
import { stubExecutable } from "../helpers/stub-executable.js";
import {
	buildOpenCodeCustomConfigEnv,
	OpenCodeAcpDriver,
	parseOpenCodeModelsOutput,
} from "../../server/universal/drivers/opencode-acp-driver.js";

const roots: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "opencode-acp-test-"));
	roots.push(dir);
	return dir;
}

afterEach(async () => {
	for (const dir of roots.splice(0)) {
		await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});

describe("OpenCode ACP engine wiring & driver", () => {
	it("registers opencode in ENGINE_CATALOG as builtin and native CLI engine", () => {
		expect(isNativeCliEngineId("opencode")).toBe(true);
		expect(isBuiltinEngineId("opencode")).toBe(true);
		expect(ENGINE_CATALOG.opencode).toMatchObject({
			id: "opencode",
			name: "OpenCode",
			packageName: "opencode-ai",
			installCommand: "npm i -g opencode-ai",
			cliCommand: "opencode",
			cliModelArgs: "model",
		});
	});

	it("parses opencode models stdout and keeps default fallback", () => {
		const parsed = parseOpenCodeModelsOutput(
			[
				"\x1b[36manthropic/claude-sonnet-4-5\x1b[0m",
				"openai/gpt-5  default",
				"anthropic/claude-sonnet-4-5",
				"# comment",
				"",
			].join("\n"),
		);
		expect(parsed.map((m) => m.id)).toEqual(["default", "anthropic/claude-sonnet-4-5", "openai/gpt-5"]);
		expect(parsed[1]).toMatchObject({
			id: "anthropic/claude-sonnet-4-5",
			provider: "opencode",
			discoverySource: "discovered",
		});
		expect(parsed[2].name).toBe("openai/gpt-5 (default)");
	});

	it("resolves opencode acp launch spec and strips opencode/ model prefix", async () => {
		const root = tempDir();
		const bin = stubExecutable(join(root, "bin", "opencode"));
		const driver = new OpenCodeAcpDriver(root, {
			executablePath: bin.base,
			dataDir: root,
		});
		expect(driver.id).toBe("opencode");
		expect(driver.name).toBe("OpenCode");
		expect((driver as any).resolveLaunch(root)).toEqual({
			file: bin.resolved,
			args: ["acp"],
		});

		await driver.setModel("opencode/anthropic/claude-sonnet-4-5");
		expect((driver as any).getCurrentModel()).toBe("anthropic/claude-sonnet-4-5");
		await driver.setModel("default");
		expect((driver as any).getCurrentModel()).toBe("default");

		driver.setThinkingLevel("high");
		expect(driver.getSupportedThinkingLevels()).toContain("high");
		expect(driver.capabilities.supportsAskUser).toBe(true);
		expect(driver.capabilities.nativeAskUser).toBe(false);
		expect(DEFAULT_CLIENT_CAPABILITIES.elicitation).toEqual({ form: {} });
		await driver.dispose();
	});

	it("extracts plain string and structured { output } rawOutput cleanly for tool display", () => {
		expect(extractAcpToolOutput({ rawOutput: "line1\nline2", status: "completed" }, "OpenCode")).toEqual({
			output: "line1\nline2",
		});
		expect(
			extractAcpToolOutput(
				{ rawOutput: { title: "bash", output: "ok\n", metadata: { exit: 0 } }, status: "completed" },
				"OpenCode",
			),
		).toEqual({
			output: "ok\n",
		});
	});

	it("loads global/project models.json providers into listModels and OPENCODE_CONFIG_CONTENT", async () => {
		const root = tempDir();
		const agentDir = tempDir();
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					"my-proxy": {
						name: "My Proxy",
						api: "openai-completions",
						baseUrl: "http://127.0.0.1:4001/v1",
						apiKey: "sk-opencode-secret",
						models: [{ id: "qwen-max", name: "Qwen Max", reasoning: true }],
					},
				},
			}),
		);

		const env = buildOpenCodeCustomConfigEnv(agentDir);
		expect(env?.OPENCODE_CONFIG_CONTENT).toBeDefined();
		expect(JSON.parse(env!.OPENCODE_CONFIG_CONTENT)).toEqual({
			provider: {
				"my-proxy": {
					npm: "@ai-sdk/openai-compatible",
					name: "My Proxy",
					options: {
						baseURL: "http://127.0.0.1:4001/v1",
						apiKey: "sk-opencode-secret",
					},
					models: {
						"qwen-max": { name: "Qwen Max" },
					},
				},
			},
		});

		const bin = stubExecutable(join(root, "bin", "opencode"));
		const driver = new OpenCodeAcpDriver(root, {
			executablePath: bin.base,
			agentDir,
			dataDir: root,
		});
		const launch = (driver as any).resolveLaunch(root);
		expect(launch.file).toBe(bin.resolved);
		expect(launch.args).toEqual(["acp"]);
		expect(launch.env).toEqual(env);

		const merged = (driver as any).mergeCustomModels([
			{ id: "default", name: "OpenCode config default", provider: "opencode" },
		]);
		expect(merged).toContainEqual({
			id: "my-proxy/qwen-max",
			name: "Qwen Max",
			provider: "my-proxy",
			reasoning: true,
			discoverySource: "override",
		});

		await driver.dispose();
	});
});
