import { useEffect, useId, useRef, useState } from "react";
import { FiTerminal } from "react-icons/fi";
import type { NativeCliConfig, NativeCliDiscoveryResult } from "../types";
import { readApiFailure } from "../api-client";
import { appUrl } from "../base-url";
import { parseRemoteWorkspaceUri } from "../remote-ssh-client";
import { useT } from "../i18n";
import { isNativeCliRemoteCwd, nativeCliArgumentLines } from "../native-cli";
import { saveCustomCli } from "../custom-clis";
import { shortenPath } from "../tool-args";
import { Modal } from "./Modal";
import "./NativeCliCreateModal.css";

export interface NativeCliCreateModalProps {
	cwd?: string;
	onClose: () => void;
	onCreate: (config: NativeCliConfig) => void;
	disabled?: boolean;
}

// 单行能容下的路径字符数（560px 弹窗里文字宽约 500px ≈ 56 个 ASCII 字符）：
// 超出走尾部优先的中段省略，完整路径始终留在 title 里，CSS ellipsis 只做兜底。
const CWD_PATH_BUDGET = 56;

export function NativeCliCreateModal(props: NativeCliCreateModalProps) {
	return <NativeCliCreateForm key={props.cwd ?? ""} {...props} />;
}

/**
 * 新建 CLI 对话 = 新建自定义 CLI：预设引擎一律从「新建对话」下拉里的 CLI 药丸直接开，
 * 这里只收「可执行文件 + 参数」，不再列引擎清单，避免同一个入口给出两套开法。
 */
function NativeCliCreateForm({ cwd, onClose, onCreate, disabled = false }: NativeCliCreateModalProps) {
	const t = useT();
	const formId = useId();
	const remote = isNativeCliRemoteCwd(cwd ?? "");
	const remoteLocation = remote ? parseRemoteWorkspaceUri(cwd ?? "") : null;
	const [executable, setExecutable] = useState("");
	const [cliName, setCliName] = useState("");
	const [argumentText, setArgumentText] = useState("");
	// 自定义 CLI 默认记入「我的 CLI」：下次直接从新建对话下拉启动，不用再填一遍命令。
	const [rememberCli, setRememberCli] = useState(true);
	const [keepAlive, setKeepAlive] = useState(false);
	// 本机创建不需要任何探测：命令由用户自己填。只有远端要问一次 tmux 能力，
	// 否则「保活」勾选只能空口承诺一份拿不到的会话。
	const [persistence, setPersistence] = useState<NativeCliDiscoveryResult["persistence"]>(undefined);
	const [probed, setProbed] = useState(!remote);
	const [discoveryError, setDiscoveryError] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	const persistenceAvailable = persistence?.available === true;
	const detecting = remote && Boolean(cwd) && !probed && discoveryError === null;
	const discoveryController = useRef<AbortController | null>(null);
	useEffect(() => {
		if (!remote || !cwd) return;
		const controller = new AbortController();
		discoveryController.current = controller;
		void (async () => {
			try {
				const response = await fetch(appUrl(`/api/native-cli/discovery?cwd=${encodeURIComponent(cwd)}`), {
					signal: controller.signal,
				});
				if (controller.signal.aborted) return;
				if (!response.ok) throw new Error((await readApiFailure(response)).error);
				const result = await response.json();
				if (result.cwd !== cwd || result.target !== "ssh") throw new Error();
				setPersistence(result.persistence);
				setProbed(true);
			} catch (error) {
				if (controller.signal.aborted) return;
				setDiscoveryError(error instanceof Error ? error.message : "");
				setProbed(true);
			}
		})();
		return () => controller.abort();
	}, [cwd, remote, attempt]);
	const close = () => {
		discoveryController.current?.abort();
		onClose();
	};
	const args = nativeCliArgumentLines(argumentText);
	const canCreate = !disabled && Boolean(executable.trim());
	const select = () => {
		if (!canCreate) return;
		const command = executable.trim();
		// 保存失败不阻塞启动：下拉里没有就下回再存，CLI 本身先开起来。
		if (rememberCli) {
			void saveCustomCli({ name: cliName.trim() || undefined, executable: command, args }).catch(() => {});
		}
		const config: NativeCliConfig = { preset: "custom", executable: command, args };
		onCreate(keepAlive && persistenceAvailable ? { ...config, keepAlive: true } : config);
	};
	return (
		<Modal
			title={t("nativeCliCreateCustom")}
			icon={<FiTerminal size={18} />}
			onClose={close}
			className="native-cli-create-modal"
			closeOnBackdropClick={!disabled}
			closeOnEscape={!disabled}
			showCloseButton={!disabled}
		>
			<form
				className="native-cli-create-body"
				aria-busy={disabled}
				onSubmit={(event) => {
					event.preventDefault();
					select();
				}}
			>
				{cwd && (
					<div className="native-cli-create-cwd" title={cwd}>
						{remoteLocation ? (
							<>
								<div>
									{t("nativeCliRemoteLocation", {
										host: `${remoteLocation.username}@${remoteLocation.host}:${remoteLocation.port}`,
									})}
								</div>
								<div>{t("nativeCliRemotePath", { path: shortenPath(remoteLocation.remotePath, CWD_PATH_BUDGET) })}</div>
							</>
						) : (
							shortenPath(cwd, CWD_PATH_BUDGET)
						)}
					</div>
				)}
				<label htmlFor={`${formId}-executable`}>
					{remote ? t("nativeCliRemoteExecutable") : t("nativeCliExecutable")}
					<input
						id={`${formId}-executable`}
						name="executable"
						value={executable}
						onChange={(event) => setExecutable(event.target.value)}
						disabled={disabled}
						required
						autoFocus
						autoComplete="off"
					/>
				</label>
				{remote && <p className="native-cli-create-hint">{t("nativeCliRemoteExecutableHint")}</p>}
				<label htmlFor={`${formId}-cli-name`}>
					{t("customCliName")}
					<input
						id={`${formId}-cli-name`}
						name="cliName"
						value={cliName}
						onChange={(event) => setCliName(event.target.value)}
						disabled={disabled}
						placeholder={t("customCliNamePlaceholder")}
						autoComplete="off"
					/>
				</label>
				<div className="native-cli-create-remember">
					<label>
						<input
							type="checkbox"
							checked={rememberCli}
							onChange={(event) => setRememberCli(event.target.checked)}
							disabled={disabled}
						/>
						{t("customCliRemember")}
					</label>
				</div>
				<label htmlFor={`${formId}-args`}>
					{t("nativeCliArgs")}
					<textarea
						id={`${formId}-args`}
						name="args"
						value={argumentText}
						onChange={(event) => setArgumentText(event.target.value)}
						disabled={disabled}
						rows={4}
					/>
				</label>
				<p id={`${formId}-args-hint`} className="native-cli-create-hint">
					{t("nativeCliArgsHint")}
				</p>
				{remote && (
					<div className="native-cli-persistence">
						<label>
							<input
								type="checkbox"
								checked={keepAlive && persistenceAvailable}
								disabled={disabled || !persistenceAvailable}
								onChange={(event) => setKeepAlive(event.target.checked)}
								aria-describedby={`${formId}-persistence-hint`}
							/>
							{t("nativeCliSession.keepAlive")}
						</label>
						<p id={`${formId}-persistence-hint`} className="native-cli-create-hint">
							{persistenceAvailable
								? t("nativeCliSession.keepAliveHint")
								: persistence?.error || t("nativeCliSession.persistenceUnavailable")}
						</p>
					</div>
				)}
				{remote && detecting && (
					<p className="native-cli-create-hint" role="status">
						{t("nativeCliRemoteDetecting")}
					</p>
				)}
				{remote && discoveryError !== null && (
					<div role="alert" className="native-cli-create-hint">
						<p>{discoveryError || t("nativeCliRemoteDiscoveryFailed")}</p>
						<p>{t("nativeCliRemoteConnectHint")}</p>
						<div>
							<button
								type="button"
								className="btn"
								disabled={disabled}
								onClick={() => {
									discoveryController.current?.abort();
									setPersistence(undefined);
									setProbed(false);
									setDiscoveryError(null);
									setAttempt((current) => current + 1);
								}}
							>
								{t("nativeCliRemoteRetry")}
							</button>
						</div>
					</div>
				)}
				<div className="native-cli-create-actions">
					<button type="submit" className="btn primary" disabled={!canCreate}>
						{t("nativeCliStart")}
					</button>
				</div>
			</form>
		</Modal>
	);
}
