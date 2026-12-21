/**
 * 远程 MCP / Skill 市场拉取（从 `UniversalSession` 拆出）。
 */
import type { ServerMessage } from "../../shared/protocol.js";
import { fetchRemoteMcpMarket, fetchRemoteSkillContent, fetchRemoteSkillMarket } from "../market-service.js";

export interface MarketOpsHost {
	readonly dataDir: string;
	send(msg: ServerMessage): void;
}

export async function fetchUniversalMcpMarket(
	host: MarketOpsHost,
	source?: string,
	query?: string,
	page?: number,
	refresh?: boolean,
): Promise<void> {
	const res = await fetchRemoteMcpMarket({
		source,
		query,
		page,
		refresh,
		dataDir: host.dataDir,
	});
	host.send({
		type: "mcp_market_result",
		ok: res.ok,
		servers: res.servers,
		source: res.source,
		total: res.total,
		error: res.error,
	});
}

export async function fetchUniversalSkillMarket(host: MarketOpsHost, repo?: string, refresh?: boolean): Promise<void> {
	const res = await fetchRemoteSkillMarket({
		repo,
		refresh,
		dataDir: host.dataDir,
	});
	host.send({
		type: "skill_market_result",
		ok: res.ok,
		skills: res.skills,
		repo: res.repo,
		error: res.error,
	});
}

export async function fetchUniversalSkillContent(host: MarketOpsHost, repo: string, skillId: string): Promise<void> {
	const res = await fetchRemoteSkillContent({
		repo,
		skillId,
		dataDir: host.dataDir,
	});
	host.send({
		type: "skill_content_result",
		ok: res.ok,
		skillId: res.skillId,
		content: res.content,
		error: res.error,
	});
}
