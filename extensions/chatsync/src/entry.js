/**
 * chatsync/entry.js — ChatSync 拓展入口
 *
 * 职责只有三件事：
 *   1. 启停时加载 / 丢弃 `config/chatsync.json`（规则）与用户开关状态；
 *   2. 订阅 / 退订 `neonaic:message`；
 *   3. 把「当前配置」放进 runtime，供 listener 与命令读取。
 *
 * 实际的匹配与发送在 `router.js` / `listener.js`，命令在 `commands.js`。
 *
 * @author Neonai
 */

import { neonaicEventBus } from '#src/event/neonaicEventBus.js';
import { NeonaicMessageEvent } from '#src/event/neonaicEventInterface.js';
import { getLogger } from '#src/logger/Logger.js';

import { chatsyncConfig } from './config.js';
import { chatsyncGuard } from './guard.js';
import { ChatSyncListener } from './listener.js';
import { chatsyncRuntime } from './runtime.js';
import { chatsyncState } from './state.js';
// 命令靠 import 副作用自注册（与项目其余拓展一致）；删掉这行会让 `chatsync` 命令静默消失
import './commands.js';

/**
 * 取当前生效的配置。
 *
 * 保留这个访问器是为了兼容早期写法（`ChaySyncConf` 那个拼写已在本次实现里统一为
 * `chatsyncConf`）。拓展未启用时返回 `null`。
 *
 * @returns {import('./config.js').ChatsyncTConfig|null}
 */
export function chatsyncConf() {
  return chatsyncRuntime.get();
}

/**
 * 拓展启用钩子。
 *
 * @this {import('#src/extension/extLoader.js').NeonaicExtItem}
 * @param {{ manifest: Object, pwd: String, ext_item_id: String, ext_item_timestamp: Number }} _extCtx
 * @returns {Promise<void>}
 */
export async function onEnable(_extCtx) {
  const logger = getLogger().ext;
  const cfg = chatsyncConfig.loadConfig();
  chatsyncRuntime.set(cfg);
  // 用户可能在拓展停用期间手工改过状态文件
  chatsyncState.reload();
  chatsyncGuard.reset();

  neonaicEventBus.addEventListener(NeonaicMessageEvent.EVENT_TYPE, ChatSyncListener);

  logger.info(
    `[chatsync] 已启用：${cfg.routes.length} 条规则、${cfg.flags.length} 个规则组`
    + `（${cfg.flags.length ? cfg.flags.join('、') : '无'}）`,
  );
}

/**
 * 拓展卸载钩子。
 *
 * @this {import('#src/extension/extLoader.js').NeonaicExtItem}
 * @returns {Promise<void>}
 */
export async function onDisable() {
  neonaicEventBus.removeEventListener(NeonaicMessageEvent.EVENT_TYPE, ChatSyncListener);
  chatsyncState.save();
  chatsyncGuard.reset();
  chatsyncRuntime.clear();
  getLogger().ext.info('[chatsync] 已停用');
}
