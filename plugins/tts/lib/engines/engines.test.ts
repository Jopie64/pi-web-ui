import { describe, expect, it } from "vitest";
import { normalizeEngineConfig, publicEngineConfig } from "./config.mjs";
import { createHttpEngines, engineConfigSignature, HTTP_ENGINE_IDS, httpEngineStatus } from "./index.mjs";
import { createElevenLabsEngine } from "./elevenlabs.mjs";
import { formatFromContentType, joinUrl, splitVoiceList } from "./http.mjs";
import { createMiniMaxEngine } from "./minimax.mjs";
import { createOpenAIEngine } from "./openai.mjs";

const signal = () => new AbortController().signal;

function audioResponse(bytes: Uint8Array, contentType = "audio/mpeg") {
	return new Response(bytes as unknown as BodyInit, { status: 200, headers: { "content-type": contentType } });
}

function jsonResponse(value: unknown, status = 200) {
	return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

describe("http helpers", () => {
	it("joinUrl keeps base query and replaces duplicate slashes", () => {
		expect(joinUrl("https://api.example.com/v1/", "/audio/speech")).toBe("https://api.example.com/v1/audio/speech");
		expect(joinUrl("https://api.minimax.chat/v1?GroupId=g1", "t2a_v2")).toBe(
			"https://api.minimax.chat/v1/t2a_v2?GroupId=g1",
		);
		expect(joinUrl("https://api.example.com/v1", "speech?format=mp3")).toBe(
			"https://api.example.com/v1/speech?format=mp3",
		);
	});

	it("maps content types to TTS formats", () => {
		expect(formatFromContentType("audio/mpeg")).toBe("mp3");
		expect(formatFromContentType("audio/wav; charset=binary")).toBe("wav");
		expect(formatFromContentType("audio/ogg")).toBe("ogg");
		expect(formatFromContentType("application/octet-stream", "aac")).toBe("aac");
	});

	it("splits voice lists on commas, semicolons and newlines", () => {
		expect(splitVoiceList("alloy, echo；nova\nsage")).toEqual(["alloy", "echo", "nova", "sage"]);
	});
});

describe("engine config", () => {
	it("fills defaults, keeps known fields and drops invalid values", () => {
		const config = normalizeEngineConfig({
			openai: { baseUrl: " http://127.0.0.1:8880/v1 ", authMode: "nope", unknown: "x" },
			minimax: { model: "speech-02-turbo" },
		});
		expect(config.openai.baseUrl).toBe("http://127.0.0.1:8880/v1");
		expect(config.openai.authMode).toBe("bearer");
		expect(config.openai).not.toHaveProperty("unknown");
		expect(config.minimax.model).toBe("speech-02-turbo");
		expect(config.elevenlabs.model).toBe("eleven_multilingual_v2");
	});

	it("never exposes secret values in the panel view", () => {
		const config = normalizeEngineConfig({});
		config.openai.apiKey = "sk-secret";
		const view = publicEngineConfig(config, new Set([HTTP_ENGINE_IDS.openai]));
		const openai = view.find((provider) => provider.id === "openai")!;
		expect(openai.configured).toBe(true);
		const key = openai.fields.find((field) => field.key === "apiKey")!;
		expect(key.value).toBe("");
		expect(key.hasValue).toBe(true);
	});
});

describe("OpenAI-compatible engine", () => {
	it("is only registered when a key or a custom base URL is configured", () => {
		expect(createOpenAIEngine({ config: {} })).toBeNull();
		expect(createOpenAIEngine({ config: { baseUrl: "http://127.0.0.1:8880/v1" } })).not.toBeNull();
	});

	it("posts to /audio/speech with bearer auth and the selected voice", async () => {
		const calls: { url: string; init: RequestInit }[] = [];
		const fetchImpl = async (input: URL | RequestInfo, init?: RequestInit) => {
			calls.push({ url: String(input), init: init ?? {} });
			return audioResponse(new Uint8Array([1, 2, 3]));
		};
		const engine = createOpenAIEngine({
			config: { apiKey: "sk-test", voice: "nova", model: "tts-1" },
			fetchImpl,
		})!;
		const audio = await engine.synthesize({ text: "你好", rate: 1.25, signal: signal() });

		expect(calls[0].url).toBe("https://api.openai.com/v1/audio/speech");
		expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer sk-test");
		expect(JSON.parse(String(calls[0].init.body))).toMatchObject({
			model: "tts-1",
			input: "你好",
			voice: "nova",
			response_format: "mp3",
			speed: 1.25,
		});
		expect(audio.format).toBe("mp3");
		expect(Buffer.from(audio.buffer)).toEqual(Buffer.from([1, 2, 3]));
	});

	it("uses the api-key header for Azure-style endpoints", async () => {
		let headers: Record<string, string> = {};
		const engine = createOpenAIEngine({
			config: {
				apiKey: "azure-key",
				authMode: "api-key",
				baseUrl: "https://res.openai.azure.com/openai/deployments/tts?api-version=2024-06-01",
			},
			fetchImpl: async (_input: URL | RequestInfo, init?: RequestInit) => {
				headers = (init?.headers ?? {}) as Record<string, string>;
				return audioResponse(new Uint8Array([9]), "audio/wav");
			},
		})!;
		const audio = await engine.synthesize({ text: "hi", rate: 1, signal: signal() });
		expect(headers["api-key"]).toBe("azure-key");
		expect(headers.Authorization).toBeUndefined();
		expect(audio.format).toBe("wav");
	});

	it("surfaces HTTP errors with the provider message", async () => {
		const engine = createOpenAIEngine({
			config: { apiKey: "sk-test" },
			fetchImpl: async () => jsonResponse({ error: { message: "invalid api key" } }, 401),
		})!;
		await expect(engine.synthesize({ text: "hi", rate: 1, signal: signal() })).rejects.toThrow(
			/OpenAI 兼容 语音请求失败 \(HTTP 401\): invalid api key/,
		);
	});
});

describe("MiniMax engine", () => {
	it("decodes hex audio and reports business errors", async () => {
		const engine = createMiniMaxEngine({
			config: { apiKey: "mm-key", groupId: "g1" },
			fetchImpl: async (input: URL | RequestInfo) => {
				expect(String(input)).toBe("https://api.minimax.chat/v1/t2a_v2?GroupId=g1");
				return jsonResponse({ data: { audio: "000102ff" }, base_resp: { status_code: 0 } });
			},
		})!;
		const audio = await engine.synthesize({ text: "你好", rate: 1, signal: signal() });
		expect(Buffer.from(audio.buffer)).toEqual(Buffer.from([0, 1, 2, 255]));
		expect(audio.format).toBe("mp3");

		const failing = createMiniMaxEngine({
			config: { apiKey: "mm-key" },
			fetchImpl: async () => jsonResponse({ base_resp: { status_code: 1004, status_msg: "auth failed" } }),
		})!;
		await expect(failing.synthesize({ text: "hi", rate: 1, signal: signal() })).rejects.toThrow(
			/MiniMax 语音失败: auth failed/,
		);
	});

	it("lists voices from get_voice", async () => {
		const engine = createMiniMaxEngine({
			config: { apiKey: "mm-key" },
			fetchImpl: async () =>
				jsonResponse({
					system_voice: [{ voice_id: "v1", voice_name: "音色一" }],
					voice_cloning: [{ voice_id: "v2", voice_name: "克隆音色" }],
					base_resp: { status_code: 0 },
				}),
		})!;
		await expect(engine.getVoices({ signal: signal() })).resolves.toEqual([
			{ id: "v1", label: "音色一" },
			{ id: "v2", label: "克隆音色" },
		]);
	});
});

describe("ElevenLabs engine", () => {
	it("maps /voices and synthesizes with the voice in the path", async () => {
		const urls: string[] = [];
		const fetchImpl = async (input: URL | RequestInfo) => {
			const url = String(input);
			urls.push(url);
			if (url.endsWith("/voices")) {
				return jsonResponse({ voices: [{ voice_id: "v1", name: "Rachel", labels: { language: "en" } }] });
			}
			return audioResponse(new Uint8Array([7, 8]), "audio/mpeg");
		};
		const engine = createElevenLabsEngine({ config: { apiKey: "xi-key" }, fetchImpl })!;

		await expect(engine.getVoices({ signal: signal() })).resolves.toEqual([{ id: "v1", label: "Rachel", lang: "en" }]);
		const audio = await engine.synthesize({ text: "hi", voice: "v1", rate: 1, signal: signal() });
		expect(urls[1]).toBe("https://api.elevenlabs.io/v1/text-to-speech/v1?output_format=mp3_44100_128");
		expect(engine.supportsRate).toBe(false);
		expect(audio.format).toBe("mp3");
	});

	it("requires a voice when no default is configured", async () => {
		const engine = createElevenLabsEngine({
			config: { apiKey: "xi-key" },
			fetchImpl: async () => audioResponse(new Uint8Array([1])),
		})!;
		await expect(engine.synthesize({ text: "hi", rate: 1, signal: signal() })).rejects.toThrow(
			/请先选择 ElevenLabs 音色/,
		);
	});
});

describe("engine registry", () => {
	it("registers only configured engines and exposes a stable status list", () => {
		const fetchImpl = async () => audioResponse(new Uint8Array([1]));
		expect(createHttpEngines({}, { fetchImpl })).toEqual([]);
		expect(
			createHttpEngines(
				{ openai: { apiKey: "a" }, minimax: { apiKey: "b" }, elevenlabs: { apiKey: "c" } },
				{ fetchImpl },
			).map((engine) => engine?.id),
		).toEqual([HTTP_ENGINE_IDS.openai, HTTP_ENGINE_IDS.minimax, HTTP_ENGINE_IDS.elevenlabs]);
		expect(httpEngineStatus({}).map((provider) => provider.configured)).toEqual([false, false, false]);
		expect(httpEngineStatus({ minimax: { apiKey: "x" } }).map((provider) => provider.configured)).toEqual([
			false,
			true,
			false,
		]);
	});

	it("changes the config signature only when an engine field changes", () => {
		const base = normalizeEngineConfig({});
		base.openai.apiKey = "a";
		const other = normalizeEngineConfig({});
		other.openai.apiKey = "b";
		expect(engineConfigSignature(base)).toBe(engineConfigSignature({ ...base, openai: { ...base.openai } }));
		expect(engineConfigSignature(base)).not.toBe(engineConfigSignature(other));
		const plain = normalizeEngineConfig({});
		expect(engineConfigSignature(plain)).toBe(
			engineConfigSignature(normalizeEngineConfig({ openai: { unknown: "ignored" } })),
		);
	});
});
