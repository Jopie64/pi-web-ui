import type { CanvasEngineId } from "../../shared/protocol.js";

/** 画布可选引擎的唯一运行时清单：`Record<CanvasEngineId, true>` 在协议增删引擎时编译期报错。 */
const CANVAS_ENGINE_FLAGS: Record<CanvasEngineId, true> = {
	pi: true,
	dsh: true,
	codex: true,
	claude: true,
	agy: true,
	opencode: true,
	durable: true,
};

export const CANVAS_ENGINE_IDS: readonly CanvasEngineId[] = Object.keys(CANVAS_ENGINE_FLAGS) as CanvasEngineId[];

const CANVAS_ENGINE_SET: ReadonlySet<string> = new Set(CANVAS_ENGINE_IDS);

export function isCanvasEngineId(value: unknown): value is CanvasEngineId {
	return typeof value === "string" && CANVAS_ENGINE_SET.has(value);
}
