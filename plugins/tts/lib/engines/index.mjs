/**
 * 在线 HTTP 语音引擎的统一入口：按插件配置决定注册哪些引擎，并给面板一份表单视图。
 *
 * 新增厂商时只加一个适配器文件 + `config.mjs` 里的一项，不再改注册/设置同步逻辑。
 */
import { publicEngineConfig } from "./config.mjs";
import { createElevenLabsEngine, ELEVENLABS_ENGINE_ID, elevenLabsConfigured } from "./elevenlabs.mjs";
import { createMiniMaxEngine, MINIMAX_ENGINE_ID, minimaxConfigured } from "./minimax.mjs";
import { createOpenAIEngine, OPENAI_ENGINE_ID, openaiConfigured } from "./openai.mjs";

export {
	defaultEngineConfig,
	ENGINE_PROVIDERS,
	normalizeEngineConfig,
	providerById,
	publicEngineConfig,
} from "./config.mjs";

export const HTTP_ENGINE_IDS = Object.freeze({
	openai: OPENAI_ENGINE_ID,
	minimax: MINIMAX_ENGINE_ID,
	elevenlabs: ELEVENLABS_ENGINE_ID,
});

/** 按引擎 id 判断是否已配置（面板与注册共用同一判据）。 */
export const ENGINE_CONFIGURED = Object.freeze({
	[OPENAI_ENGINE_ID]: openaiConfigured,
	[MINIMAX_ENGINE_ID]: minimaxConfigured,
	[ELEVENLABS_ENGINE_ID]: elevenLabsConfigured,
});

/** 配置签名：只有真正影响引擎的字段变化才重建。 */
export function engineConfigSignature(config = {}) {
	return JSON.stringify({
		openai: {
			configured: openaiConfigured(config.openai),
			...config.openai,
		},
		minimax: {
			configured: minimaxConfigured(config.minimax),
			...config.minimax,
		},
		elevenlabs: {
			configured: elevenLabsConfigured(config.elevenlabs),
			...config.elevenlabs,
		},
	});
}

/** @param {Record<string, Record<string, unknown>>} [config]
 * @param {{ fetchImpl?: typeof fetch }} [options]
 */
export function createHttpEngines(config = {}, { fetchImpl } = {}) {
	return [
		createOpenAIEngine({ config: config.openai, fetchImpl }),
		createMiniMaxEngine({ config: config.minimax, fetchImpl }),
		createElevenLabsEngine({ config: config.elevenlabs, fetchImpl }),
	].filter(Boolean);
}

export function httpEngineStatus(config = {}) {
	const configured = new Set(createHttpEngines(config).map((engine) => engine.id));
	return publicEngineConfig(config, configured);
}
