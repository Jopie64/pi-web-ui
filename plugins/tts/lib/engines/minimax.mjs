/**
 * MiniMax 原生语音引擎（T2A v2）。
 *
 * MiniMax 不是 OpenAI 形状：鉴权用 Bearer + GroupId query，文本/音色/语速在
 * voice_setting / audio_setting 里，音频以 hex 字符串放在 data.audio。
 * 接口：POST {baseUrl}/t2a_v2?GroupId=... 与 POST {baseUrl}/get_voice。
 */
import { joinUrl, normalizeBaseUrl, requestJson, settingText } from "./http.mjs";

export const MINIMAX_ENGINE_ID = "minimax-tts";
export const MINIMAX_DEFAULT_BASE_URL = "https://api.minimax.chat/v1";

export const MINIMAX_DEFAULT_VOICES = [
	{ id: "male-qn-qingse", label: "青涩青年音色" },
	{ id: "female-shaonv", label: "少女音色" },
	{ id: "female-yujie", label: "御姐音色" },
	{ id: "male-qn-jingying", label: "精英青年音色" },
	{ id: "female-chengshu", label: "成熟女性音色" },
	{ id: "male-qn-badao", label: "霸道青年音色" },
	{ id: "female-tianmei", label: "甜美女性音色" },
];

export function minimaxConfigured(config = {}) {
	return Boolean(settingText(config, "apiKey"));
}

function assertMiniMax(data) {
	const code = data?.base_resp?.status_code;
	if (code !== undefined && code !== null && Number(code) !== 0) {
		const message = data?.base_resp?.status_msg || `status_code=${code}`;
		throw new Error(`MiniMax 语音失败: ${message}`);
	}
	return data;
}

/** @param {{ config?: Record<string, unknown>, fetchImpl?: typeof fetch }} [options] */
export function createMiniMaxEngine({ config = {}, fetchImpl } = {}) {
	if (!minimaxConfigured(config)) return null;
	const apiKey = settingText(config, "apiKey");
	const groupId = settingText(config, "groupId");
	const baseUrl = normalizeBaseUrl(config.baseUrl, MINIMAX_DEFAULT_BASE_URL);
	const model = settingText(config, "model") || "speech-02-hd";
	const defaultVoice = settingText(config, "voice") || MINIMAX_DEFAULT_VOICES[0].id;
	const base = groupId ? `${baseUrl}?GroupId=${encodeURIComponent(groupId)}` : baseUrl;
	const headers = { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` };

	return {
		id: MINIMAX_ENGINE_ID,
		label: "MiniMax 语音",
		labelEn: "MiniMax Voice",
		getVoices: async (/** @type {{ signal?: AbortSignal }} */ { signal }) => {
			const data = assertMiniMax(
				await requestJson({
					fetchImpl,
					provider: "MiniMax",
					url: joinUrl(base, "get_voice"),
					init: { method: "POST", headers, body: JSON.stringify({ voice_type: "all" }) },
					signal,
					timeoutMs: 15_000,
				}),
			);
			const groups = ["system_voice", "voice_cloning", "voice_generation", "music_generation"];
			const voices = groups.flatMap((group) =>
				(Array.isArray(data?.[group]) ? data[group] : []).flatMap((voice) => {
					const id = String(voice?.voice_id ?? "").trim();
					if (!id) return [];
					return [{ id, label: String(voice?.voice_name ?? id) }];
				}),
			);
			return voices.length ? voices : MINIMAX_DEFAULT_VOICES;
		},
		synthesize: async (
			/** @type {{ text: string, voice?: string, rate?: number, signal?: AbortSignal }} */ {
				text,
				voice,
				rate,
				signal,
			},
		) => {
			const data = assertMiniMax(
				await requestJson({
					fetchImpl,
					provider: "MiniMax",
					url: joinUrl(base, "t2a_v2"),
					init: {
						method: "POST",
						headers,
						body: JSON.stringify({
							model,
							text,
							stream: false,
							voice_setting: { voice_id: voice || defaultVoice, speed: rate, vol: 1, pitch: 0 },
							audio_setting: { format: "mp3", sample_rate: 32000, bitrate: 128000, channel: 1 },
							language_boost: "auto",
						}),
					},
					signal,
				}),
			);
			const hex = data?.data?.audio;
			if (!hex) throw new Error("MiniMax 语音返回空音频");
			const buffer = Buffer.from(String(hex), "hex");
			if (!buffer.length) throw new Error("MiniMax 语音返回的音频无法解码");
			return { buffer, format: "mp3" };
		},
	};
}
