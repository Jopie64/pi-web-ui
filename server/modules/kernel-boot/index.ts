/**
 * 内核启动锁：数据目录单写者。
 *
 * 会话转录 / plugin-data / schedules / 设备身份都是单写者语义，双内核无法正确合并，
 * 所以锁被活进程占着就拒绝启动。从 server/index.ts 抽出（Phase 2 组合根收窄）。
 */
import { acquireKernelLock, formatLockDenied, releaseKernelLock } from "../../../shared/instance-lock.js";
import { sleep } from "../../async-utils.js";

/** 接力子进程等老内核腾出「数据目录锁 + 端口」的窗口（与等端口那段同一个值）。 */
const HANDOFF_WAIT_MS = 20_000;

export interface KernelBoot {
	/** 进程启动基准，`/api/health` 的 uptime 靠它。 */
	startedAt: number;
	lockState: "held" | "disabled";
	lockPath: string | null;
}

/**
 * 抢数据目录锁。
 * `KEEL_RESTART_CHILD=1` 的接力子进程是**故意**在老内核还活着时被拉起来的（外部编排先起
 * 新进程再让旧的退），所以这里要等它释放锁，而不是一开机就判死——否则 `restart-handoff-test`
 * 描的交接契约（新进程活下来、旧进程退出后接管端口）直接失效。
 */
export async function bootKernel(opts: {
	dataDir: string;
	port: number;
	cwd: string;
	version: string;
	restartChild: boolean;
}): Promise<KernelBoot> {
	const startedAt = Date.now();
	const acquire = () =>
		acquireKernelLock({
			dataDir: opts.dataDir,
			version: opts.version,
			cwd: opts.cwd,
			port: opts.port,
			now: startedAt,
		});
	let lock = acquire();
	if (lock.state === "denied" && opts.restartChild) {
		const deadline = Date.now() + HANDOFF_WAIT_MS;
		while (lock.state === "denied" && Date.now() < deadline) {
			await sleep(200);
			lock = acquire();
		}
	}
	if (lock.state === "denied") {
		console.error("");
		console.error("  [FATAL] 已有内核占用这份数据目录，已拒绝启动。");
		for (const line of formatLockDenied(lock.holder, lock.path)) console.error(line);
		console.error("");
		process.exit(1);
	}
	if (lock.state === "held") {
		// 只挂 exit：SIGINT/SIGTERM 在别处已有处理器，它们走 process.exit 时也会触发这里。
		process.once("exit", () => releaseKernelLock(opts.dataDir));
		console.log(`[kernel] data dir lock held: ${lock.path}`);
	}
	return {
		startedAt,
		lockState: lock.state === "disabled" ? "disabled" : "held",
		lockPath: lock.state === "held" ? lock.path : null,
	};
}
