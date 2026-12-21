/** 带 HTTP 状态码的宿主错误：路由层据此回包，任务派发据此区分载荷过大等失败。 */
export class HttpError extends Error {
	constructor(
		public status: number,
		message: string,
		public code?: string,
	) {
		super(message);
	}
}

export function fail(status: number, message: string, code?: string): never {
	throw new HttpError(status, message, code);
}
