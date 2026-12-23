/**
 * 在线语音引擎共用的 HTTP 层：URL 拼接、设置值规整、音频/JSON 读取与错误归一。
 *
 * 这里只做与厂商无关的事；每个引擎自己的请求体、鉴权和响应字段留在各自的适配器里。
 * `fetchImpl` 始终可注入，单测不需要真实网络或密钥。
 */

export const MAX_AUDIO_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_ERROR_CHARS = 500;

/** 设置值统一成去空白的字符串；非字符串（number/boolean）也能安全转。 */
export function settingText(settings, key) {
	const value = settings?.[key];
	if (value === undefined || value === null) return "";
	return String(value).trim();
}

/** Base URL 去掉末尾斜杠；空值回退到默认值。 */
export function normalizeBaseUrl(value, fallback) {
	const text = String(value ?? "").trim();
	return (text || fallback).replace(/\/+$/, "");
}

/** 逗号/分号/换行分隔的音色清单。 */
export function splitVoiceList(value) {
	return String(value ?? "")
		.split(/[\n,，;；]+/)
		.map((item) => item.trim())
		.filter(Boolean);
}

/** 在保留 base 的 query（如 Azure 的 api-version、MiniMax 的 GroupId）的前提下拼接路径；path 自带 query 时合并进去。 */
export function joinUrl(base, path) {
	const url = new URL(base);
	const [rawPath, rawQuery = ""] = String(path).split("?");
	url.pathname = `${url.pathname.replace(/\/+$/, "")}/${String(rawPath).replace(/^\/+/, "")}`;
	if (rawQuery) {
		for (const [key, value] of new URLSearchParams(rawQuery)) url.searchParams.set(key, value);
	}
	return url.toString();
}

export function formatFromContentType(contentType, fallback = "mp3") {
	const type = String(contentType ?? "").toLowerCase();
	if (type.includes("audio/wav") || type.includes("audio/x-wav") || type.includes("audio/wave")) return "wav";
	if (type.includes("audio/mpeg") || type.includes("audio/mp3")) return "mp3";
	if (type.includes("audio/aac") || type.includes("audio/mp4")) return "aac";
	if (type.includes("audio/ogg") || type.includes("audio/opus")) return "ogg";
	if (type.includes("audio/l16") || type.includes("audio/pcm")) return "pcm";
	if (type.includes("audio/silk")) return "silk";
	return fallback;
}

function truncate(text) {
	const value = String(text ?? "").trim();
	return value.length > MAX_ERROR_CHARS ? `${value.slice(0, MAX_ERROR_CHARS)}…` : value;
}

/** 从各家错误回包里尽量抠出一句人话。 */
export async function errorDetail(response) {
	let raw = "";
	try {
		raw = await response.text();
	} catch {
		return "";
	}
	if (!raw.trim()) return "";
	try {
		const data = JSON.parse(raw);
		const candidate =
			data?.error?.message ??
			data?.error ??
			data?.base_resp?.status_msg ??
			data?.detail?.message ??
			data?.detail ??
			data?.message;
		if (typeof candidate === "string" && candidate.trim()) return truncate(candidate);
	} catch {}
	return truncate(raw);
}

function requestSignal(signal, timeoutMs) {
	return AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
}

/**
 * 发请求并读二进制音频。
 * @returns {Promise<{ buffer: Buffer, format: string, contentType: string }>}
 */
export async function requestAudio({
	fetchImpl = globalThis.fetch,
	provider = "TTS",
	url,
	init = {},
	signal,
	timeoutMs = DEFAULT_TIMEOUT_MS,
	fallbackFormat = "mp3",
}) {
	const combined = requestSignal(signal, timeoutMs);
	combined.throwIfAborted();
	const response = await fetchImpl(url, { ...init, signal: combined });
	if (!response.ok) {
		const detail = await errorDetail(response);
		throw new Error(`${provider} 语音请求失败 (HTTP ${response.status})${detail ? `: ${detail}` : ""}`);
	}
	const buffer = Buffer.from(await response.arrayBuffer());
	if (!buffer.length) throw new Error(`${provider} 语音返回空音频`);
	if (buffer.length > MAX_AUDIO_BYTES) throw new Error(`${provider} 语音音频超过 16MB 上限`);
	const contentType = response.headers?.get?.("content-type") ?? "";
	return { buffer, format: formatFromContentType(contentType, fallbackFormat), contentType };
}

/** 发请求并读 JSON（MiniMax 这类把业务错误放在 200 回包里的引擎自行检查字段）。 */
export async function requestJson({
	fetchImpl = globalThis.fetch,
	provider = "TTS",
	url,
	init = {},
	signal,
	timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
	const combined = requestSignal(signal, timeoutMs);
	combined.throwIfAborted();
	const response = await fetchImpl(url, { ...init, signal: combined });
	if (!response.ok) {
		const detail = await errorDetail(response);
		throw new Error(`${provider} 请求失败 (HTTP ${response.status})${detail ? `: ${detail}` : ""}`);
	}
	const text = await response.text();
	if (!text.trim()) return {};
	try {
		return JSON.parse(text);
	} catch {
		throw new Error(`${provider} 返回了非 JSON 响应: ${truncate(text)}`);
	}
}
