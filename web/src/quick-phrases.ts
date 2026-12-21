import type { UiSettingsState } from "./types";
import { zh, type MessageKey } from "./i18n/catalog";

/** Default quick phrases, in display order. */
export const QUICK_PHRASE_DEFAULT_KEYS = [
	"quickPhrase.continue",
	"quickPhrase.publish",
	"quickPhrase.uploadGitHub",
	"quickPhrase.handlePr",
	"quickPhrase.handleIssue",
	"quickPhrase.betterWay",
	"quickPhrase.closeIssue",
] as const satisfies readonly MessageKey[];

/** Resolve the default quick phrases for the current language. */
export function quickPhraseDefaults(t: (key: MessageKey) => string): string[] {
	return QUICK_PHRASE_DEFAULT_KEYS.map((key) => t(key));
}

/** Localize only the untouched server defaults. Edited phrases are user content. */
export function resolveQuickPhrases(
	settings: Pick<UiSettingsState, "quickPhrases" | "quickPhrasesSeeded">,
	t: (key: MessageKey) => string,
): string[] {
	const { quickPhrases, quickPhrasesSeeded } = settings;
	if (
		!quickPhrasesSeeded &&
		quickPhrases.length === QUICK_PHRASE_DEFAULT_KEYS.length &&
		QUICK_PHRASE_DEFAULT_KEYS.every((key, index) => quickPhrases[index] === zh[key])
	) {
		return quickPhraseDefaults(t);
	}
	return quickPhrases;
}
