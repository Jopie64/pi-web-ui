/**
 * `/api/health`：免鉴权健康端点，含内核身份、存储/界面资源完整性与后台执行者状态。
 *
 * 从 server/index.ts 抽出（Phase 2 组合根收窄）。内核信息每次请求现算，uptime 才是活的。
 */
import type { Express } from "express";
import { VERSION } from "@earendil-works/pi-coding-agent";
import type { EngineId } from "../../../shared/protocol.js";
import { PROTOCOL_VERSION } from "../../../shared/protocol-version.js";
import { resolveWebBuild, webBuildHealth } from "../../../shared/web-build.js";
import type { BackgroundExecutorRegistry } from "../../background-executors.js";
import type { LaunchOrigin } from "../../core/runtime/launch-origin.js";
import { buildKernelInfo } from "../../kernel-identity.js";
import { sdkCopies } from "../../sdk-origin.js";
import { resolveConfigEnv } from "../../server-config.js";
import { storageIntegritySnapshot } from "../../versioned-doc.js";
import { webDistPath } from "../web-static/index.js";

export interface HealthDeps {
	app: Express;
	appVersion: () => string;
	packageRoot: () => string;
	origin: LaunchOrigin;
	kernelBoot: { startedAt: number; lockState: "held" | "disabled" };
	getCurrentDefaultEngine: () => EngineId;
	getBackgroundExecutors: () => BackgroundExecutorRegistry;
}

export function mountHealthRoute(deps: HealthDeps): void {
	const { app, appVersion, packageRoot, origin, kernelBoot, getCurrentDefaultEngine, getBackgroundExecutors } = deps;

	/** 内核块：每次请求现算，uptime 才是活的。 */
	const kernelInfo = () =>
		buildKernelInfo({
			version: appVersion(),
			packageRoot: packageRoot(),
			protocol: PROTOCOL_VERSION,
			startedAt: kernelBoot.startedAt,
			now: Date.now(),
			supervisor: origin.supervisor,
			serviceName: origin.name ?? null,
			lock: kernelBoot.lockState,
		});

	app.get("/api/health", (_req, res) => {
		res.json({
			ok: true,
			piVersion: VERSION,
			piSdkCopies: sdkCopies(),
			engine: getCurrentDefaultEngine(),
			instanceName: resolveConfigEnv("instanceName", "KEEL_INSTANCE_NAME")?.trim() || undefined,
			faviconColor: resolveConfigEnv("faviconColor", "KEEL_FAVICON_COLOR")?.trim() || undefined,
			// 内核身份（客户端据此判断"关掉桌面壳后这个内核还在不在、归谁托管"）。
			// 免鉴权端点上只给"形态"，不给 pid/路径：见 server/kernel-identity.ts 的注释。
			kernel: kernelInfo(),
			// 存储完整性：「文件存在但认不出」与「文件不存在」是两回事，但两者都不该只活在日志里。
			// 只给文件名与原因（数据目录路径不出免鉴权端点）。见 server/versioned-doc.ts。
			storage: storageIntegritySnapshot(),
			// 界面资源完整性：内核活着 ≠ 能提供界面。缺入口时页面只能给诊断页，客户端据此就地弹修复入口，
			// 而不是把一个 503 错误页当成「界面已就绪」（见 server/web-build.ts）。
			web: webBuildHealth(resolveWebBuild(webDistPath())),
			executors: getBackgroundExecutors().snapshotLive(),
			unhealthy: getBackgroundExecutors().unhealthy(),
		});
	});
}
