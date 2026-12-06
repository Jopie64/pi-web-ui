/*
 * 会话 recap 的输入框上方一行（方案 B：折叠一行 / 展开一段三段卡）。
 * 只消费 `useRecap()` 的结果；不改协议、不写会话记录，也不在这里决定何时生成。
 */
import { memo, useCallback, useEffect, useState, type RefObject } from "react";
import { copyText } from "../clipboard";
import { HostIcon } from "../host-icon";
import { useI18n, useT } from "../i18n";
import { formatRecapAge, saveRecapSettings, useRecapSettings, type RecapContext, type RecapEntry } from "../recap";
import { useRecap } from "../use-recap";

const CARD_ID = "recapbar-card";

function cardText(entry: RecapEntry, labels: { goal: string; now: string; next: string }): string {
	const segments = entry.segments;
	if (!segments) return entry.text;
	return [
		`${labels.goal}: ${segments.goal}`,
		`${labels.now}: ${segments.now}`,
		segments.next ? `${labels.next}: ${segments.next}` : "",
	]
		.filter(Boolean)
		.join("\n");
}

export const RecapBar = memo(function RecapBar({
	context,
	streaming,
	rowRef,
}: {
	context: RecapContext;
	streaming: boolean;
	/** 供 `use-composer-resize` 量高：这一行属于「输入框上方那条带子」。 */
	rowRef?: RefObject<HTMLDivElement | null>;
}) {
	const t = useT();
	const { locale } = useI18n();
	const settings = useRecapSettings();
	const { entry, phase, error, stale, refresh } = useRecap(context, settings, streaming);
	// 展开偏好与开关/模型同住一份设置：切视图或组件重挂载后保持原状，也不怕移动端输入区重排。
	const open = settings.expanded;
	const [copied, setCopied] = useState(false);

	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), 1200);
		return () => clearTimeout(timer);
	}, [copied]);

	const labels = { goal: t("recapGoal"), now: t("recapNow"), next: t("recapNext") };
	const loading = phase === "loading";
	const failed = phase === "error";
	const hasEntry = entry !== null;
	const headline = hasEntry
		? entry.segments
			? entry.segments.goal
			: entry.text
		: loading
			? t("recapLoading")
			: failed
				? t("recapFailed")
				: t("recapEmpty");

	const onCopy = useCallback(() => {
		if (!entry) return;
		void copyText(cardText(entry, labels)).then((ok) => {
			if (ok) setCopied(true);
		});
	}, [entry, labels.goal, labels.next, labels.now]);

	// 空会话没有可回顾的正文：既不留空行，也不发一次注定 404 的请求（还会吃掉 40s 冷却）。
	if (!settings.enabled || context.revision <= 0) return null;
	if (!settings.model) {
		return (
			<div className="recapbar is-hint" role="note" ref={rowRef}>
				<HostIcon name="notebook" className="recapbar-lead" />
				<span className="recapbar-text">{t("recapModelMissing")}</span>
			</div>
		);
	}

	return (
		<div className="recapbar" ref={rowRef} data-state={failed ? "error" : loading ? "loading" : stale ? "stale" : "ok"}>
			<button
				type="button"
				className="recapbar-main"
				aria-expanded={open}
				aria-controls={hasEntry ? CARD_ID : undefined}
				title={hasEntry ? t("recapOpen") : t("recapEmpty")}
				onClick={() => {
					// 生成中还没有可展开的内容：这一下什么都不做，别把「等」误判成「再来一次」。
					if (!hasEntry) {
						if (!loading) refresh();
						return;
					}
					saveRecapSettings({ expanded: !open });
				}}
			>
				<HostIcon name={failed ? "alert" : "notebook"} className="recapbar-lead" />
				<span className="recapbar-text">{headline}</span>
				{stale && hasEntry && <span className="recapbar-flag">{t("recapStale")}</span>}
				{hasEntry && (
					<span className="recapbar-chev" data-open={open ? "true" : "false"}>
						<HostIcon name="chevron-down" />
					</span>
				)}
			</button>
			<button
				type="button"
				className={`recapbar-refresh${loading ? " is-spin" : ""}`}
				aria-label={t("recapRefresh")}
				title={streaming ? t("recapStreamingHint") : t("recapRefresh")}
				disabled={loading || streaming}
				onClick={refresh}
			>
				<HostIcon name="refresh" />
			</button>

			{open && entry && (
				<div className="recapbar-card" id={CARD_ID}>
					{failed && (
						<div className="recapbar-error" role="status">
							{t(error === "model" ? "recapErrorModel" : error === "empty" ? "recapErrorEmpty" : "recapErrorFailed")}
						</div>
					)}
					{entry.segments ? (
						<>
							<Seg label={labels.goal} tone="goal" text={entry.segments.goal} />
							<Seg label={labels.now} tone="now" text={entry.segments.now} />
							<Seg label={labels.next} tone="next" text={entry.segments.next || "—"} />
						</>
					) : (
						<p className="recapbar-body">{entry.text}</p>
					)}
					<div className="recapbar-foot">
						<span className="recapbar-source">
							{entry.model} · {formatRecapAge(entry.at, locale)} · {t("recapSideQuery")}
						</span>
						<span className="recapbar-actions">
							<button type="button" className="recapbar-link" onClick={onCopy}>
								{copied ? t("recapCopied") : t("recapCopy")}
							</button>
							<button type="button" className="recapbar-link" onClick={refresh} disabled={loading || streaming}>
								{hasEntry ? t("recapRefresh") : t("recapRetry")}
							</button>
						</span>
					</div>
				</div>
			)}
		</div>
	);
});

function Seg({ label, tone, text }: { label: string; tone: "goal" | "now" | "next"; text: string }) {
	return (
		<div className="recapbar-seg">
			<span className={`recapbar-seg-label ${tone}`}>{label}</span>
			<span className="recapbar-seg-text">{text}</span>
		</div>
	);
}
