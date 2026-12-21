import { useCallback, useEffect, useState } from "react";
import { deleteCustomCli, fetchCustomClis } from "../../../custom-clis";
import type { SavedCustomCli } from "../../../types";

/** 管理侧栏「我的 CLI」清单的拉取与删除，使视图组件不直接耦合 API 请求生命周期。 */
export function useCustomClis(open: boolean) {
	const [customClis, setCustomClis] = useState<SavedCustomCli[]>([]);

	useEffect(() => {
		if (!open) return;
		const controller = new AbortController();
		void fetchCustomClis(controller.signal)
			.then((list) => {
				if (!controller.signal.aborted) setCustomClis(list);
			})
			.catch(() => {
				// 清单读失败不该拖掉整个下拉：当作还没有自定义 CLI。
			});
		return () => controller.abort();
	}, [open]);

	const removeCustomCli = useCallback((id: string) => {
		void deleteCustomCli(id)
			.then((list) => setCustomClis(list))
			.catch(() => {});
	}, []);

	return { customClis, removeCustomCli };
}
