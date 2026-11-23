/**
 * src/convert.js — 协议载荷 ↔ 内核消息
 *
 * 这一层只做「翻译」：不判断 @、不执行命令、不认识权限。
 * 它让平台类与内核消息模型解耦：协议字段改了只动这里，消息片段改了也只动这里。
 */

import {
  NeonaicAtMsgFrag,
  NeonaicMessage,
  NeonaicTextMsgFrag,
} from '#src/message/messageFragment.js';
import { parseString } from '#src/utils/chore.js';
import { NeonaicIllegalArgumentError } from '#src/utils/NeonaicNewableError.js';
import { joyous3Constants as C } from './protocol/constants.js';

/**
 * 在文本里找第一个「提到某个名字」的位置。
 *
 * 规则：
 * - 必须带 `@` 前缀；
 * - 同一位置**最长优先**（`@BotName` 不会被 `@Bot` 抢先命中）；
 * - 拉丁名字后面不能紧跟字母/数字/下划线（避免 `@NeonaiX` 命中 `@Neonai`）；
 *   中文没有词边界，不做该限制。
 *
 * @param {string} text
 * @param {string[]} names 候选名（空串会被忽略）
 * @returns {{ name: string, index: number, length: number }|null}
 */
export function findMention(text, names) {
  const source = parseString(text);
  const candidates = names
    .map((n) => parseString(n).trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length); // 长名优先，保证「最长匹配」

  if (!candidates.length) return null;

  for (let i = 0; i < source.length; i++) {
    if (source[i] !== '@') continue;
    for (const name of candidates) {
      const token = `@${name}`;
      if (!source.startsWith(token, i)) continue;

      const next = source[i + token.length] ?? '';
      // 拉丁词边界：@Neonai 不应命中 @NeonaiXyz
      if (/[A-Za-z0-9_]/.test(name.slice(-1)) && /[A-Za-z0-9_]/.test(next)) continue;

      return { name, index: i, length: token.length };
    }
  }

  return null;
}

/**
 * 把一条 MC 聊天构造成内核消息；命中 @ 时插入结构化的 `at` 片段。
 *
 * 这样 `resolveReply` 内部的「命令文本」计算（`markdown({ at: () => '' })`）
 * 会自动把 @ 去掉，于是 `@澪奈 /help` 仍能被正确解析成 `/help`。
 *
 * @param {string} text
 * @param {{ name: string, index: number, length: number }|null} mention
 * @returns {NeonaicMessage}
 */
export function buildIncomingMessage(text, mention) {
  const source = parseString(text);
  const message = new NeonaicMessage();

  if (!mention) {
    const trimmed = source.trim();
    if (trimmed) message.appendFragment(new NeonaicTextMsgFrag(trimmed));
    return message;
  }

  const before = source.slice(0, mention.index);
  const after = source.slice(mention.index + mention.length);

  if (before.trim()) message.appendFragment(new NeonaicTextMsgFrag(before));
  message.appendFragment(new NeonaicAtMsgFrag(mention.name));
  if (after.trim()) message.appendFragment(new NeonaicTextMsgFrag(after));

  return message;
}

/**
 * 把统一消息压成 MC 可显示的单行纯文本。
 *
 * MC 聊天不渲染 Markdown，直接把 `toMarkdown()` 发过去会让玩家看到 `**`、`` ` `` 之类的符号，
 * 所以这里做一次「够用就好」的降级：保留文字，丢掉标记。
 *
 * @param {import('#src/message/messageFragment.js').NeonaicTValidMessage} message
 * @returns {string}
 */
export function toPlainText(message) {
  let text;
  try {
    const msg = (message instanceof NeonaicMessage) ? message : new NeonaicMessage(message);
    text = msg.toMarkdown();
  } catch {
    text = parseString(message);
  }

  return text
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, '$1') // 代码块
    .replace(/`([^`]*)`/g, '$1')                  // 行内代码
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')     // 图片 → alt
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')      // 链接 → label
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')           // 标题
    .replace(/^\s{0,3}>\s?/gm, '')                // 引用
    .replace(/^\s{0,3}(?:[-*+]|\d+\.)\s+/gm, '')  // 列表
    .replace(/(\*\*|__)(.*?)\1/g, '$2')           // 粗体
    .replace(/(\*|_)(.*?)\1/g, '$2')              // 斜体
    .replace(/\s*\n+\s*/g, ' ')                   // MC 聊天是单行
    .trim();
}

/**
 * 校验并归一化 `chat.publish` 的入站载荷。
 *
 * @param {object} payload
 * @returns {{ uuid: string, name: string, text: string, channel: string, ts: number }}
 * @throws {NeonaicIllegalArgumentError}
 */
export function normalizeChatPublish(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new NeonaicIllegalArgumentError('chat.publish 的载荷必须是对象');
  }

  const sender = (payload.sender && typeof payload.sender === 'object') ? payload.sender : {};
  const uuid = parseString(sender.uuid ?? '').trim();
  const name = parseString(sender.name ?? '').trim();
  const text = parseString(payload.message ?? '').trim();

  if (!uuid) throw new NeonaicIllegalArgumentError('chat.publish 缺少 sender.uuid');
  if (!name) throw new NeonaicIllegalArgumentError('chat.publish 缺少 sender.name');
  if (!text) throw new NeonaicIllegalArgumentError('chat.publish 的 message 为空白');
  if (text.length > C.MAX_CHAT_LENGTH) {
    throw new NeonaicIllegalArgumentError(`chat.publish 的 message 过长（${text.length} > ${C.MAX_CHAT_LENGTH}）`);
  }

  return {
    uuid,
    name,
    text,
    channel: parseString(payload.channel ?? '').trim() || 'global',
    ts: Number.isFinite(Number(payload.ts)) ? Number(payload.ts) : Date.now(),
  };
}

export const joyous3Convert = Object.freeze({
  findMention,
  buildIncomingMessage,
  toPlainText,
  normalizeChatPublish,
});
