<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/hero-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/readme/hero.svg" />
    <img src="./assets/readme/hero.svg" alt="keel — 為好工作留出空間" width="1200" />
  </picture>
</p>

<h1 align="center">把 AI 編碼工作放在一起。</h1>

<p align="center">在瀏覽器或桌面裡，串起對話、工具與協作。</p>

[English](./README.md) · [简体中文](./README.zh-CN.md) · **繁體中文** · [官網](https://xing-shuyin.github.io/pi-web-ui-site/) · [使用文件](https://xing-shuyin.github.io/pi-web-ui-site/docs.html) · [下載](https://github.com/xing-shuyin/keel/releases)

![keel 工作區實錄](./assets/readme/workspace.gif)

[觀看演示 · MP4](./assets/readme/showcase.mp4)

## 專案所需，就在手邊

| 保持工作連貫                                                                                           | 給更多可能留空間                                                                                                           |
| ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| **有條理的對話。** 依專案樹、代理與群組組織並行對話，支援安靜模式、統一計畫面板與隨手問。              | **選擇適合的引擎。** 支援 pi、Claude Code、Codex、Antigravity、OpenCode、DSH 與 Pi Durable，支援零重啟熱切換與多引擎聚合。 |
| **對話旁的工具。** 多分頁群組瀏覽與編輯檔案、預覽改動、檢視 Git 狀態與差異，終端抽屜支援底/左/右停靠。 | **看得見的協作。** 在畫布上串聯工作，透過 Bot 群組協調任務，連接遠端裝置。                                                 |
| **順手的工作區。** 可選主題與語言，適配桌面與行動版面。                                                | **按需擴充。** 用 Skills、MCP、外掛與 UI 擴充補齊自己的工作流。                                                            |

## 兩條命令開始

需要 **Node.js 22.19.0 或更高版本**。在你的專案目錄中執行：

```bash
npm install -g keel-agent@latest
keel .
```

主命令是 `keel`；`pwu`、`piwebui`、`pi-web-ui` 是相容別名，所有子命令與選項通用。用 `keel [目錄]` 或 `keel start [目錄]` 即可在指定專案目錄啟動。

```bash
keel status                 # 查看已安裝服務與執行狀態
keel stop                   # 停止已安裝的服務
keel restart                # 重啟已安裝的服務
keel upgrade                # 升級全域安裝
keel upgrade --dry-run      # 查看解析出的版本與下載源
keel upgrade --version 0.129.0
```

現有腳本使用的 `keel server start|stop|restart|status` 繼續保留，舊 `update` 命令作為 `upgrade` 的別名。版本始終以官方 npm registry 為準，下載依已配置 registry 與受支援鏡像依序回退。請在含 `package.json` 的目錄中執行 `upgrade`。

預設開啟瀏覽器，網址為 `http://127.0.0.1:8787`。
首次使用，在設定中配置模型供應商、憑證與模型，即可開始對話。

偏好安裝包？可以選擇 [Electron 桌面版或 Windows 可攜包](https://github.com/xing-shuyin/keel/releases)。

[安裝指南](https://xing-shuyin.github.io/pi-web-ui-site/docs.html#installation) · [工作台文件](https://xing-shuyin.github.io/pi-web-ui-site/docs.html)

## 不止一種工作方式

用單個對話處理眼前任務，用並行對話展開不同線索，用子代理委派工作。
計畫模式、目標模式與審查委派，為不同規模的任務提供組織方式。
工具審批讓你在執行過程中檢查工具操作。

工作區透過各自的整合支援 **pi、Claude Code、Codex、Antigravity（`agy`）、OpenCode、DSH 與 Pi Durable（`durable`）**，並在同一側欄聚合各引擎的執行中對話與歷史會話，支援零重啟熱切換。
不同引擎的會話格式、配置、工具與可用控制項有所區別。

在 pi 宿主工作區中，也可以建立原生 CLI 對話，執行本機 `pi`、`claude`、`codex`、`agy`、`opencode` 或已配置的 `dsh` 終端 profile。
這類對話是互動式終端會話，使用 CLI 自身的安裝、登入與權限配置；並非所有聊天功能都適用。

[執行模式](https://xing-shuyin.github.io/pi-web-ui-site/docs.html#modes-guide) · [原生 CLI 說明](./docs/archive/architecture-terminal.md#原生-cli-工作台)

## 在同一個工作區切換多個引擎

無需重啟服務，即可在 **Pi、Claude Code、Codex、Antigravity（`agy`）、OpenCode、DSH 與 Pi Durable** 之間熱切換，並在同一側欄聚合各引擎的執行中對話與歷史會話。

![keel 多引擎對話與配置實錄](./assets/readme/engines.gif)

各引擎保留自身的會話格式、模型配置與原生能力，同時共用工作區的檔案預覽、Git 差異檢視、統一計畫面板與可停靠終端。

## 連接人、代理與裝置

透過裝置中心連接其他機器，使用其支援的遠端桌面與檔案能力。
Bot 群組把裝置上的代理帶入共享對話，用於協調與任務派發。

透過 **Skills、MCP 與外掛**擴充工作區：增加工具、複用指令，或加入自己的介面能力。
可以瀏覽[社群外掛目錄](https://github.com/xing-shuyin/pi-web-ui-plugins)，也可以從 [外掛 SDK](./plugin-sdk/README.md) 開始。

[裝置中心](./docs/archive/device-center.md) · [Bot 群組與協作](./docs/archive/device-collaboration.md) · [MCP 與瀏覽器工具](https://xing-shuyin.github.io/pi-web-ui-site/docs.html#mcp-and-browser)

## 在合適的地方打開

| 入口                  | 適合的場景                                          |
| --------------------- | --------------------------------------------------- |
| **Web**               | 在瀏覽器中打開本機工作區，或存取已配置的服務。      |
| **Electron 桌面版**   | 使用帶內建瀏覽器與本機工作流整合的桌面應用。        |
| **Windows 可攜版**    | 使用打包好的 Windows 入口；隨包組件以發布說明為準。 |
| **背景服務 / Docker** | 在自己的機器或伺服器上持續提供工作區。              |

安裝應用後，仍需單獨配置模型憑證。
遠端存取的鑑權與網路入口設定，請依部署文件完成。

[背景服務](https://xing-shuyin.github.io/pi-web-ui-site/docs.html#daemon-service) · [Docker 安裝](https://xing-shuyin.github.io/pi-web-ui-site/docs.html#docker-source-install) · [部署指南](./docs/archive/deployment.md) · [CLI 與環境變數](https://xing-shuyin.github.io/pi-web-ui-site/docs.html#cli-and-env)

## 一起開發

從原始碼執行：

```bash
git clone https://github.com/xing-shuyin/keel.git
cd keel
npm ci
npm run dev
```

預設開發前端位址是 `http://localhost:5173`。
檢查、建置與貢獻約定見[開發指南](./docs/archive/development.md)，其他主題見[文件索引](./docs/README.md)。

## 交流與回饋

- **QQ 交流群：**1126050727
- **Bug 與功能建議：**[GitHub Issues](https://github.com/xing-shuyin/keel/issues)
- **問題與想法：**[GitHub Discussions](https://github.com/xing-shuyin/keel/discussions)
- **版本更新：**[下載與發布說明](https://github.com/xing-shuyin/keel/releases)

感謝上游 [pi](https://github.com/badlogic/pi-mono) 及其貢獻者提供編碼智能體基礎。

採用 [MIT 授權條款](./LICENSE)。
