import { spawn } from "node:child_process";
import { importOnDemand } from "./on-demand-dep.mjs";

export function speechReplyText(input, maxChars = 160) {
	let text = String(input || "")
		.replace(/```[\s\S]*?(?:```|$)/g, " ")
		.replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/<[^>]+>/g, " ")
		.replace(/^\s{0,3}(?:#{1,6}|>|[-*+])\s+/gm, "")
		.replace(/[`*_~|]/g, "")
		.replace(/\s+/g, " ")
		.trim();
	const truncated = text.length > maxChars;
	if (truncated) text = `${text.slice(0, maxChars).trimEnd()}。更多内容请查看文字回复。`;
	return { text, truncated };
}

async function ffmpegPcm(executable, input, signal) {
	return new Promise((resolve, reject) => {
		const child = spawn(
			executable,
			["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-f", "s16le", "-ar", "24000", "-ac", "1", "pipe:1"],
			{ windowsHide: true, signal, timeout: 30000, stdio: ["pipe", "pipe", "pipe"] },
		);
		const chunks = [];
		let length = 0;
		let error;
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			length += chunk.length;
			if (length > 16 * 1024 * 1024) {
				error = new Error("QQ 语音音频过大");
				child.kill();
			} else chunks.push(chunk);
		});
		child.stderr.on("data", (chunk) => {
			stderr = `${stderr}${chunk}`.slice(-1024);
		});
		child.on("error", (err) => {
			error = err;
		});
		child.on("close", (code) => {
			if (error) reject(error);
			else if (code !== 0) reject(new Error(`QQ 语音转码失败：${stderr}`));
			else resolve(Buffer.concat(chunks));
		});
		child.stdin.on("error", () => {});
		child.stdin.end(input);
	});
}

const MAX_QQ_VOICE_MS = 60000;
const SAFE_SEGMENT_SECONDS = 58;

/**
 * 把单声道 s16le PCM 按安全时长（默认 58 秒，留 2 秒余量给 SILK 帧对齐）切成多段，
 * 保证每段编码后不超过 QQ 平台 60 秒上限。
 */
export function slicePcmChunks(pcm, sampleRate, maxSeconds = SAFE_SEGMENT_SECONDS) {
	const buf = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
	if (!buf.length) return [];
	const rate = Number(sampleRate) > 0 ? Number(sampleRate) : 24000;
	const bytesPerSample = 2; // s16le mono
	const maxBytes = Math.max(bytesPerSample, Math.floor(rate * maxSeconds) * bytesPerSample);
	if (buf.length <= maxBytes) return [buf];
	const chunks = [];
	for (let offset = 0; offset < buf.length; offset += maxBytes) {
		const end = Math.min(buf.length, offset + maxBytes);
		// 对齐到 2 字节样本边界，避免尾部出现半个采样点。
		const alignedEnd = end - ((end - offset) % bytesPerSample);
		if (alignedEnd > offset) chunks.push(buf.subarray(offset, alignedEnd));
	}
	return chunks;
}

export function createQqVoiceRenderer(host) {
	let codecPromise;
	let ffmpegPromise;
	async function dependency(name, spec) {
		const mod = await importOnDemand(host, name, spec);
		if (!mod) throw new Error(`QQ 语音组件 ${spec} 安装失败，请检查网络`);
		return mod;
	}
	async function ensureFfmpeg() {
		if (!ffmpegPromise)
			ffmpegPromise = dependency("ffmpeg-static", "ffmpeg-static@5.3.0").catch((error) => {
				ffmpegPromise = undefined;
				throw error;
			});
		return (await ffmpegPromise).default;
	}
	return async (text, config, { signal } = {}) => {
		const audio = await host.tts.synthesize({
			text,
			engine: config.voiceEngine || "builtin",
			voice: config.voiceSpeaker || "",
			rate: Number(config.voiceRate) || 1,
			signal,
		});
		signal?.throwIfAborted();
		if (!codecPromise)
			codecPromise = dependency("silk-wasm", "silk-wasm@3.7.1").catch((error) => {
				codecPromise = undefined;
				throw error;
			});
		const codec = await codecPromise;
		signal?.throwIfAborted();
		if (codec.isSilk(audio.buffer)) {
			return [{ buffer: Buffer.from(audio.buffer), fileName: "reply.silk", kind: "voice" }];
		}

		let pcm = audio.buffer;
		let sampleRate = audio.sampleRate || 0;
		const isRawPcm = audio.format === "pcm";
		if (audio.format !== "wav" && !isRawPcm) {
			const ffmpeg = await ensureFfmpeg();
			signal?.throwIfAborted();
			pcm = await ffmpegPcm(ffmpeg, pcm, signal);
			sampleRate = 24000;
		} else if (audio.format === "wav") {
			// 短 WAV 直接编码（免去拉取 ffmpeg）；只有超过 60 秒才转标准 PCM 切片。
			const encoded = await codec.encode(pcm, sampleRate);
			signal?.throwIfAborted();
			if (encoded.data?.length && encoded.duration <= MAX_QQ_VOICE_MS) {
				return [{ buffer: Buffer.from(encoded.data), fileName: "reply.silk", kind: "voice" }];
			}
			const ffmpeg = await ensureFfmpeg();
			signal?.throwIfAborted();
			pcm = await ffmpegPcm(ffmpeg, audio.buffer, signal);
			sampleRate = 24000;
		}

		const segments = [];
		for (const chunk of slicePcmChunks(pcm, sampleRate)) {
			signal?.throwIfAborted();
			const encoded = await codec.encode(chunk, sampleRate);
			signal?.throwIfAborted();
			if (!encoded.data?.length || encoded.duration > MAX_QQ_VOICE_MS) {
				throw new Error("QQ 语音须为 60 秒内的有效音频");
			}
			segments.push({ buffer: Buffer.from(encoded.data), fileName: "reply.silk", kind: "voice" });
		}
		if (segments.length === 0) throw new Error("QQ 语音须为 60 秒内的有效音频");
		return segments;
	};
}
