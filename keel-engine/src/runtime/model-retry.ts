/**
 * 模型请求的**瞬时失败判定 + 退避**（单源）。
 *
 * 责任：一轮里模型调用拿到 `stopReason: "error"` 之后，「这次该不该重试、等多久」只在这里判。
 * 为什么按文案判：`@earendil-works/pi-ai` 把状态码与响应体拍平成 `errorMessage` 文本才交给引擎，
 * 窄口里没有结构化状态码；判据表只此一份，调用点不许再写第二份。
 * 边界：不 sleep、不重试、不碰会话状态；abort 与 overflow 由调用方算好传进来（它们优先于一切文案）。
 */

/** 瞬时失败特征：命中即重试（429 / 超时 / 5xx / 传输层断连）。 */
const RETRYABLE_PATTERNS: readonly RegExp[] = [
	/\b(408|409|429)\b/,
	/\b5\d{2}\b/,
	/overloaded/i,
	/rate[ -]?limit/i,
	/timed? ?out/i,
	/UND_ERR_[A-Z_]+/,
	/\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN)\b/,
	/fetch failed/i,
	/connection error/i,
	/socket hang up/i,
	// 流开了却没给终态消息（turn-loop 补的合成错误）：按传输截断处理。
	/stream ended without a final message/i,
];

/** 确定性失败：重试只会重复烧钱或重复要用户改配置，必须先于可重试表判定。 */
const NON_RETRYABLE_PATTERNS: readonly RegExp[] = [
	/\b(400|401|403|404|422)\b/,
	/model not found/i,
	/prompt is too long|context (?:length|window)|maximum context/i,
	/invalid api key|unauthorized|authentication/i,
];

export function isRetryableModelError(errorMessage: string | undefined): boolean {
	const text = (errorMessage ?? "").trim();
	if (!text) return false;
	if (NON_RETRYABLE_PATTERNS.some((re) => re.test(text))) return false;
	return RETRYABLE_PATTERNS.some((re) => re.test(text));
}

export interface ModelStepRetryInput {
	readonly stopReason?: string;
	readonly errorMessage?: string;
	/** 本次尝试是否已把增量（文本 / 思考 / 工具参数）吐给宿主：吐过就不能重来，否则界面会拼出两段。 */
	readonly streamed: boolean;
	readonly overflow: boolean;
	readonly aborted: boolean;
	/** 本步已经重试过的次数。 */
	readonly retries: number;
	readonly maxRetries: number;
}

export function shouldRetryModelStep(input: ModelStepRetryInput): boolean {
	if (input.aborted || input.overflow) return false;
	if (input.stopReason !== "error") return false;
	if (input.streamed) return false;
	if (input.retries >= input.maxRetries) return false;
	return isRetryableModelError(input.errorMessage);
}

/** 重试次数归一化：非法即 0（引擎不给默认值，默认值归宿主设置）。 */
export function normalizeMaxRetries(value: unknown): number {
	const n = Math.floor(Number(value));
	if (!Number.isFinite(n)) return 0;
	return Math.min(100, Math.max(0, n));
}

/** 指数退避（与 pi 引擎同形）：0.5s 起、8s 封顶、向下抖动 ≤25% 防整点重试打堆。retryIndex 从 0 起。 */
export function modelRetryDelayMs(retryIndex: number, random: () => number = Math.random): number {
	const baseMs = Math.min(0.5 * 2 ** Math.max(0, retryIndex), 8) * 1000;
	return Math.round(baseMs * (1 - random() * 0.25));
}

/** 可中止的等待：中止立刻返回 false，调用方据此按「已中止」收尾而不是继续重试。 */
export function retrySleep(ms: number, signal: AbortSignal): Promise<boolean> {
	if (signal.aborted) return Promise.resolve(false);
	return new Promise((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve(false);
		};
		const timer = setTimeout(
			() => {
				signal.removeEventListener("abort", onAbort);
				resolve(true);
			},
			Math.max(0, ms),
		);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}
