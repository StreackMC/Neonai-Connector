# Neonai-Connector

> 澪奈 (Neonai) 的后端连接器 —— 与澪奈沟通的桥梁

基于 Node.js 的服务端项目，负责平台适配、消息中转与 AI 调用。

## 快速开始

```bash
npm install
npm start                 # 正常启动（CLI REPL）
node debug.cjs            # 调试模式（$(cmd) 交互，原生 console）
```

启动后进入 CLI REPL（`>` 提示符），输入 `help` 查看可用命令。

## AI 上下文与记忆

相关配置都在 `config/main.json` 的 `ai` 段（模板见 `config_template/main.json`）：

- **身份投递** `ai.speakerDelivery`：`prompt`（默认，拼进本轮 user 开头）/ `tool`（旧行为：临时工具 `neonaic:speaker`）/ `off`。
  用户在 `config/saves/identities.json`（`ai whois` 命令）里的 `name` / `callName` / `pronoun` 会被渲染进背景句；
  平台自动登记的名字（如 QQ 群名、玩家名）会去抖落盘。
- **会话上下文** `ai.history`：仅在 AI 回复分支成对记录用户正文与回复；私聊按用户、群聊按群共享。
  窗口配置 `dm` / `group` 的 `maxEntries` / `ttlMinutes` / `maxChars`（超出批量裁剪）。
  仅内存保留，优雅退出时同步写入 `config/saves/conversations/<hash>.json`，启动时加载；
  `enabled: false` 可整体关闭，`snapshotIntervalMs > 0` 可开启周期性节流快照。
- **用户长期记忆** `ai.memory`：仅作用于私聊。
  - `enabled` 总开关；`maxEntries` 每用户配额；`maxPerPrompt` / `maxPromptTokens` 控制每轮注入量。
  - system 末尾会追加恒定的「记忆准则」（`guideline` 可覆写，留空用内置文案）。
  - 私聊时强制注入 `neonaic:remember` 工具（不受 `oai[].tools` 白名单限制），群聊不注入也不可写。
  - 用户可用 `memory list | show <id> | add <text> | edit <id> <text> | del <id> | clear | compact`
    查看/管理自己的记忆（需私聊；管理员用 `--as <code>` 操作他人需超级管理员权限）。
  - `autoExtract`（默认关闭）：每 N 轮私聊用 `profile`（留空沿用 `ai.model2Optimize`）扫描会话窗口，
    自动补充候选记忆（`source: "auto"`）。
  - `compress`（默认开启）：**仅在条数达到 `maxEntries` 上限时**新增记忆前，用 LLM 把已有记忆合并/去重/压缩
    成 `targetEntries`（默认配额一半）条，校验确实变少后原子替换（旧条目归档到 `config/saves/memories.archive.json`，每用户保留最近 5 份）。
    未开启或整理失败时保留原记忆并返回可读的配额提示；也可手动执行 `memory compact` 立即整理。
- **观测**：每次模型调用会在日志里记录 token 用量与 `cacheRead` / `cacheWrite`（provider 返回时）。

## 开发
### 命名约定

* 所有方法集、接口集等都以 neonaic 开头
* 所有继承了 NeonaicNewable 的 class 都以 Neonaic 开头
  * 以下类没有继承但也如此命名：事件相关、错误相关。
* 所有 @typedef 都以 NeonaicT 开头

## License

本项目使用 [AGPL 3.0](./LICENSE) 进行开源，同时叠加以下附加条款：

- 不得以任何形式继续使用本项目中、由开发者持有著作权的美术资源；
- 不得以任何形式将 "Neonai""澪奈" 等名称用作自己的项目、产品、品牌或宣传名称（项目名 "Neonai-Connector" 除外）。
  - 因此，您应当在使用本项目前修改 [`/config/main.json`](/config/main.json) 的内容。

上述限制仅约束"将名称作为自身作品名称 / 品牌使用"的行为；在署名、致谢、参考链接等正当引用场景下提及，不属于被禁止的使用。
