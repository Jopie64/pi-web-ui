import { beforeEach } from "vitest";

beforeEach(() => {
	try {
		localStorage.setItem("pi-web-ui:lang", "zh");
	} catch {}
});
