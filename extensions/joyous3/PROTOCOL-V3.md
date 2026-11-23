# Joyous ↔ Neonaic 桥接协议 · 第三版（V3）

> 本文件是 V3 的**唯一约定来源**。V1/V2 文档仅作历史参考（`PROTOCOL.md`、`PROTOCOL-V2.md`），
> 不再适用于本版本。

## 0. 为什么是 V3

V2 把 Joyous 当成「桥接业务层」：命令解析、AI 触发判定、身份绑定、跨群路由都堆在桥接里，
于是同一套「什么时候该回话」的逻辑在 Java 与 Node 两侧各写了一遍。

V3 换了个定位：**Minecraft 聊天就是一个聊天平台**，和 QQ 群没有本质区别。
平台只负责「把消息交上去、把回复显示出来」，其余（命令、AI、权限、事件）全部交回 Neonaic 内核。

因此 V3 删除了 V2 的以下方法，**不再提供**：

| V2 方法 | V3 的替代 |
|---|---|
| `command.execute` | 聊天里的命令前缀由内核 `messageIn` 解析 |
| `ai.request` | 同上：命名的消息交给 `resolveReply`，AI 兜底 |
| `identity.bind` / `resolve` / `claim` / `unbind` | 本期不做跨身份绑定；身份只做「识别」 |

V3 只保留三个方法，见 §4。

## 1. 传输

- **只支持 UDS**（POSIX 套接字文件 / Windows 命名管道）。不再提供 HTTP 通道：
  HTTP 要占端口，而端口是进程级单例，与「一个进程连多个 MC 服务器」直接冲突。
- 一帧 = **一行 JSON + 一个 LF**（`\n`）。CRLF 与行首尾空白被容忍。
- 单帧上限 1 MiB；超限即视为协议错误并断开。
- 连接方向：**Joyous 监听，Neonaic 主动 connect**。
  Neonaic 是重连方（指数退避），Joyous 只需保持 accept 循环常驻。

## 2. 握手

Joyous 在 `accept` 之后**先发 `hello`**；Neonaic 以 `responder` 姿态回 `welcome`。

```json
{
  "v": 3,
  "protocol": "neonai-joyous-bridge",
  "type": "hello",
  "id": null,
  "ts": 1730000000000,
  "role": "joyous",
  "name": "JoyousPlugin",
  "subname": "主服务器",
  "version": "3.0.0",
  "capabilities": ["chat.publish"],
  "session": "j-abc123"
}
```

### 2.1 校验规则（Neonaic 侧）

必须**全部满足**，否则回错误帧并关闭这一条连接（监听循环不受影响）：

1. `protocol === "neonai-joyous-bridge"`；
2. `v >= profile.uds.protoMin`（默认且最低为 **3**）——V3 起允许更高主版本；
3. `role === "joyous"`；
4. `capabilities` 至少包含 `"chat.publish"`。

> 版本号只是下限，真正的语义约束靠能力声明：对端可以自称 v9，但没申报 `chat.publish`
> 一样会被拒绝。

### 2.2 `welcome`（Neonaic 发出）

字段与 `hello` 对称，`role` 为 `"neonai"`，`capabilities` 申报本端能处理的：
`["chat.publish", "status.query"]`。Joyous 可用它决定是否启用状态查询。

## 3. 帧类型

| type | 语义 |
|---|---|
| `hello` / `welcome` | 握手 |
| `request` | 请求，必须带 `id`；应答的 `id` 必须一致 |
| `response` | 应答，`ok: true` + `payload`，或 `ok: false` + `error` |
| `event` | 单向通知，不应答（本期无业务事件，保留扩展位） |
| `ping` / `pong` | 心跳；`pong` 必须回同一个 `id` |

## 4. 方法总表

| 方法 | 方向 | 用途 |
|---|---|---|
| `chat.publish` | Joyous → Neonaic | 把一条 MC 聊天交给内核 |
| `chat.toMc` | Neonaic → Joyous | 把一条统一消息渲染进 MC |
| `status.query` | Neonaic → Joyous | 可选的服务器状态查询 |

## 5. `chat.publish`（Joyous → Neonaic）

### 5.1 请求

```json
{
  "sender": { "uuid": "069a79f4-44e9-4726-a5be-fca90e38aaf5", "name": "Steve" },
  "message": "@澪奈 在吗",
  "channel": "global",
  "ts": 1730000000000
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `sender.uuid` | ✔ | 玩家 UUID，身份的**唯一**依据 |
| `sender.name` | ✔ | 玩家档案名（当前 MC 名），仅作展示与名录登记 |
| `message` | ✔ | **原始聊天文本**，已剥离颜色码；不要预解析命令、不要预判 AI |
| `channel` | | 频道标识，缺省 `global`；用于权限与路由的群级维度 |
| `ts` | | 消息时刻（毫秒） |

**Java 侧的三条硬约定：**

1. **不要解析命令前缀**。`/help` 原样发过来，由内核判断它是不是 Neonaic 命令。
2. **不要判断是否该回话**。@ 命中、命令命中都是 Neonaic 的事。
3. **只发「聊天」**。MC 自己的命令（`/give`、`/tp` 等）应已被服务端消费，
   不应进入本方法——否则会被误判成 Neonaic 命令。

### 5.2 应答

```json
{ "delivered": true, "reply": "你好，我在。", "via": "mention" }
```

| 字段 | 说明 |
|---|---|
| `delivered` | 已受理（不代表一定回了话） |
| `reply` | 要显示在 MC 聊天里的文本；`null` 表示**不要显示任何东西** |
| `via` | `"mention"` / `"command"` / `null`，仅用于排查 |

Java 侧**只负责把 `reply` 渲染出来**（公屏，或按 `visibility` 决定是否私聊），
不要对它再做二次解析。

### 5.3 失败

`invalid_argument`（缺 `sender` / `message` 为空或超长）、`internal_error`。

> 建议 Java 侧把本方法的请求超时设为 **≥ 60s**：AI 生成可能很慢，
> 而 Neonaic 不会因为等待而提前放弃。超时断开只会丢掉这条回复。

## 6. `chat.toMc`（Neonaic → Joyous）

平台主动发起的消息（命令结果、跨平台同步、管理员 `platform send`）。

### 6.1 请求

```json
{
  "profile": "mc-survival",
  "target": { "kind": "user", "id": "069a79f4-44e9-4726-a5be-fca90e38aaf5" },
  "channel": "direct",
  "message": "来自 QQ 群的消息",
  "visibility": "private",
  "ts": 1730000000000
}
```

| 字段 | 说明 |
|---|---|
| `profile` | 来源 profile（回显，便于日志） |
| `target.kind` | `"user"`（私聊该玩家）或 `"channel"`（发到频道） |
| `target.id` | 玩家 UUID 或频道标识 |
| `channel` | 频道标识；私聊时为 `"direct"` |
| `message` | **纯文本单行**（Neonaic 已把 Markdown 降级为纯文本） |
| `visibility` | `"public"` / `"private"` |

### 6.2 应答

```json
{ "rendered": true, "visibility": "private" }
```

`rendered: false` 表示对端收到了但没能渲染（例如玩家离线）——不是协议错误。

## 7. `status.query`（Neonaic → Joyous，可选）

请求 `{ "address": "" }`，应答 `{ "ok": true, "data": { ...StatusAPI 对象 } }`
或 `{ "ok": false, "reason": "..." }`。

不实现该方法时，Neonaic 的 `/joyous3:mc` 会返回「通道未就绪 / 未实现」，不影响聊天主链路。

## 8. 命令与 AI 的判定规则（Neonaic 侧，仅供参考）

```
收到 chat.publish
  ├─ 命中 @BotName / @BotSubName ?
  │    └─ 是 → 内核 resolveReply：命令前缀优先，否则 AI 兜底
  ├─ 否则，文本以命令前缀（/ ~ ／ ～）开头 ?
  │    └─ 是 → 只执行命令；命令不存在或权限不足都**静默**
  └─ 否则 → 什么都不做
```

- `@` 匹配**最长优先**，拉丁名后有词边界检查（`@Neonai` 不会命中 `@NeonaiXyz`）；
  副名为空时自动跳过，不会退化成「@ 任意内容」。
- 命令分支**不进 AI**：避免普通聊天被误当命令时刷出兜底文案。

## 9. 多服务器部署

一个 MC 服务器 = `secret.json.platforms[]` 里一个 `type: "joyous"` 的 profile：

```json5
{
  name: 'mc-survival',
  enabled: true,
  type: 'joyous',
  useAI: true,
  allowedAI: ['*'],
  serverName: '生存服',
  subname: 'Neonai',
  uds: {
    path: '/tmp/neonai-joyous-survival.sock',
    pipe: 'neonai-joyous-survival',
    handshake: 'responder',
    protoMin: 3,
    requestTimeoutMs: 60000,
    heartbeatMs: 30000,
    reconnect: { enabled: true, initialDelayMs: 1000, maxDelayMs: 30000, factor: 2, jitterRatio: 0.2 },
  },
  status: { enabled: true, maxPlayerListed: 3, timeoutMs: 5000 },
}
```

- 每个 profile 的 `uds.path` / `pipe` **必须不同**，否则第二个实例会连到第一个的套接字。
- `name` 必须唯一，且不建议取名为 `joyous`（与平台类型同名会让内核注册表的键判断产生歧义）。
- 执行者标识：`jUSR#<uuid>@<profile>` / `jGRP#<channel>@<profile>`，
  `@<profile>` 用于把消息路由回正确的实例。

## 10. 错误码

| code | 含义 |
|---|---|
| `bad_frame` | 帧不是合法 JSON 对象 |
| `frame_too_large` | 单帧超过 1 MiB |
| `unsupported_version` | 协议名 / 版本 / 角色 / 能力不满足 §2.1 |
| `handshake_timeout` | 握手超时 |
| `not_handshaken` | 未握手就发业务帧 |
| `unknown_method` | 方法未实现 |
| `invalid_argument` | 参数不合法 |
| `timeout` | 对端未在超时内应答 |
| `internal_error` | 本端内部错误 |

## 11. Java 侧迁移清单（V2 → V3）

1. 握手帧 `v` 改为 `3`，`capabilities` 至少含 `"chat.publish"`。
2. 删除 `/neonaic bind`、`identity.*` 相关调用与本地绑定表。
3. 删除 `ai.request` 调用：原本「随机插话 / @ 触发」的判定整段移除。
4. 改为：**每条玩家聊天**（不含 MC 命令）都发一次 `chat.publish`，
   带上 `sender.uuid` + `sender.name` + 原始文本。
5. 收到应答后，`reply` 非空才显示；`null` 就什么都不做。
6. `chat.broadcast` 改名为 `chat.toMc`，载荷结构见 §6。
7. 保留心跳（`ping`/`pong`）与 accept 循环；断线由 Neonaic 重拨。
