/**
 * 远程 SSH 探测 / 目录 / 配置档的跨端协议类型。
 * 从 protocol.ts 按域拆出；protocol.ts 继续作为统一出口。
 */

export type RemoteSshAuth =
	| { type: "password"; password?: string }
	| { type: "key"; privateKeyPath?: string; privateKey?: string; passphrase?: string }
	| { type: "agent" };

export interface RemoteSshProbeParams {
	host: string;
	port?: number;
	username: string;
	auth: RemoteSshAuth;
	profileName?: string;
	saveProfile?: boolean;
}

export interface RemoteSshHostTrustOffer {
	host: string;
	port: number;
	algorithm: string;
	fingerprint: string;
	knownHostsFile: string;
	status: "unknown" | "changed" | "revoked";
}

export interface RemoteSshSystemInfo {
	os: string;
	arch: string;
	hostname: string;
	homeDir: string;
	user: string;
	cores?: number;
	totalMemMb?: number;
}

export interface RemoteSshToolsInfo {
	git: { installed: boolean; version?: string };
	node: { installed: boolean; version?: string };
	bash: { installed: boolean; path?: string };
	python?: { installed: boolean; version?: string };
}

export interface RemoteSshDirItem {
	name: string;
	path: string;
	type: "dir" | "file";
	size?: number;
	mtime?: number;
}

export interface RemoteSshProfileSummary {
	name: string;
	host: string;
	port: number;
	username: string;
	authType: "password" | "key" | "agent";
	privateKeyPath?: string;
	lastConnected?: number;
	remotePath?: string;
	description?: string;
}
