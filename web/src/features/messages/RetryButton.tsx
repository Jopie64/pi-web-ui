/**
 * Responsibility: 失败轮次上的「重试」按钮（错误块内），触屏走两段式确认再发起请求。
 * Boundaries: 只管按钮与上膛状态；发起 `retry_last`、用量记录由父级 onRetry 负责。
 */

import { FiRefreshCw } from "react-icons/fi";
import { useT } from "../../i18n";
import { useArmToFire } from "./use-arm-to-fire";

export function RetryButton({ onRetry }: { onRetry: () => void }) {
	const t = useT();
	const { armed, tap, cancel } = useArmToFire(onRetry);
	if (armed) {
		return (
			<span className="arm-confirm" role="group">
				<button type="button" className="msg-retry-btn arm-yes" onClick={tap}>
					{t("retryConfirm")}
				</button>
				<button type="button" className="msg-retry-btn arm-no" onClick={cancel}>
					{t("cancel")}
				</button>
			</span>
		);
	}
	return (
		<button type="button" className="msg-retry-btn" title={t("retryLastTip")} onClick={tap}>
			<FiRefreshCw /> {t("retryNow")}
		</button>
	);
}
