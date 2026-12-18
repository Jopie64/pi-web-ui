/**
 * 启动期后台执行者登记：调度器、常驻插件、画布触发器。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。「无客户端连接也该活着」的组件
 * 在这里注册，具体实例由组合根持有并注入。
 */
import type { BackgroundExecutorRegistry } from "../../background-executors.js";
import type { CanvasTriggerPoller } from "../../canvas/canvas-trigger-poller.js";
import type { PluginManager } from "../../plugins.js";
import { resolveConfigEnv } from "../../server-config.js";
import { schedulerHealth, type SchedulerStore } from "../../scheduler-tasks.js";

export interface BackgroundBootDeps {
	backgroundExecutors: BackgroundExecutorRegistry;
	scheduler: SchedulerStore;
	pluginMgr: PluginManager;
	canvasTriggerPoller: CanvasTriggerPoller;
}

export function registerBootExecutors(deps: BackgroundBootDeps): void {
	const { backgroundExecutors, scheduler, pluginMgr, canvasTriggerPoller } = deps;
	// 只影响 boot 期插件诊断文案的语言（无客户端时取不到 cs.getLang()），复用已有的 KEEL_LOCALE。
	const bootLang = (): string => resolveConfigEnv("locale", "KEEL_LOCALE")?.trim() || "zh";

	backgroundExecutors.register({
		id: "scheduler",
		kind: "boot",
		start: () => {
			scheduler.start();
		},
		// 判据（读盘失败 / 到期未触发 / 在跑数 / 最近失败）全在 `schedulerHealth()`：引导文件只转交一份视图
		// 加一份运行时事实（在飞执行含孤儿、读盘错误）。
		health: () => schedulerHealth(scheduler.list(), Date.now(), scheduler.runtimeState()),
	});
	backgroundExecutors.register({
		id: "plugins:always-on",
		kind: "boot",
		// 激活失败通常是暂时的（数据目录瞬断 / 外部依赖未就绪）：5min 冷却、最多 3 次，之后只报警。
		restart: "on-failure",
		start: async () => {
			const plugins = await pluginMgr.rescanAlwaysOn(bootLang);
			const alwaysOn = plugins.filter((p) => p.alwaysOn === true);
			const failed = alwaysOn.filter((p) => p.error);
			if (failed.length > 0) {
				throw new Error(
					`${failed.length}/${alwaysOn.length} alwaysOn plugin(s) failed: ${failed.map((p) => p.id).join(", ")}`,
				);
			}
		},
		health: () => {
			const loaded = pluginMgr.alwaysOnSnapshot();
			const broken = loaded.filter((p) => !p.active);
			// 出站/入站的死信与积压是「静默失败」的唯一可观测出口，一起进 health。
			const delivery = pluginMgr.deliveryStats();
			const deadLetters = delivery.totalDead;
			return {
				ok: broken.length === 0,
				detail:
					broken.length > 0
						? `${broken.length}/${loaded.length} alwaysOn plugin(s) not active: ${broken.map((p) => p.id).join(", ")}`
						: `${loaded.length} alwaysOn plugin(s) active; outbox queued ${delivery.totalQueued}, dead letters ${deadLetters}`,
				stats: {
					active: loaded.length - broken.length,
					total: loaded.length,
					ids: loaded.map((p) => p.id),
					outbox: delivery.plugins,
					outboxQueued: delivery.totalQueued,
					deadLetters,
				},
			};
		},
	});
	backgroundExecutors.register({
		id: "canvas-triggers",
		kind: "boot",
		start: () => {
			canvasTriggerPoller.start();
		},
		stop: () => {
			canvasTriggerPoller.stop();
		},
		health: () => canvasTriggerPoller.health(),
	});
}
