import { withToken } from "../../auth-token";
import { appWsUrl } from "../../base-url";
import { normalizeSessionPathKey } from "../../path-key";

export { normalizeSessionPathKey };

export function wsUrl(): string {
	return withToken(appWsUrl());
}
