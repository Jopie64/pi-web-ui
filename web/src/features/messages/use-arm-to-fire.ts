/**
 * Responsibility: 把两段式误触守卫接到 React（上膛状态 + 自动解除定时器）。
 * Boundaries: 只在触控布局（`use-coarse-pointer` 的断点）上膛，鼠标一次点按直接执行；
 * 按钮长什么样由调用方决定，策略判定全部在 arm-guard.ts。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useCoarsePointer } from "../../use-coarse-pointer";
import { ARM_MIN_MS, ARM_WINDOW_MS, armDecision } from "./arm-guard";

export function useArmToFire(onFire: () => void, windowMs: number = ARM_WINDOW_MS, minMs: number = ARM_MIN_MS) {
	const coarse = useCoarsePointer();
	const [armedAt, setArmedAt] = useState<number | null>(null);
	const timer = useRef(0);

	const disarm = useCallback(() => {
		if (timer.current) window.clearTimeout(timer.current);
		timer.current = 0;
		setArmedAt(null);
	}, []);

	useEffect(
		() => () => {
			if (timer.current) window.clearTimeout(timer.current);
			timer.current = 0;
		},
		[],
	);

	const tap = useCallback(() => {
		if (!coarse) {
			disarm();
			onFire();
			return;
		}
		const now = Date.now();
		const decision = armDecision(armedAt, now, windowMs, minMs);
		if (decision === "ignore") return;
		if (decision === "fire") {
			disarm();
			onFire();
			return;
		}
		if (timer.current) window.clearTimeout(timer.current);
		setArmedAt(now);
		timer.current = window.setTimeout(() => {
			timer.current = 0;
			setArmedAt(null);
		}, windowMs);
	}, [armedAt, coarse, disarm, minMs, onFire, windowMs]);

	return { armed: armedAt !== null, tap, cancel: disarm };
}
