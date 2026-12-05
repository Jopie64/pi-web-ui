import { useCallback, useEffect, useRef, useState } from "react";
import { copyText } from "./clipboard";

interface UseCopyFeedbackOptions {
	duration?: number;
	onSuccess?: (text: string) => void;
	onError?: (error: unknown) => void;
}

interface UseCopyFeedbackResult {
	copied: boolean;
	copy: (text: string) => Promise<boolean>;
	reset: () => void;
}

export { fallbackCopyText } from "./clipboard";

/**
 * 兼容旧名：实现只有 `web/src/clipboard.ts` 的 `copyText` 一处（这里不再自带兜底）。
 * 新代码直接 `import { copyText } from "../clipboard"`。
 */
export const copyTextToClipboard = copyText;

export function useCopyFeedback(options: UseCopyFeedbackOptions = {}): UseCopyFeedbackResult {
	const { duration = 2000, onSuccess, onError } = options;
	const [copied, setCopied] = useState(false);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const clearTimer = useCallback(() => {
		if (timerRef.current !== null) {
			clearTimeout(timerRef.current);
			timerRef.current = null;
		}
	}, []);

	const reset = useCallback(() => {
		clearTimer();
		setCopied(false);
	}, [clearTimer]);

	useEffect(() => {
		return () => {
			clearTimer();
		};
	}, [clearTimer]);

	const copy = useCallback(
		async (text: string): Promise<boolean> => {
			let ok = false;
			try {
				ok = await copyText(text);
			} catch (err) {
				ok = false;
				if (onError) onError(err);
			}

			if (ok) {
				setCopied(true);
				clearTimer();
				timerRef.current = setTimeout(() => {
					setCopied(false);
					timerRef.current = null;
				}, duration);
				onSuccess?.(text);
			} else if (onError && !ok) {
				onError(new Error("Copy failed"));
			}

			return ok;
		},
		[duration, onSuccess, onError, clearTimer],
	);

	return { copied, copy, reset };
}
