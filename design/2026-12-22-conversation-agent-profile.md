# 会话级智能体配置（ConversationAgentProfile）

## 一、背景与问题

提示词、工具、技能目前只来自全局设置；`Bot` 私聊另有一条按 `botId` 持久化的特殊分支。插件发起的对话（如 QQ）直接走普通对话，因此只能使用全局提示词与全局工具/技能，无法按渠道定制。用户希望「创建/使用对话时动态传入」提示词、工具白名单、技能白名单，并能从已有提示词模板中选择或自定义。

## 二、方案

给对话加一个可选的、可序列化的会话级档案 `ConversationAgentProfile`：

- `promptPreset?: string`：引用设置里保存的提示词模板（按名称读取其提示词字段；找不到退回全局）。
- `systemPrompt?: string` + `promptMode?: "append" | "replace"`：自定义提示词；`append` 追加到最终系统提示词末尾（不受模板停用 `append` 段影响），`replace` 用「自定义提示词 + 工具/技能/工作目录环境段」替掉全局人格模板。两者可同时给：预设做底、自定义追加/替换。
- `tools?: string[]`：工具白名单（`undefined` = 跟随全局；`[]` = 全部关闭）。存在时在常规门控之后按「实际注册且在白名单内」重设活动工具集，与 Bot 白名单同为最终口径。
- `skills?: string[]`：技能白名单（`undefined` = 跟随全局；`[]` = 全部隐藏）。同时作用于提示词技能目录与 `skill` 工具目录。

核心链路：

1. `ConversationInit` / `ConversationMeta` 增加 `agentProfile`；`PluginChatRequest.agentProfile` 由 `activation-host` 透传，`chatFromPlugin` 在开会话/续开之后应用到对话（`null` 表示清空），并通过 `keel/agent-profile` 自定义条目落进转录（last-wins），历史重开时由 `restoreAgentProfile` 装回。
2. 提示词：`PromptRenderBinding/Input` 增加 `agentProfile`，`core-settings-adapter` 的 `computePromptSnapshot` 解析预设与自定义提示词，并把技能白名单传给技能目录过滤。`promptRender` 扩展在 profile 存在时也启用（原先只有按需加载 / Bot / 远程才启用）。
3. 工具：`replayToolGate` 支持 `allowedTools`，`tool-gating` 从对话 profile 取白名单并参与按需加载的目录/加载限制；profile 变化后重放门控。
4. 插件目录：宿主通过 `host.services` 提供 `agentOptions` 服务（可用提示词模板名、内置工具目录、当前工作区技能目录）；QQ 工作台用它渲染「跟随全局 / 模板 / 自定义提示词」与工具/技能勾选。

## 三、成本与取舍

不新增第二套 Bot 注册表：Bot 继续服务设备中心，本档案只解决「任意对话可带一份执行偏好」。不把提示词模板整包复制进对话：只存名称，运行时按当前设置解析，模板改动自动跟随；自定义提示词则随请求/转录保存。

## 四、不变量与守卫

- 未传 `agentProfile` 时所有行为与现在逐字节一致（提示词渲染仍 `undefined`）。
- `null` 清空与 `undefined` 未传语义分开；profile 仅在变化时追加标记。
- 工具白名单是最终口径，不影响 Bot 私聊/子代理的既有门禁。
- 守卫：`server/core/runtime/agent-profile.test.ts`（归一化 / 空数组 / 标记恢复 / 清空）、`server/core/runtime/app/plugin-engine-hooks.test.ts`（透传与持久化）、`core-settings-adapter` 与 `replayToolGate` 现有/新增单测。

## 五、实施步骤

1. 契约与归一化/转录标记 + 状态存储。
2. 提示词渲染、技能目录、工具门控接入。
3. 宿主 `agentOptions` 服务与插件目录提供者。
4. QQ 设置面板与 `chat` 传参。
5. 类型检查与相关单测。
