// 零依赖单源常量：portal-environment 必须在 main.tsx 首行接管沙盒环境，不可引入 theme.ts 及其运行时依赖。
export const THEME_STORAGE_KEY = "pi-web-ui:theme";
