/** 工作区切换期间的骨架屏：旧对话先离场，等目标工作区的快照到达（#1206）。 */
export function WorkspaceSwitchSkeleton() {
	return (
		<div className="messages workspace-switch-skeleton" aria-hidden="true">
			{[0, 1, 2, 3, 4].map((row) => (
				<div key={row} className={`workspace-switch-row ${row % 2 === 0 ? "assistant" : "user"}`}>
					<span className="workspace-switch-line" style={{ width: `${88 - row * 9}%` }} />
					<span className="workspace-switch-line" style={{ width: `${64 + row * 5}%` }} />
					{row % 2 === 0 && <span className="workspace-switch-line" style={{ width: "42%" }} />}
				</div>
			))}
		</div>
	);
}
