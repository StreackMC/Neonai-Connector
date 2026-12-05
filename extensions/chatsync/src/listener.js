/**
 * chatsync/listener.js — 收到消息后按规则转发
 *
 * 只处理**带平台实例**的 `neonaic:message` 事件。原因：
 *   - `messageIn.resolveReply` 在广播自己的「消息门控」事件时 `pm` 为 null，
 *     同一条消息因此会进来两次；只认 `pm` 非空的那条，正好去重；
 *   - 没有平台实例就无法调用 `sendMsg()` 转发，处理它也没有意义。
 *
 * 事件回调必须**同步返回**：`dispatchEvent` 的调用方（平台）不等待我们的转发，
 * 长时间阻塞会拖慢命令/AI 的解析。因此真正的工作丢进微任务，异常自己吞掉并记日志。
 *
 * @author Neonai
 */

import { neonaicCommandServer } from '#src/command/commandServer.js';
import { getLogger } from '#src/logger/Logger.js';
import { NeonaicMessage } from '#src/message/messageFragment.js';
import { neonaicPlatformManager } from '#src/platform/platformManager.js';
import { neonaicConfManager } from '#src/system/confManager.js';
import { parseString } from '#src/utils/chore.js';

import { chatsyncFormat } from './format.js';
import { chatsyncGuard } from './guard.js';
import { chatsyncRouter } from './router.js';
import { chatsyncRuntime } from './runtime.js';
import { chatsyncState } from './state.js';

/** 截断后缀；为了让接收方知道内容不完整 */
const TRUNCATED_SUFFIX = '…（内容过长，已截断）';

/**
 * 这条消息是不是本端机器人自己发的。
 *
 * 各平台都把「自己的 id」放在 `selfInfo.id` 上，执行者链形如 `qUSR#<id>@<botId>` /
 * `jUSR#<uuid>@<profile>`；取 `#` 与 `@` 之间的那一段比对。没有 `selfInfo` 的平台直接放行。
 *
 * @param {import('#src/platform/platformInterface.js').NeonaiPlatform} pm
 * @param {string} code
 * @returns {boolean}
 */
function isSelfMessage(pm, code) {
  const selfId = parseString(pm?.selfInfo?.id ?? '').trim();
  if (!selfId) return false;
  const m = /^[^#]*#([^@]+)@/.exec(parseString(code));
  return !!m && m[1] === selfId;
}

/**
 * 这条消息看起来像不像一条命令（只看首行）。
 *
 * 命令不是「聊天」，转发出去只会让对端看到一串别人看不懂的指令；
 * 是否启用由 `options.ignoreCommands` 控制（默认开）。
 *
 * @param {string} text
 * @returns {boolean}
 */
function looksLikeCommand(text) {
  const first = parseString(text).split('\n')[0].trim();
  if (!first) return false;
  const prefixes = neonaicConfManager
    .getConfig(neonaicConfManager.CONFIG_PATHS.main)
    .getList('prefix');
  return neonaicCommandServer.resolveCommandArgs(first, prefixes, true) !== null;
}

/**
 * 超长文本截断，避免超过目标平台的单条上限（QQ Markdown 约 4000 字符）。
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
function truncate(text, max) {
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - TRUNCATED_SUFFIX.length)) + TRUNCATED_SUFFIX;
}

/**
 * 真正执行转发。
 *
 * @param {import('./config.js').ChatsyncTConfig} cfg
 * @param {object} ctx {@link chatsyncRouter.buildContext} 的产物
 * @param {object[]} routes 已通过权限与开关判定的规则
 * @returns {Promise<void>}
 */
async function dispatch(cfg, ctx, routes) {
  const logger = getLogger().ext;
  const table = chatsyncRouter.listPlatformProfiles();
  const who = chatsyncFormat.identityOf(ctx.sender);
  const time = new Date();
  const manager = neonaicPlatformManager.getPlatformManager();

  /** 同一条消息对同一目标只发一次（多条规则可能指向同一处） */
  const sent = new Set();

  for (const route of routes) {
    for (const [i, dest] of route.to.entries()) {
      const resolved = chatsyncRouter.resolveDestinations(dest, table);
      if (!resolved.ok) {
        chatsyncRouter.warnOnce(
          route, i,
          resolved.reason === 'empty' ? '缺少 where'
            : resolved.reason === 'none' ? `没有匹配的平台（${resolved.detail}）`
              : `匹配到多个平台（${resolved.detail}），无法确定发往哪一个`,
        );
        continue;
      }

      const rendered = truncate(chatsyncFormat.render(route.format, {
        msg: ctx.text,
        username: who.name,
        usernick: who.nick,
        userid: ctx.sender,
        scene: ctx.scenes.join('>'),
        platform: ctx.profile,
        flag: route.flag,
        time,
      }), cfg.options.maxLength);
      if (!rendered) continue;

      for (const profile of resolved.profiles) {
        for (const where of resolved.wheres) {
          const dedupeKey = `${profile}\u0001${where}\u0001${rendered}`;
          if (sent.has(dedupeKey)) continue;
          sent.add(dedupeKey);

          const target = manager?.getPlatform(profile);
          if (!target) {
            chatsyncRouter.warnOnce(route, i, `平台“${profile}”没有实例（未实现或未注册）`);
            continue;
          }

          try {
            const result = await target.sendMsg(where, new NeonaicMessage(rendered));
            chatsyncGuard.remember(profile, where, rendered, cfg.options.echoWindowMs);
            getLogger().chatOut.info(
              `<chatSync/${profile}>`,
              `to=${where} | from=${ctx.profile}/${ctx.sender} | msg=`,
              rendered.replace(/\n/g, '\\n'),
            );
            if (typeof result === 'string' && result) logger.debug(`[chatsync] ${result}`);
          } catch (err) {
            logger.warn(
              `[chatsync] 向 ${profile}/${where} 转发失败（route[${route.index}] flag=${route.flag}）：`
              + `${err?.message ?? err}`,
            );
          }
        }
      }
    }
  }
}

/**
 * 事件回调。
 * @param {import('#src/event/neonaicEventInterface.js').NeonaicMessageEvent} event
 * @returns {void}
 */
export function ChatSyncListener(event) {
  const logger = getLogger().ext;
  try {
    const cfg = chatsyncRuntime.get();
    if (!cfg || !cfg.routes.length) return;

    const detail = event?.detail;
    const pm = detail?.pm;
    if (!pm || !detail?.message) return;

    const text = chatsyncFormat.messageText(detail.message);
    if (!text) return;
    if (cfg.options.ignoreCommands && looksLikeCommand(text)) return;

    const ctx = chatsyncRouter.buildContext(event, text);
    if (!ctx || !ctx.profile) return;
    if (isSelfMessage(pm, ctx.sender)) return;

    // 回环守卫：这条是不是我们刚刚转发出去的副本
    if (chatsyncGuard.isEcho(ctx.profile, ctx.scenesForMatch, ctx.text, cfg.options.echoWindowMs)) {
      logger.debug(`[chatsync] 跳过疑似回环消息（${ctx.profile}/${ctx.scenesForMatch.join('>')}）`);
      return;
    }

    const routes = chatsyncRouter.matchRoutes(cfg.routes, ctx)
      .filter((route) => chatsyncRouter.isPermitted(route, ctx.chain))
      .filter((route) => chatsyncState.isEnabled(route.flag, ctx.sender, route.with.defaultEnabled));
    if (!routes.length) return;

    void dispatch(cfg, ctx, routes).catch((err) => {
      logger.warn(`[chatsync] 转发流程异常：${err?.message ?? err}`);
    });
  } catch (err) {
    // 事件总线里的异常会中断同一条消息的其它监听者（例如 joyous 的内播），必须就地吞掉
    logger.error(`[chatsync] 消息处理异常：${err?.stack ?? err}`);
  }
}
