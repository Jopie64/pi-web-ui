import { useEffect, useState } from "react";
import { FiFilter } from "react-icons/fi";
import { useT } from "../../i18n";
import type { UiModelInfo, UiSettingsState } from "../../types";
import { HintTip } from "../HintTip";
import { FieldRow } from "./FieldRow";

type DecisionPatch = Partial<
	Pick<UiSettingsState, "decisionProvider" | "decisionModel" | "decisionEndpoint" | "decisionApiKey">
>;

/** 设置页「决策模型（GEV / Jev）」区块：配置系统级快速判断模型或专用外部决策端点。 */
export function DecisionModelSection({
	settings,
	models,
	onPatch,
}: {
	settings: Pick<UiSettingsState, "decisionProvider" | "decisionModel" | "decisionEndpoint" | "decisionApiKey">;
	models: UiModelInfo[];
	onPatch: (patch: DecisionPatch) => void;
}) {
	const t = useT();
	const provider = settings.decisionProvider ?? "builtin";
	const [endpointDraft, setEndpointDraft] = useState(settings.decisionEndpoint ?? "");
	const [apiKeyDraft, setApiKeyDraft] = useState(settings.decisionApiKey ?? "");
	const [modelDraft, setModelDraft] = useState(settings.decisionModel ?? "");

	useEffect(() => {
		setEndpointDraft(settings.decisionEndpoint ?? "");
	}, [settings.decisionEndpoint]);

	useEffect(() => {
		setApiKeyDraft(settings.decisionApiKey ?? "");
	}, [settings.decisionApiKey]);

	useEffect(() => {
		setModelDraft(settings.decisionModel ?? "");
	}, [settings.decisionModel]);

	return (
		<>
			<div className="set-section-title">
				<FiFilter className="set-section-icon" />
				{t("decisionModelSection")}
				<HintTip text={t("decisionModelSectionDesc")} />
			</div>
			<FieldRow label={t("decisionProviderLabel")}>
				<select
					className="set-select"
					value={provider}
					onChange={(e) => onPatch({ decisionProvider: e.target.value as UiSettingsState["decisionProvider"] })}
				>
					<option value="jev">{t("decisionProviderJev")}</option>
					<option value="openai-json">{t("decisionProviderOpenAiJson")}</option>
					<option value="builtin">{t("decisionProviderBuiltin")}</option>
				</select>
			</FieldRow>

			{provider === "builtin" ? (
				<FieldRow label={t("decisionModelLabel")}>
					<select
						className="set-select"
						value={settings.decisionModel ?? ""}
						onChange={(e) => onPatch({ decisionModel: e.target.value || null })}
					>
						<option value="">{t("decisionModelDefault")}</option>
						{models.map((m) => {
							const key = `${m.provider}/${m.id}`;
							return (
								<option key={key} value={key}>
									{m.name || key}
								</option>
							);
						})}
					</select>
				</FieldRow>
			) : (
				<>
					<FieldRow label={t("decisionEndpointLabel")}>
						<input
							className="set-input"
							type="url"
							placeholder={
								provider === "jev" ? "https://api.typesafe.ai/v1/decide" : "https://api.openai.com/v1/chat/completions"
							}
							value={endpointDraft}
							onChange={(e) => setEndpointDraft(e.target.value)}
							onBlur={() => {
								const next = endpointDraft.trim();
								if (next !== (settings.decisionEndpoint ?? "")) onPatch({ decisionEndpoint: next });
							}}
						/>
					</FieldRow>
					<FieldRow label={t("decisionApiKeyLabel")}>
						<input
							className="set-input"
							type="password"
							placeholder={t("decisionApiKeyPlaceholder")}
							value={apiKeyDraft}
							onChange={(e) => setApiKeyDraft(e.target.value)}
							onBlur={() => {
								const next = apiKeyDraft.trim();
								if (next !== (settings.decisionApiKey ?? "")) onPatch({ decisionApiKey: next });
							}}
						/>
					</FieldRow>
					<FieldRow label={t("decisionModelLabel")}>
						<input
							className="set-input"
							type="text"
							placeholder={provider === "jev" ? "jev-1" : "gpt-4o-mini"}
							value={modelDraft}
							onChange={(e) => setModelDraft(e.target.value)}
							onBlur={() => {
								const next = modelDraft.trim() || null;
								if (next !== (settings.decisionModel ?? null)) onPatch({ decisionModel: next });
							}}
						/>
					</FieldRow>
				</>
			)}
		</>
	);
}
