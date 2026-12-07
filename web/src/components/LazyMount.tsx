import { memo, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";

interface LazyMountProps {
	/** 渲染单元 id（切出来的片是 `msg#40` 这种）。 */
	id: string;
	/** 所属消息 id：占位元素也要能被「按消息跳转」找到。 */
	messageId?: string;
	show: boolean;
	/** 本项**当前**占的高度（缓存命中=实测，否则=估算）；既撑占位，也是补偿基准。 */
	height: number;
	containerRef: RefObject<HTMLDivElement | null>;
	onMeasured?: (id: string, height: number, applied: number) => void;
	lazyRef?: (el: HTMLDivElement | null) => void;
	children: ReactNode;
}

/**
 * 单项懒挂载：没进挂载带时渲染等高占位，进来后挂真身并回报实测高度。
 *
 * 真身带 `data-lazy-shown="1"`：高度回调只认它（占位元素的尺寸永远不许进高度表，
 * 否则「按测出来的高度撑占位」会把误差固化成布局抖动）。
 */
export const LazyMount = memo(function LazyMount({
	id,
	messageId,
	show,
	height,
	containerRef: _containerRef,
	onMeasured,
	lazyRef,
	children,
}: LazyMountProps) {
	const innerRef = useRef<HTMLDivElement>(null);

	useLayoutEffect(() => {
		if (!show) return;
		const inner = innerRef.current;
		if (!inner) return;
		const h = inner.offsetHeight;
		if (h > 0) onMeasured?.(id, h, height);
	}, [show, id, height, onMeasured]);

	if (!show) {
		return (
			<div
				ref={lazyRef}
				className="msg-lazy-ph"
				data-msg-id={messageId ?? id}
				data-lazy-id={id}
				style={{ height }}
				aria-hidden="true"
			/>
		);
	}
	return (
		<div ref={lazyRef} data-lazy-id={id} data-lazy-shown="1">
			<div ref={innerRef}>{children}</div>
		</div>
	);
});
