import { useEffect, useState } from "react";
import { FiEdit3, FiPlus, FiSend, FiTrash2, FiZap } from "react-icons/fi";
import { useT } from "../../i18n";
import { quickPhraseDefaults } from "../../quick-phrases";
import { requestJson } from "../../api-client";
import type { UiSettingsState } from "../../types";
import {
	DEFAULT_COMPOSER_COMPLETE_MIN_CHARS,
	DEFAULT_COMPOSER_COMPLETE_PROMPT,
	MAX_COMPOSER_COMPLETE_MIN_CHARS,
	MIN_COMPOSER_COMPLETE_MIN_CHARS,
} from "../../../../packages/keel/src/composer-complete-settings";
import { HintTip } from "../HintTip";
import { ToggleRow } from "./ToggleRow";
import { RecapSettings } from "../RecapSettings";

type QuickSettingsSlice = Pick<
	UiSettingsState,
	| "quickPhrases"
	| "quickPhrasesEnabled"
	| "minimalNewChat"
	| "preserveDraftAcrossConversations"
	| "composerCompleteEnabled"
	| "composerCompleteModel"
	| "composerCompleteMinChars"
	| "composerCompleteAutoContinue"
	| "composerCompletePrompt"
	| "composerCompleteReference"
	| "composerCompleteContextScope"
	| "composerCompleteWorkspaceContext"
	| "subagentModels"
>;

/** 设置页「快捷短语与对话入口」Tab。 */
export function QuickTab({
	settings,
	onPatch,
}: {
	settings: QuickSettingsSlice;
	onPatch: (patch: Partial<QuickSettingsSlice>) => void;
}) {
	const t = useT();
	const [quickNew, setQuickNew] = useState("");
	const [quickEdit, setQuickEdit] = useState<{ index: number; value: string } | null>(null);
	const [promptDraft, setPromptDraft] = useState(settings.composerCompletePrompt || DEFAULT_COMPOSER_COMPLETE_PROMPT);
	const [refDraft, setRefDraft] = useState(settings.composerCompleteReference ?? "");
	const [availableModels, setAvailableModels] = useState<UiSettingsState["subagentModels"] | null>(null);

	useEffect(() => {
		setPromptDraft(settings.composerCompletePrompt || DEFAULT_COMPOSER_COMPLETE_PROMPT);
	}, [settings.composerCompletePrompt]);

	useEffect(() => {
		setRefDraft(settings.composerCompleteReference ?? "");
	}, [settings.composerCompleteReference]);

	useEffect(() => {
		if (settings.subagentModels?.length) return;
		const controller = new AbortController();
		requestJson<{ models?: Array<{ provider: string; id: string; label?: string }> }>("/api/quick-ask/models", {
			signal: controller.signal,
		})
			.then((data) => {
				if (Array.isArray(data.models)) {
					setAvailableModels(
						data.models.map((m) => ({
							provider: m.provider,
							id: m.id,
							label: m.label ?? m.id,
						})),
					);
				}
			})
			.catch(() => {});
		return () => controller.abort();
	}, [settings.subagentModels]);

	const models = availableModels ?? settings.subagentModels ?? [];
	const selectedModel = settings.composerCompleteModel ?? "";
	const hasSelectedInCatalog = !selectedModel || models.some((m) => `${m.provider}/${m.id}` === selectedModel);

	const commitQuickEdit = () => {
		if (!quickEdit) return;
		const v = quickEdit.value.trim();
		const i = quickEdit.index;
		setQuickEdit(null);
		if (!v || v === settings.quickPhrases[i]) return;
		const next = [...settings.quickPhrases];
		next[i] = v;
		onPatch({ quickPhrases: next });
	};

	return (
		<div className="set-section">
			<div className="set-section-title">
				<FiSend className="set-section-icon" />
				{t("quickPhrases")}
				<HintTip text={t("quickPhrasesDesc")} />
				<span className="set-count">{settings.quickPhrases.length}</span>
			</div>
			<ToggleRow
				title={t("quickPhrasesEnabled")}
				tip={t("quickPhrasesDesc")}
				enabled={settings.quickPhrasesEnabled}
				onToggle={() => onPatch({ quickPhrasesEnabled: !settings.quickPhrasesEnabled })}
			/>
			<ToggleRow
				title={t("minimalNewChat")}
				tip={t("minimalNewChatDesc")}
				enabled={settings.minimalNewChat ?? false}
				onToggle={() => onPatch({ minimalNewChat: !(settings.minimalNewChat ?? false) })}
			/>
			<ToggleRow
				title={t("preserveDraftAcrossConversations")}
				tip={t("preserveDraftAcrossConversationsDesc")}
				enabled={settings.preserveDraftAcrossConversations ?? false}
				onToggle={() =>
					onPatch({
						preserveDraftAcrossConversations: !(settings.preserveDraftAcrossConversations ?? false),
					})
				}
			/>
			{!settings.quickPhrasesEnabled && <p className="set-hint">{t("quickPhrasesOffHint")}</p>}
			<div className="set-preset-save">
				<input
					className="set-input"
					placeholder={t("quickPhrasesPlaceholder")}
					value={quickNew}
					maxLength={200}
					onChange={(e) => setQuickNew(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter" && quickNew.trim()) {
							onPatch({ quickPhrases: [...settings.quickPhrases, quickNew.trim()] });
							setQuickNew("");
						}
					}}
				/>
				<button
					type="button"
					className="set-save-btn"
					disabled={!quickNew.trim()}
					onClick={() => {
						onPatch({ quickPhrases: [...settings.quickPhrases, quickNew.trim()] });
						setQuickNew("");
					}}
				>
					<FiPlus /> {t("quickPhrasesAdd")}
				</button>
			</div>
			{settings.quickPhrases.length === 0 ? (
				<p className="set-empty">{t("quickPhrasesEmpty")}</p>
			) : (
				<div className="set-list">
					{settings.quickPhrases.map((p, i) => (
						<div className="set-row" key={`${i}:${p}`}>
							{quickEdit?.index === i ? (
								<div className="set-row-info">
									<input
										className="set-input"
										autoFocus
										value={quickEdit.value}
										maxLength={200}
										placeholder={t("quickPhrasesEditPh")}
										onChange={(e) => setQuickEdit({ index: i, value: e.target.value })}
										onKeyDown={(e) => {
											if (e.key === "Enter") commitQuickEdit();
											else if (e.key === "Escape") setQuickEdit(null);
										}}
										onBlur={commitQuickEdit}
									/>
								</div>
							) : (
								<>
									<div className="set-row-info">
										<div className="set-row-name" title={p}>
											{p}
										</div>
									</div>
									<div className="set-row-actions">
										<button
											type="button"
											className="set-icon-btn"
											title={t("quickPhrasesEdit")}
											onClick={() => setQuickEdit({ index: i, value: p })}
										>
											<FiEdit3 />
										</button>
										<button
											type="button"
											className="set-icon-btn"
											title={t("quickPhrasesMoveUp")}
											disabled={i === 0}
											onClick={() => {
												const next = [...settings.quickPhrases];
												[next[i - 1], next[i]] = [next[i], next[i - 1]];
												onPatch({ quickPhrases: next });
											}}
										>
											↑
										</button>
										<button
											type="button"
											className="set-icon-btn"
											title={t("quickPhrasesMoveDown")}
											disabled={i === settings.quickPhrases.length - 1}
											onClick={() => {
												const next = [...settings.quickPhrases];
												[next[i], next[i + 1]] = [next[i + 1], next[i]];
												onPatch({ quickPhrases: next });
											}}
										>
											↓
										</button>
										<button
											type="button"
											className="set-icon-btn danger"
											title={t("quickPhrasesDelete")}
											onClick={() => onPatch({ quickPhrases: settings.quickPhrases.filter((_, j) => j !== i) })}
										>
											<FiTrash2 />
										</button>
									</div>
								</>
							)}
						</div>
					))}
				</div>
			)}
			<div className="compose-toolbar">
				<button
					type="button"
					className="dd-refresh"
					onClick={() => {
						setQuickEdit(null);
						onPatch({ quickPhrases: quickPhraseDefaults(t) });
					}}
				>
					{t("quickPhrasesReset")}
				</button>
			</div>

			<div className="set-section-title" style={{ marginTop: 24 }}>
				<FiZap className="set-section-icon" />
				{t("composerCompleteTitle")}
				<HintTip text={t("composerCompleteDesc")} />
			</div>
			<ToggleRow
				title={t("composerCompleteEnabled")}
				tip={t("composerCompleteEnabledDesc")}
				enabled={settings.composerCompleteEnabled ?? true}
				onToggle={() => onPatch({ composerCompleteEnabled: !(settings.composerCompleteEnabled ?? true) })}
			/>
			<div className="set-row">
				<div className="set-row-info">
					<div className="set-row-name">{t("composerCompleteModel")}</div>
					<div className="set-row-desc">{t("composerCompleteModelDesc")}</div>
				</div>
				<select
					className="set-select"
					aria-label={t("composerCompleteModel")}
					value={selectedModel}
					onChange={(e) => onPatch({ composerCompleteModel: e.target.value || null })}
				>
					<option value="">{t("quickAskFollowModel")}</option>
					{!hasSelectedInCatalog && <option value={selectedModel}>{selectedModel}</option>}
					{models.map((m) => {
						const spec = `${m.provider}/${m.id}`;
						return (
							<option key={spec} value={spec}>
								{m.label && m.label !== m.id ? `${m.label} (${spec})` : spec}
							</option>
						);
					})}
				</select>
			</div>
			<div className="set-row">
				<div className="set-row-info">
					<div className="set-row-name">{t("composerCompleteMinChars")}</div>
					<div className="set-row-desc">{t("composerCompleteMinCharsDesc")}</div>
				</div>
				<input
					type="number"
					className="set-input"
					style={{ width: 84, textAlign: "center" }}
					aria-label={t("composerCompleteMinChars")}
					min={MIN_COMPOSER_COMPLETE_MIN_CHARS}
					max={MAX_COMPOSER_COMPLETE_MIN_CHARS}
					value={settings.composerCompleteMinChars ?? DEFAULT_COMPOSER_COMPLETE_MIN_CHARS}
					onChange={(e) => {
						const n = Number(e.target.value);
						if (!Number.isFinite(n)) return;
						const clamped = Math.min(
							MAX_COMPOSER_COMPLETE_MIN_CHARS,
							Math.max(MIN_COMPOSER_COMPLETE_MIN_CHARS, Math.round(n)),
						);
						onPatch({ composerCompleteMinChars: clamped });
					}}
				/>
			</div>
			<ToggleRow
				title={t("composerCompleteAutoContinue")}
				tip={t("composerCompleteAutoContinueDesc")}
				enabled={settings.composerCompleteAutoContinue ?? false}
				onToggle={() =>
					onPatch({
						composerCompleteAutoContinue: !(settings.composerCompleteAutoContinue ?? false),
					})
				}
			/>
			<div className="set-row">
				<div className="set-row-info">
					<div className="set-row-name">{t("composerCompleteContextScope")}</div>
					<div className="set-row-desc">{t("composerCompleteContextScopeDesc")}</div>
				</div>
				<select
					className="set-select"
					aria-label={t("composerCompleteContextScope")}
					value={settings.composerCompleteContextScope ?? "recent"}
					onChange={(e) =>
						onPatch({
							composerCompleteContextScope: e.target.value as "off" | "recent" | "last_assistant",
						})
					}
				>
					<option value="recent">{t("composerCompleteContextRecent")}</option>
					<option value="last_assistant">{t("composerCompleteContextLastAssistant")}</option>
					<option value="off">{t("composerCompleteContextOff")}</option>
				</select>
			</div>
			<ToggleRow
				title={t("composerCompleteWorkspaceContext")}
				tip={t("composerCompleteWorkspaceContextDesc")}
				enabled={settings.composerCompleteWorkspaceContext ?? true}
				onToggle={() =>
					onPatch({
						composerCompleteWorkspaceContext: !(settings.composerCompleteWorkspaceContext ?? true),
					})
				}
			/>
			<div className="set-field-block" style={{ marginTop: 12 }}>
				<div className="set-row-info" style={{ marginBottom: 6 }}>
					<div className="set-row-name">{t("composerCompletePrompt")}</div>
					<div className="set-row-desc">{t("composerCompletePromptDesc")}</div>
				</div>
				<textarea
					className="set-input"
					style={{ width: "100%", minHeight: 88, resize: "vertical", padding: "8px 10px", lineHeight: 1.5 }}
					value={promptDraft}
					onChange={(e) => setPromptDraft(e.target.value)}
					onBlur={() => {
						const trimmed = promptDraft.trim();
						const next = trimmed || DEFAULT_COMPOSER_COMPLETE_PROMPT;
						setPromptDraft(next);
						if (next !== settings.composerCompletePrompt) {
							onPatch({ composerCompletePrompt: next });
						}
					}}
				/>
				<div className="compose-toolbar" style={{ marginTop: 6 }}>
					<button
						type="button"
						className="dd-refresh"
						onClick={() => {
							setPromptDraft(DEFAULT_COMPOSER_COMPLETE_PROMPT);
							onPatch({ composerCompletePrompt: DEFAULT_COMPOSER_COMPLETE_PROMPT });
						}}
					>
						{t("composerCompletePromptReset")}
					</button>
				</div>
			</div>
			<div className="set-field-block" style={{ marginTop: 12 }}>
				<div className="set-row-info" style={{ marginBottom: 6 }}>
					<div className="set-row-name">{t("composerCompleteReference")}</div>
					<div className="set-row-desc">{t("composerCompleteReferenceDesc")}</div>
				</div>
				<textarea
					className="set-input"
					style={{ width: "100%", minHeight: 88, resize: "vertical", padding: "8px 10px", lineHeight: 1.5 }}
					placeholder={t("composerCompleteReferencePlaceholder")}
					value={refDraft}
					onChange={(e) => setRefDraft(e.target.value)}
					onBlur={() => {
						if (refDraft !== (settings.composerCompleteReference ?? "")) {
							onPatch({ composerCompleteReference: refDraft });
						}
					}}
				/>
			</div>
			<RecapSettings models={models} />
		</div>
	);
}
