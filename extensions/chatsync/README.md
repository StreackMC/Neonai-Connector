# ChatSync

把一条聊天消息按规则转发到另一个平台/群/频道。与 `joyous` 里那套写死的内播不同，
本拓展的每条规则、目的地、格式都在 `config/chatsync.json` 里，**两边成对配置即可双向同步**。

## 工作方式

```
平台收到消息
  └─ 广播 neonaic:message（带平台实例）
       └─ chatsync 监听
            ├─ 过滤：自己发的 / 命令 / 回环副本
            ├─ 匹配：from.platform + from.scene + from.who（字段间 AND，字段内 OR）
            ├─ 授权：chatsync.flag.<flag>（默认放行） + with.permission（默认拒绝）
            ├─ 开关：用户用 `chatsync on/off` 覆盖 with.default
            └─ 渲染 format → 逐目的地 sendMsg()
```

**只有带平台实例的事件才会被处理。** `resolveReply` 在广播自己的「消息门控」事件时
`pm` 为 `null`，同一条消息因此会出现两次；只认带 `pm` 的那条，正好完成去重。
平台侧需要负责广播（qqbot 群消息、joyous3 全部 MC 聊天已经接好）。

## 配置

```json5
{
  "options": {
    "ignoreCommands": true,   // 以命令前缀开头的消息不转发
    "echoWindowMs": 30000,    // 回环守卫窗口
    "maxLength": 4000,        // 单条转发文本上限（字符）
  },
  "route": [
    {
      "from": {
        "platform": ["qqbot-main"],          // Profile 名或平台类型，支持 * ? !
        "scene": ["qGRP#123@10000"],         // 群/频道 code；私聊写 "private"
        "who": ["*", "!qUSR#10001@10000"],   // 发送者（执行者链第一项）
      },
      "to": [
        { "platform": ["joyous3"], "where": ["jGRP#main@joyous3"] },
      ],
      "format": ["Neonaic-ChatSync", "%msg%", "—— %username%"],
      "with": {
        "flag": "qq2mc",
        "permission": [],
        "allow_changed_by_user": true,
        "default": true,
      },
    },
  ],
}
```

### 匹配语义

- 字段内的数组是 **OR**：任一项命中即可；`!` 前缀表示反选，且**反选优先**。
- `*` 匹配任意长度、`?` 匹配单个字符。规则为空时按 `*` 处理（即不过滤）。
- `from` 的三项之间是 AND；**所有命中的规则都会生效**，不做「首条命中即停」——
  一条消息同时发到多个群是正常需求。
- `to` 可以是单个对象，也可以是数组（多目的地）；`where` 也可以是数组。

### 目的地必须唯一落到一个平台

`where` 里的 code（`qGRP#…` / `jGRP#…@…`）只对特定平台有意义。因此
`to.platform` 若匹配到 **0 个**或 **多个**平台实例，该目标会被跳过并告警一次，
而不是靠猜发出去。`platform: ["*"]` 在多平台部署下因此几乎总会是「有歧义」——
请写明确的 Profile 名或平台类型。

### 占位符

| 占位符 | 含义 |
|---|---|
| `%msg%` | 消息正文（`@` 被去掉；base64 媒体换成 `[图片]` 等） |
| `%username%` | 发送者可读名（名录查不到时退化为 id） |
| `%usernick%` | 偏好称呼（`pronoun` → `name` → id） |
| `%userid%` | 发送者原始 code |
| `%scene%` | 场景 code（私聊为空） |
| `%platform%` | 来源 Profile 名 |
| `%flag%` | 规则组名 |
| `%time%` / `%time_<格式>%` | 时间，默认 `YYYY-MM-DD HH:mm:ss` |
| `%%` | 字面量 `%` |

未知占位符**原样保留**，方便一眼看出写错。

## 命令

| 命令 | 说明 |
|---|---|
| `chatsync status` | 我与各规则组的状态 |
| `chatsync on [flag]` | 开启（不带 flag = 全部） |
| `chatsync off [flag]` | 关闭 |
| `chatsync list` | 列出全部规则（管理员，需私聊） |
| `chatsync reload` | 重新加载配置（管理员，需私聊） |

别名 `cs`。若 `chatsync` 这个裸名先被别的拓展（例如 `joyous` 的子命令）占据，
用 `cs` 或 `chatsync:chatsync` 访问。

## 权限

| 权限 | 未设置时 | 作用 |
|---|---|---|
| `chatsync.flag.<flag>` | **允许** | 显式设为 `false` 可精确封禁某人使用该规则组 |
| `chatsync.admin` / `superadmin` | 拒绝 | `list` / `reload` |

`with.permission` 是额外要求（外层 AND、内层 OR），叶子权限未设置视为**不具备**，
必须显式授予。

## 状态文件

用户开关存 `config/saves/chatsync-state.json`（gitignore）：

```json5
{ "flag": { "qUSR#1@123": { "enabled": false, "at": 1730000000000 } } }
```

`config/chatsync.json` 只读不写，命令不会重写它、也不会丢注释。

## 从 v2 joyous 的 `bridge.broadcast` 迁移

v2 `joyous` 自带一条写死的内播（`bridge.broadcast`）。若同时启用它与本拓展的
MC→外部规则，**同一条 MC 消息会被转发两次**——迁移时二者只留一个。
本拓展本身不依赖 v2 的任何代码。

## 已知边界

- **回环守卫是内容指纹 + 时间窗**：双向规则成对存在时，自己刚发出的副本会被丢弃。
  代价是「30 秒内两个人发出完全相同的文本」也会被误判——比刷屏便宜。
- **媒体只保留可公开的 URL**：base64 一律换成 `[图片]` / `[视频]` / `[语音]`，
  对端下载不到源端平台的内联数据，转发整段 base64 也只会撑爆消息长度。
- **私聊目的地的回显检测不可靠**：私聊没有场景 code，指纹里的「场景」与 `where`
  对不上。QQ 私聊目前也不会广播入站事件，因此暂不受影响。
- 一条消息的多次发送是**串行**的；规则很多时会拉长单条消息的处理时间，
  但不会阻塞事件总线的其它监听者（工作都在微任务里）。
