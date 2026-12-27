/**
 * src/dispatch.js — 一条 MC 聊天进来以后怎么走
 *
 * 与 qqbot 的 `onGroupMessageIn` 同构，但做了 v3 的取舍：
 *
 *   命中 @BotName / @BotSubName
 *     → `resolveReply`（内部：命令前缀优先，否则 AI 兜底）
 *   否则，命中命令前缀
 *     → 只执行命令（权限不足 / 命令不存在都**静默**，不进 AI）
 *   否则
 *     → 什么都不做（普通聊天）
 *
 * 注意几处与「照抄」有关但容易抄错的细节：
 *   1. **每一条聊天都广播一次 `NeonaicMessageEvent`**（带平台实例），
 *      由 chatsync 等监听者按配置决定要不要转发。广播由本文件负责、且**只此一次**：
 *      `resolveReply` 一律传 `dispatchEvent: false`，否则内核会再发一条 `pm = null`
 *      的门控事件，同一条消息就被处理两遍。
 *   2. 命令分支**不能**用 `resolveReply({ AI: false })`：那会在没有命令时返回
 *      「静静地看着你」这类兜底文案，在 MC 公屏上就是刷屏。必须手动解析、手动执行。
 */

import { NeonaicCommandContext, neonaicCommandServer } from '#src/command/commandServer.js';
import { neonaicPermissionServer } from '#src/command/permissionServer.js';
import { neonaicEventBus } from '#src/event/neonaicEventBus.js';
import { NeonaicMessageEvent } from '#src/event/neonaicEventInterface.js';
import { getLogger } from '#src/logger/Logger.js';
import { neonaicMessageIn } from '#src/message/messageIn.js';
import { neonaicUserDirectory } from '#src/message/userDirectory.js';
import { neonaicConfManager } from '#src/system/confManager.js';
import { parseString } from '#src/utils/chore.js';
import { joyous3Convert } from './convert.js';
import { joyous3Registry } from './registry.js';

/** `when.scene/group/user` 的反选前缀（语义与 qqbot 的 aiRoute 一致） */
const NEGATE = '!';

/**
 * 本端说话者（bot）的可读名。@ 判定的候选集就是它。
 * @param {object} cfg
 * @returns {string[]}
 */
export function botNamesOf(cfg) {
  const names = [
    neonaicConfManager.getBotName(),
    cfg?.subname || neonaicConfManager.getBotSubName(),
  ];
  return [...new Set(names.map((n) => parseString(n).trim()).filter(Boolean))];
}

/**
 * 构造一条消息的执行者链。
 *
 * 形如 qqbot 的 `qUSR#…@<botId>` / `qGRP#…@<botId>`：
 * 用户在前（更近），群/频道在后；末尾隐式 `*` 由权限系统补。
 *
 * @param {string} profile
 * @param {string} uuid
 * @param {string} channel
 * @returns {string[]}
 */
export function executorOf(profile, uuid, channel) {
  return [
    `jUSR#${uuid}@${profile}`,
    `jGRP#${channel || 'global'}@${profile}`,
  ];
}

/**
 * 装配消息处理器。
 *
 * @param {object} options
 * @param {string} options.profile
 * @param {() => object} options.getConfig 取当前 profile 配置（热更新友好）
 * @param {object} [options.logger]
 * @returns {{ handleChatPublish: (payload: object) => Promise<object> }}
 */
export function createDispatcher({ profile, getConfig, logger = getLogger().platP }) {
  /**
   * 处理一条 `chat.publish`。
   * @param {object} payload
   * @returns {Promise<{ delivered: true, reply: string|null, via: 'mention'|'command'|null }>}
   */
  async function handleChatPublish(payload) {
    const cfg = getConfig();
    const chat = joyous3Convert.normalizeChatPublish(payload);
    const executor = executorOf(profile, chat.uuid, chat.channel);

    // 身份识别（不是绑定）：把 UUID + 档案名登记进名录，供 `@` 片段与 AI 展示使用。
    // 传 persist:'debounce' / overwrite:false —— 去抖落盘（优雅退出时 flush）、不盖掉人工设置的名字。
    try {
      neonaicUserDirectory.set(
        executor[0],
        { name: chat.name },
        { persist: 'debounce', overwrite: false },
      );
    } catch (e) {
      logger.debug?.(`[joyous3/${profile}] 登记玩家名失败（${executor[0]}）：${e?.message ?? e}`);
    }

    const names = botNamesOf(cfg);
    const mention = joyous3Convert.findMention(chat.text, names);
    const message = joyous3Convert.buildIncomingMessage(chat.text, mention);

    // 广播给 chatsync 这类监听者。必须带平台实例：不带 `pm` 的事件是内核的「消息门控」，
    // 监听者据此区分「外部消息」与「自己生成的回复」。
    broadcast(message, executor);

    // 正文只进 debug：MC 公屏的消息量大，info 级会把日志刷满
    logger.debug?.(
      `[joyous3/${profile}] ${chat.name}（${chat.uuid}）@${chat.channel}：${chat.text}`,
    );
    if (mention) logger.info?.(`[joyous3/${profile}] ${chat.name} 点名了本端，进入回复流程`);

    if (mention) {
      const reply = await replyByMention({ cfg, message, executor, chat });
      return { delivered: true, reply, via: 'mention' };
    }

    const reply = await replyByCommand({ message, executor, chat });
    return { delivered: true, reply, via: reply == null ? null : 'command' };
  }

  /**
   * 把一条 MC 聊天广播到内核事件总线。
   *
   * - **必须带平台实例**：`pm = null` 的事件是 `resolveReply` 的「消息门控」，
   *   监听者（chatsync）据此把它当成内部事件跳过；
   * - `cancelable: false`：普通聊天不允许被监听者吞掉，命令/AI 的解析不受影响；
   * - 这里是**唯一**的广播点：`replyByMention` 固定 `dispatchEvent: false`，
   *   否则同一条消息会出现两条事件（一条带 pm、一条不带），下游只能靠猜。
   *
   * @param {import('#src/message/messageFragment.js').NeonaicMessage} message
   * @param {string[]} executor
   * @returns {void}
   */
  function broadcast(message, executor) {
    const platform = joyous3Registry.get(profile);
    if (!platform) {
      logger.debug?.(`[joyous3/${profile}] 平台实例尚未登记，跳过消息广播`);
      return;
    }
    try {
      neonaicEventBus.dispatchEvent(new NeonaicMessageEvent(
        platform,
        executor,
        message,
        undefined,
        { cancelable: false },
      ));
    } catch (e) {
      // 广播失败不能影响命令/AI：事件监听者的异常由各自吞掉，这里只兜住构造/分发错误
      logger.warn?.(`[joyous3/${profile}] 消息广播失败：${e?.message ?? e}`);
    }
  }

  /**
   * @命中：交给内核统一解析（命令优先 → AI 兜底）。
   * @param {{ cfg: object, message: import('#src/message/messageFragment.js').NeonaicMessage, executor: string[], chat: object }} input
   * @returns {Promise<string|null>}
   */
  async function replyByMention({ cfg, message, executor, chat }) {
    const result = await neonaicMessageIn.resolveReply(message, {
      // 事件已由 broadcast() 统一广播；这里再广播会多出一条不带 pm 的门控事件
      dispatchEvent: false,
      AI: cfg.useAI,
      AIlist: pickAIList(cfg.aiRouting, cfg.allowedAI, {
        scene: 'group',
        profile,
        user: executor[0],
        group: executor[1],
        executor,
        text: chat.text,
      }),
      resolveCommandWith: {
        executor,
        privateExecutor: false,
        internalCall: false,
      },
    });

    const text = joyous3Convert.toPlainText(result?.text ?? '');
    if (!text) return null;
    // AI_DISABLED 这类「其实没说话」的兜底不往 MC 公屏送
    if (result?.status === 'AI_DISABLED') return null;
    return text;
  }

  /**
   * 非 @：只认命令前缀，静默处理失败。
   * @param {{ message: import('#src/message/messageFragment.js').NeonaicMessage, executor: string[], chat: object }} input
   * @returns {Promise<string|null>}
   */
  async function replyByCommand({ message, executor, chat }) {
    const prefixes = neonaicConfManager
      .getConfig(neonaicConfManager.CONFIG_PATHS.main)
      .getList('prefix');

    const parsed = neonaicCommandServer.resolveCommandArgs(chat.text, prefixes, true);
    if (!parsed) return null; // 不是命令

    const [cmdName, cmdArgs] = parsed;
    if (!cmdName) return null;
    const meta = neonaicCommandServer.resolveCommand(cmdName);
    if (!meta) return null; // 前缀像命令、但命令不存在 → 静默（避免 MC 公屏刷错误）

    const ctx = new NeonaicCommandContext({
      executor,
      privateExecutor: false,
      internalCall: false,
    });

    if (neonaicPermissionServer.checkPermissionFromContext(ctx, meta.permissions, meta.permissionDefault) !== true) {
      logger.debug?.(`[joyous3/${profile}] ${executor[0]} 无权执行 ${cmdName}，已静默`);
      return null;
    }

    try {
      const result = await neonaicCommandServer.executeCommandSilent(cmdName, ctx, ...cmdArgs);
      const text = joyous3Convert.toPlainText(result != null
        ? result
        : neonaicMessageIn.REPLY_FALLBACK.VOID_CMD(cmdName));
      return text || null;
    } catch (e) {
      logger.warn?.(`[joyous3/${profile}] 执行命令 ${cmdName} 失败：${e?.message ?? e}`);
      return joyous3Convert.toPlainText(neonaicMessageIn.REPLY_FALLBACK.CMD_FAILED(e, cmdName));
    }
  }

  return { handleChatPublish };
}

/**
 * 按 profile 的 `aiRouting` 选出本轮可用的 AI Profile 列表。
 *
 * 语义与 qqbot 的 `pickAIList` 一致：规则自上而下、首条命中即用；
 * `use: "*"` 表示「沿用平台白名单」，因此路由永远无法越过 `allowedAI`；
 * `when.scene/group/user` 的 `!x` 为反选（详见 qqbot 的 aiRoute.js）。
 *
 * @param {object[]} routing
 * @param {string[]} fallback
 * @param {object} ctx
 * @returns {string[]}
 */
export function pickAIList(routing, fallback, ctx) {
  const base = normalizeList(fallback);
  const rules = Array.isArray(routing) ? routing : [];

  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') continue;
    if (!matchesRule(rule.when, ctx)) continue;
    const list = expandUse(rule.use, base);
    return list.length ? list : base;
  }
  return base;
}

/**
 * @param {object|undefined} when
 * @param {object} ctx
 * @returns {boolean}
 */
function matchesRule(when, ctx) {
  if (!when || typeof when !== 'object') return true;

  if (!inList(when.scene, ctx.scene, 'scene')) return false;
  if (!inList(when.group, ctx.group, 'group')) return false;
  if (!inList(when.user, ctx.user, 'user')) return false;

  if (when.permission !== undefined && when.permission !== null) {
    for (const perm of normalizeList(when.permission)) {
      if (!neonaicPermissionServer.checkPermission(ctx.executor, perm)) return false;
    }
  }

  if (when.match !== undefined && when.match !== null) {
    let pattern;
    try {
      pattern = new RegExp(parseString(when.match), when.flags ? parseString(when.flags) : 'i');
    } catch {
      return false; // 正则写错只让该条规则失效
    }
    if (!pattern.test(ctx.text ?? '')) return false;
  }

  return true;
}

/**
 * @param {string|string[]|undefined} use
 * @param {string[]} base
 * @returns {string[]}
 */
function expandUse(use, base) {
  if (use === '*') return [...base];
  const names = normalizeList(use);
  if (!names.length) return [...base];

  const out = [];
  for (const name of names) {
    if (name === '*') {
      for (const b of base) if (!out.includes(b)) out.push(b);
      continue;
    }
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * 字段内匹配：正项任一命中即匹配；`!` 前缀是反选，命中任一反选项即不匹配。
 * 与 qqbot 的 aiRoute.js 保持同一语义（含「只写反选项合法」）。
 * @param {*} value
 * @param {string} target
 * @param {string} field 字段名，仅用于告警文本
 * @returns {boolean}
 */
function inList(value, target, field) {
  if (value === undefined || value === null) return true;
  const items = normalizeList(value);
  if (!items.length) return true;

  let hasPositive = false;
  let matched = false;
  for (const item of items) {
    const negated = item.startsWith(NEGATE);
    const name = negated ? item.slice(1) : item;
    if (!name) {
      getLogger().platP.warn(`[joyous3] AI 路由规则 when.${field} 含空反选项 "!"，已忽略该项`);
      continue;
    }
    if (negated) {
      if (target === name) return false;
    } else {
      hasPositive = true;
      if (target === name) matched = true;
    }
  }
  return hasPositive ? matched : true;
}

/**
 * @param {*} value
 * @returns {string[]}
 */
function normalizeList(value) {
  const arr = Array.isArray(value) ? value : (value === undefined || value === null ? [] : [value]);
  return arr.map((v) => parseString(v).trim()).filter(Boolean);
}

export const joyous3Dispatch = Object.freeze({
  botNamesOf,
  executorOf,
  createDispatcher,
  pickAIList,
});
