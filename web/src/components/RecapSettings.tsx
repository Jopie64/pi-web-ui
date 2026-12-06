/*
 * 「会话 recap」设置块（设置 → 快捷短语与对话入口）。
 * 这里的开关与模型只落 localStorage（`recap.ts` 单源），不进服务端 settings schema。
 */
import { FiBookOpen } from "react-icons/fi";
import { useT } from "../i18n";
import { clearRecapCache, saveRecapSettings, useRecapSettings } from "../recap";
import { HintTip } from "./HintTip";
import { ToggleRow } from "./settings/ToggleRow";

export function RecapSettings({ models }: { models: ReadonlyArray<{ provider: string; id: string; label?: string }> }) {
	const t = useT();
	const settings = useRecapSettings();
	const spec = settings.model;
	const known = !spec || models.some((model) => `${model.provider}/${model.id}` === spec);

	return (
		<>
			<div className="set-section-title" style={{ marginTop: 24 }}>
				<FiBookOpen className="set-section-icon" />
				{t("recapTitle")}
				<HintTip text={t("recapDesc")} />
			</div>
			<ToggleRow
				title={t("recapEnabled")}
				subtitle={t("recapEnabledDesc")}
				enabled={settings.enabled}
				onToggle={() => {
					saveRecapSettings({ enabled: !settings.enabled });
					// 关掉就把本机摘要一起清掉：默认关闭的意义包括不留下上一段对话的摘要。
					if (settings.enabled) clearRecapCache();
				}}
			/>
			<div className="set-row">
				<div className="set-row-info">
					<div className="set-row-name">{t("recapModel")}</div>
					<div className="set-row-desc">{t("recapModelDesc")}</div>
				</div>
				<select
					className="set-select"
					aria-label={t("recapModel")}
					value={spec}
					onChange={(event) => saveRecapSettings({ model: event.target.value })}
				>
					<option value="">{t("recapNoModel")}</option>
					{!known && <option value={spec}>{spec}</option>}
					{models.map((model) => {
						const value = `${model.provider}/${model.id}`;
						return (
							<option key={value} value={value}>
								{model.label && model.label !== model.id ? `${model.label} (${value})` : value}
							</option>
						);
					})}
				</select>
			</div>
			<div className="set-row">
				<div className="set-row-info">
					<div className="set-row-name">{t("recapCache")}</div>
					<div className="set-row-desc">{t("recapCacheDesc")}</div>
				</div>
				<button type="button" className="dd-refresh" onClick={() => clearRecapCache()}>
					{t("recapCacheClear")}
				</button>
			</div>
		</>
	);
}
