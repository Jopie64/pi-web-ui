/**
 * ElevenLabs 原生语音引擎。
 *
 * 鉴权用 xi-api-key；音色是路径参数，音色目录来自 GET /voices；返回压缩音频。
 * 该引擎不支持语速参数（supportsRate: false），由 TTS 中心固定 1 倍速。
 */
import { joinUrl, requestAudio, requestJson, settingText } from "./http.mjs";

export const ELEVENLABS_ENGINE_ID = "elevenlabs-tts";
export const ELEVENLABS_BASE_URL = "https://api.elevenlabs.io/v1";
export const ELEVENLABS_DEFAULT_MODEL = "eleven_multilingual_v2";

export function elevenLabsConfigured(config = {}) {
	return Boolean(settingText(config, "apiKey"));
}

/** @param {{ config?: Record<string, unknown>, fetchImpl?: typeof fetch }} [options] */
export function createElevenLabsEngine({ config = {}, fetchImpl } = {}) {
	if (!elevenLabsConfigured(config)) return null;
	const apiKey = settingText(config, "apiKey");
	const model = settingText(config, "model") || ELEVENLABS_DEFAULT_MODEL;
	const defaultVoice = settingText(config, "voice");
	const headers = { "xi-api-key": apiKey, "Content-Type": "application/json" };

	return {
		id: ELEVENLABS_ENGINE_ID,
		label: "ElevenLabs 语音",
		labelEn: "ElevenLabs Voice",
		supportsRate: false,
		getVoices: async (/** @type {{ signal?: AbortSignal }} */ { signal }) => {
			const data = await requestJson({
				fetchImpl,
				provider: "ElevenLabs",
				url: joinUrl(ELEVENLABS_BASE_URL, "voices"),
				init: { method: "GET", headers },
				signal,
				timeoutMs: 15_000,
			});
			return (Array.isArray(data?.voices) ? data.voices : []).flatMap((voice) => {
				const id = String(voice?.voice_id ?? "").trim();
				if (!id) return [];
				const lang = voice?.labels?.language;
				return [{ id, label: String(voice?.name ?? id), ...(lang ? { lang: String(lang) } : {}) }];
			});
		},
		synthesize: async (
			/** @type {{ text: string, voice?: string, rate?: number, signal?: AbortSignal }} */ { text, voice, signal },
		) => {
			const voiceId = voice || defaultVoice;
			if (!voiceId) throw new Error("请先选择 ElevenLabs 音色（或在插件页面填写默认音色 ID）");
			const { buffer, format } = await requestAudio({
				fetchImpl,
				provider: "ElevenLabs",
				url: joinUrl(ELEVENLABS_BASE_URL, `text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`),
				init: {
					method: "POST",
					headers,
					body: JSON.stringify({
						text,
						model_id: model,
						voice_settings: { stability: 0.5, similarity_boost: 0.75 },
					}),
				},
				signal,
			});
			return { buffer, format };
		},
	};
}
