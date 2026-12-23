/**
 * 在线语音引擎的配置模型（纯函数，不碰宿主）。
 *
 * 配置由插件自己拥有：非机密字段进 `host.storage`（plugin-data/storage.json），
 * API Key 进 `host.secrets`（加密），在插件页面编辑；不再占用系统设置页。
 *
 * `ENGINE_PROVIDERS` 同时驱动服务端引擎构造、面板表单与文档，新增厂商只加一项。
 */

export const ENGINE_PROVIDERS = [
	{
		id: "openai",
		engineId: "openai-tts",
		label: "OpenAI 兼容语音",
		labelEn: "OpenAI-compatible Voice",
		fields: [
			{ key: "apiKey", type: "password", secret: true, label: "API Key", labelEn: "API key" },
			{
				key: "baseUrl",
				type: "text",
				label: "Base URL",
				labelEn: "Base URL",
				default: "https://api.openai.com/v1",
			},
			{ key: "model", type: "text", label: "模型", labelEn: "Model", default: "gpt-4o-mini-tts" },
			{ key: "voice", type: "text", label: "默认音色", labelEn: "Default voice", default: "alloy" },
			{
				key: "voices",
				type: "text",
				label: "音色清单（逗号分隔）",
				labelEn: "Voice list (comma separated)",
				default: "alloy,ash,ballad,coral,echo,fable,nova,onyx,sage,shimmer,verse",
			},
			{
				key: "authMode",
				type: "select",
				label: "鉴权方式",
				labelEn: "Auth mode",
				options: ["bearer", "api-key"],
				default: "bearer",
			},
		],
	},
	{
		id: "minimax",
		engineId: "minimax-tts",
		label: "MiniMax 语音",
		labelEn: "MiniMax Voice",
		fields: [
			{ key: "apiKey", type: "password", secret: true, label: "API Key", labelEn: "API key" },
			{ key: "groupId", type: "text", label: "GroupId（可选）", labelEn: "Group ID (optional)" },
			{
				key: "baseUrl",
				type: "text",
				label: "Base URL",
				labelEn: "Base URL",
				default: "https://api.minimax.chat/v1",
			},
			{ key: "model", type: "text", label: "模型", labelEn: "Model", default: "speech-02-hd" },
			{
				key: "voice",
				type: "text",
				label: "默认音色 ID",
				labelEn: "Default voice ID",
				default: "male-qn-qingse",
			},
		],
	},
	{
		id: "elevenlabs",
		engineId: "elevenlabs-tts",
		label: "ElevenLabs 语音",
		labelEn: "ElevenLabs Voice",
		fields: [
			{ key: "apiKey", type: "password", secret: true, label: "API Key", labelEn: "API key" },
			{
				key: "model",
				type: "text",
				label: "模型",
				labelEn: "Model",
				default: "eleven_multilingual_v2",
			},
			{ key: "voice", type: "text", label: "默认音色 ID", labelEn: "Default voice ID" },
		],
	},
];

export function providerById(id) {
	return ENGINE_PROVIDERS.find((provider) => provider.id === id) ?? null;
}

/** 默认配置：只含声明了 default 的非机密字段。 */
export function defaultEngineConfig() {
	return Object.fromEntries(
		ENGINE_PROVIDERS.map((provider) => [
			provider.id,
			Object.fromEntries(
				provider.fields.filter((field) => field.default !== undefined).map((field) => [field.key, field.default]),
			),
		]),
	);
}

/** 只保留 schema 认识的字段，补默认值，丢掉空值和非法 select 值。 */
export function normalizeEngineConfig(raw) {
	const config = defaultEngineConfig();
	if (!raw || typeof raw !== "object") return config;
	for (const provider of ENGINE_PROVIDERS) {
		const input = raw[provider.id];
		if (!input || typeof input !== "object") continue;
		for (const field of provider.fields) {
			if (field.secret) continue;
			const value = input[field.key];
			if (value === undefined || value === null) continue;
			const text = String(value).trim();
			if (field.type === "select" && field.options && !field.options.includes(text)) continue;
			config[provider.id][field.key] = text;
		}
	}
	return config;
}

/**
 * 面板视图：字段定义 + 当前值。机密字段永不外传，只给 hasValue。
 * @param {ReturnType<typeof defaultEngineConfig>} config
 * @param {Set<string>} configuredEngineIds
 */
export function publicEngineConfig(config, configuredEngineIds = new Set()) {
	const normalized = normalizeEngineConfig(config);
	return ENGINE_PROVIDERS.map((provider) => ({
		id: provider.id,
		engineId: provider.engineId,
		label: provider.label,
		labelEn: provider.labelEn,
		configured: configuredEngineIds.has(provider.engineId),
		fields: provider.fields.map((field) => {
			const raw = config?.[provider.id]?.[field.key];
			return {
				key: field.key,
				type: field.type,
				label: field.label,
				labelEn: field.labelEn,
				secret: Boolean(field.secret),
				...(field.options ? { options: field.options } : {}),
				value: field.secret ? "" : String(normalized[provider.id][field.key] ?? ""),
				hasValue: Boolean(String(raw ?? "").trim()),
			};
		}),
	}));
}
