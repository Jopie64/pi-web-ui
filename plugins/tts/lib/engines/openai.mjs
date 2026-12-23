/**
 * OpenAI 兼容语音引擎。
 *
 * 走事实标准 `POST {baseUrl}/audio/speech`（input / model / voice / response_format / speed），
 * 因此同一份适配器覆盖 OpenAI、Groq、SiliconFlow、Together、Fireworks、Azure OpenAI
 * 以及本地 Kokoro / openedai-speech / Speaches / LM Studio / vLLM 等兼容服务。
 * 差异只在 baseUrl、鉴权头和音色清单，全部来自插件页面的配置。
 */
import { joinUrl, normalizeBaseUrl, requestAudio, settingText, splitVoiceList } from "./http.mjs";

export const OPENAI_ENGINE_ID = "openai-tts";
export const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";
export const OPENAI_DEFAULT_VOICES = [
	"alloy",
	"ash",
	"ballad",
	"coral",
	"echo",
	"fable",
	"nova",
	"onyx",
	"sage",
	"shimmer",
	"verse",
];

export function openaiConfigured(config = {}) {
	const key = settingText(config, "apiKey");
	const baseUrl = normalizeBaseUrl(config.baseUrl, OPENAI_DEFAULT_BASE_URL);
	// 有 Key，或显式改过 Base URL（本地无鉴权服务）即视为已配置。
	return Boolean(key) || baseUrl !== OPENAI_DEFAULT_BASE_URL;
}

/** @param {{ config?: Record<string, unknown>, fetchImpl?: typeof fetch }} [options] */
export function createOpenAIEngine({ config = {}, fetchImpl } = {}) {
	if (!openaiConfigured(config)) return null;
	const baseUrl = normalizeBaseUrl(config.baseUrl, OPENAI_DEFAULT_BASE_URL);
	const apiKey = settingText(config, "apiKey");
	const model = settingText(config, "model") || "gpt-4o-mini-tts";
	const voices = splitVoiceList(config.voices);
	const catalog = voices.length ? voices : OPENAI_DEFAULT_VOICES;
	const defaultVoice = settingText(config, "voice") || catalog[0];
	const authMode = config.authMode === "api-key" ? "api-key" : "bearer";

	return {
		id: OPENAI_ENGINE_ID,
		label: "OpenAI 兼容语音",
		labelEn: "OpenAI-compatible Voice",
		getVoices: () => catalog.map((id) => ({ id, label: id })),
		synthesize: async (
			/** @type {{ text: string, voice?: string, rate?: number, signal?: AbortSignal }} */ {
				text,
				voice,
				rate,
				signal,
			},
		) => {
			const headers = { "Content-Type": "application/json" };
			if (apiKey) {
				if (authMode === "api-key") headers["api-key"] = apiKey;
				else headers.Authorization = `Bearer ${apiKey}`;
			}
			const { buffer, format } = await requestAudio({
				fetchImpl,
				provider: "OpenAI 兼容",
				url: joinUrl(baseUrl, "audio/speech"),
				init: {
					method: "POST",
					headers,
					body: JSON.stringify({
						model,
						input: text,
						voice: voice || defaultVoice,
						response_format: "mp3",
						speed: rate,
					}),
				},
				signal,
			});
			return { buffer, format };
		},
	};
}
