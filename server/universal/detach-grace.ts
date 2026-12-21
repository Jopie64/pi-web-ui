/**
 * 断开宽限：最后一个界面断开后，短暂保留待回答的交互，
 * 避免「刷新页面 = 拒绝审批/取消问卷」。
 *
 * 从 universal-session.ts 的巨型类里抽出（同一个文件目录下的协作对象）。
 */
export interface DetachGraceHost {
	isDisposed: () => boolean;
	sinkCount: () => number;
	onExpire: () => void;
}

export class DetachGrace {
	private timer: NodeJS.Timeout | null = null;
	private expired = false;

	constructor(
		private readonly graceMs: number,
		private readonly host: DetachGraceHost,
	) {}

	/** 有新界面接入：取消计时并清除过期标记。 */
	noteAttached(): void {
		this.expired = false;
		this.clear();
	}

	/** 最后一个界面断开：开始宽限计时；到期仍无人接入才收口。 */
	arm(): void {
		this.clear();
		this.expired = false;
		this.timer = setTimeout(() => {
			this.timer = null;
			if (this.host.isDisposed() || this.host.sinkCount() > 0) return;
			this.expired = true;
			this.host.onExpire();
		}, this.graceMs);
		this.timer.unref?.();
	}

	clear(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
	}

	/** No sink right now, but the last disconnect is still inside the grace window. */
	canWait(): boolean {
		return this.host.sinkCount() === 0 && this.timer !== null && !this.expired && !this.host.isDisposed();
	}
}
