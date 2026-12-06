import type { CSSProperties } from "react";
import { HostIcon } from "../../host-icon";

/**
 * 输入框右上角的「模式徽标」：计划模式 / 群组计划模式，点关闭按钮退出。
 *
 * 两个徽标原本是 `ChatInput.tsx` 里两段一模一样的内联样式（各 15 行 style 对象），
 * 加一个就要复制一遍。行数棘轮只许降（`tests/unit/frontend-arch-guard.test.ts`），
 * 所以样式与渲染收到这里，`ChatInput` 只声明「现在有哪几个徽标」。
 */
export interface ComposerModeChip {
	label: string;
	title: string;
	onDismiss: () => void;
}

const CHIP_STYLE: CSSProperties = {
	display: "inline-flex",
	alignItems: "center",
	gap: 4,
	fontSize: "var(--fs-11)",
	color: "var(--accent, #38bdf8)",
	background: "var(--accent-soft, rgba(56, 189, 248, 0.1))",
	padding: "2px 8px",
	borderRadius: 12,
	position: "absolute",
	right: 12,
	top: 8,
	cursor: "pointer",
	border: "1px solid var(--border, rgba(255, 255, 255, 0.1))",
	zIndex: 2,
};

export function ComposerModeChips({ chips }: { chips: ReadonlyArray<ComposerModeChip | null | false> }) {
	return (
		<>
			{chips.map((chip, index) =>
				chip ? (
					<button
						// 徽标顺序稳定、数量极少：index 做 key 不会踩重排问题。
						key={`${chip.label}-${index}`}
						type="button"
						style={CHIP_STYLE}
						onClick={chip.onDismiss}
						title={chip.title}
					>
						<HostIcon name="clipboard" /> {chip.label}{" "}
						<span style={{ marginLeft: 2, opacity: 0.7 }}>
							<HostIcon name="x" />
						</span>
					</button>
				) : null,
			)}
		</>
	);
}
