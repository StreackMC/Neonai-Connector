# Extensions for Neonaic
本文件夹用于存放 Neonaic 的拓展。拓展可以为 Neonaic 带来更多的功能，但也请注意恶意拓展！！

加载的拓展拥有访问大部分资源的权限，包括你的 apikey 等敏感数据，请谨慎加载。

## 官方插件
秉承着「解耦合」的概念，我们将边缘功能做成官方插件，默认启用。你可以按需禁用而不造成影响。

参见：[Github 上的此文件](https://github.com/StreackMC/Neonai-Connector/blob/main/extensions/README.md)

### 名录

> 以下链接只有在 [Github](https://github.com/StreackMC/Neonai-Connector/blob/main/extensions/README.md) 上点击才能生效

* [joyous3](./joyous3) 把一台 Minecraft 服务器（Joyous Plugin **v3+**）注册为**规范聊天平台**
  * 平台类只做传输与消息翻译，命令 / AI / 权限 / 事件全部交给内核；协议见 [joyous3/PROTOCOL-V3.md](./joyous3/PROTOCOL-V3.md)
  * **一个 profile = 一台服务器**：在 `secret.json.platforms[]` 里复制 `type: "joyous"` 的项并改 `uds.path` 即可连多台
  * 只走 UDS（不占端口）；`/joyous3:bridge [profile]` 看通道状态，`/joyous3:mc [profile]` 查在线状态
  * 与旧版并存时用 `joyous3` 命名空间，避免命令 / AI 工具冲突
* [joyous](./joyous) **旧版（v2）**：自管 HTTP/UDS 双通道与桥接业务，保留用于灰度迁移
  * 协议见 [joyous/PROTOCOL-V2.md](./joyous/PROTOCOL-V2.md)；与 v3 同时启用会收到双份消息，切换时请禁用其一
* [aicode](./aicode) 让 AI 在隔离沙箱中执行 JavaScript（进程池 + QuickJS，每任务重建；默认需 `aicode.execute` 权限）
* [qqbot](./qqbot) 提供与 [QQ 官方机器人](https://q.qq.com/qqbot/#/home)协作的能力
* [wordle](./wordle) 为用户提供 Wordle 小游戏
* [twenty-four-points](./twenty-four-points) 为用户提供 24 点小游戏，可用 `/24 solve 1 2 3 4` 求出全部解法
* [hacker-console](./hacker-console) **仅用于安全测试**：本地起一个网页控制台，把编辑器里的代码直接送进 aicode 沙箱并回显 stdout / stderr（默认 `http://127.0.0.1:4780/`，用完请卸载）

## 开发相关

### manifest.json

```json
{
  "meta": { "version": [1, "0.1.0"], "id": "yourExtension" },
  "particulars": {
    "name": "拓展显示名",
    "author": ["you"],
    "description": "一句话说明",
    "url": "https://example.com",
    "license": "AGPL-3.0 modified"
  },
  "entry": "./src/entry.js",
  "depends": {},
  "softdepends": {}
}
```

- `meta.id` 必须匹配 `^[a-zA-Z0-9]+(\.[a-zA-Z0-9]+)*$`——**不能带连字符**，否则整个拓展会静默不加载（目录名可以带）。
- `meta.version` 是 `[主版本, 版本字符串]`；握手自述取第二项。
- `entry` 指向的模块必须同时导出 `onEnable` 与 `onDisable` 函数。

### Entry

a js in `/extensions/xxx/src/xxx.js` should have these to make it able to be loaded.

```js
/**
 * 拓展启用钩子
 * @this {import('#/extension/extLoader.js').NeonaicExtItem}
 * @param {{ manifest: Object, pwd: String, ext_item_id: String, ext_item_timestamp: Number }} [ctx] 拓展上下文
 */
export function onEnable(ctx) {
}

/**
 * 拓展卸载钩子
 * @this {import('#/extension/extLoader.js').NeonaicExtItem}
 */
export function onDisable() {
}
```