/**
 * chatsync/format.js — 转发文本的占位符渲染
 *
 * `format` 是一组「行」，最终用 `\n` 拼起来。支持的占位符：
 *
 * | 占位符 | 含义 |
 * |---|---|
 * | `%msg%` | 消息正文 |
 * | `%username%` | 发送者可读名（名录里查不到时退化为 id） |
 * | `%usernick%` | 发送者偏好称呼（`pronoun` → `name` → id） |
 * | `%userid%` | 发送者 code（`qUSR#…@…` 这种原始标识，调试用） |
 * | `%scene%` | 场景 code（群/频道；私聊为空） |
 * | `%platform%` | 来源 Profile 名 |
 * | `%flag%` | 规则组名 |
 * | `%time%` / `%time_<格式>%` | 消息时间，默认 `YYYY-MM-DD HH:mm:ss` |
 * | `%%` | 一个字面量 `%` |
 *
 * 未知的 `%xxx%` **原样保留**：宁可让人一眼看出写错了，也不要悄悄吞掉。
 *
 * @author Neonai
 */

import { neonaicUserDirectory } from '#src/message/userDirectory.js';
import { parseString } from '#src/utils/chore.js';

/** 时间格式里可用的记号；**长的写在前面**，否则 `YYYY` 会被 `YY` 先吃掉 */
const TIME_TOKEN_RE = /YYYY|SSS|YY|MM|DD|HH|mm|ss|M|D|H|m|s/g;

/** 默认时间格式 */
const DEFAULT_TIME_FORMAT = 'YYYY-MM-DD HH:mm:ss';

/** 两段替换之间的字面量 `%` 暂存符（U+0000 不会出现在正常文本里） */
const PERCENT_SENTINEL = '\u0000';

/**
 * 按格式串输出时间。
 *
 * 只实现 `YYYY YY MM M DD D HH H mm m ss s SSS` 这些记号；
 * 其余字符（分隔符、文字）原样保留，不做本地化。
 *
 * @param {Date} date
 * @param {string} [pattern]
 * @returns {string}
 */
function formatTime(date, pattern = DEFAULT_TIME_FORMAT) {
  const d = (date instanceof Date) ? date : new Date(date ?? Date.now());
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const table = {
    YYYY: String(d.getFullYear()),
    YY: pad(d.getFullYear() % 100),
    MM: pad(d.getMonth() + 1),
    M: String(d.getMonth() + 1),
    DD: pad(d.getDate()),
    D: String(d.getDate()),
    HH: pad(d.getHours()),
    H: String(d.getHours()),
    mm: pad(d.getMinutes()),
    m: String(d.getMinutes()),
    ss: pad(d.getSeconds()),
    s: String(d.getSeconds()),
    SSS: pad(d.getMilliseconds(), 3),
  };
  return parseString(pattern).replace(TIME_TOKEN_RE, (token) => table[token] ?? token);
}

/**
 * 从用户 code 里取「最后一段 id」，作为名录缺失时的可读退化值。
 *
 * `qUSR#123@456` → `123`；`jUSR#uuid@profile` → `uuid`；没有 `#` 时原样返回。
 *
 * @param {string} code
 * @returns {string}
 */
function fallbackName(code) {
  const raw = parseString(code).trim();
  if (!raw) return '';
  const hash = raw.indexOf('#');
  if (hash < 0) return raw;
  const at = raw.lastIndexOf('@');
  const body = (at > hash) ? raw.slice(hash + 1, at) : raw.slice(hash + 1);
  return body || raw;
}

/**
 * 取发送者的展示名与偏好称呼。
 * @param {string} code
 * @returns {{ name: string, nick: string }}
 */
function identityOf(code) {
  const raw = parseString(code).trim();
  let entry = null;
  try {
    entry = neonaicUserDirectory.get(raw);
  } catch {
    // 名录读取失败不应影响转发：退化为 id
    entry = null;
  }
  const fallback = fallbackName(raw);
  return {
    name: entry?.name || fallback,
    nick: entry?.pronoun || entry?.name || fallback,
  };
}

/**
 * 渲染模板。
 *
 * @param {string[]|string} format 模板行（字符串视为单行）
 * @param {object} vars
 * @param {string} vars.msg 消息正文
 * @param {string} vars.username 发送者可读名
 * @param {string} vars.usernick 发送者偏好称呼
 * @param {string} vars.userid 发送者 code
 * @param {string} vars.scene 场景 code
 * @param {string} vars.platform 来源 Profile 名
 * @param {string} vars.flag 规则组名
 * @param {Date} [vars.time] 消息时间
 * @returns {string}
 */
function render(format, vars) {
  const lines = Array.isArray(format) ? format : [format];
  const template = lines.map((l) => parseString(l)).join('\n')
    .split('%%').join(PERCENT_SENTINEL);

  const out = template
    // 时间必须先把整段吃掉，否则 `%time_YYYY-MM-DD%` 里的 `%` 会被下一步当作未知占位符
    .replace(/%time(?:_([^%]*))?%/g, (_m, pattern) => formatTime(vars.time, pattern || DEFAULT_TIME_FORMAT))
    .replace(/%(msg|username|usernick|userid|scene|platform|flag)%/g, (_m, key) => {
      const value = vars[key];
      return value === null || value === undefined ? '' : parseString(value);
    })
    .split(PERCENT_SENTINEL).join('%');

  return out.trim();
}

/**
 * 把消息渲染成「可以转发」的文本。
 *
 * - `@` 片段**整段丢弃**：目标端不认识源端的身份码，留着只是 `@qUSR#…` 这种噪音；
 * - 音视频/图片的 base64 换成 `[图片]` 之类：一条图片能顶掉整个转发窗口，
 *   而远端也下载不到源端平台的内联数据；带 http(s) 地址的则保留成链接；
 * - 其余片段沿用各自的 markdown（表格、代码块、列表都会被 `toMarkdown` 正确补空行）。
 *
 * @param {import('#src/message/messageFragment.js').NeonaicMessage} message
 * @returns {string}
 */
function messageText(message) {
  const media = (label) => (frag) => {
    const src = parseString(frag?.src ?? '');
    return src && !src.startsWith('data:') ? `[${label}](${src})` : `[${label}]`;
  };
  // `at` 被整段删掉后会留下连续空格（`@澪奈 你好` → ` 你好`），顺手折叠掉；
  // 只折叠行内空格，不碰换行——换行是有意义的段落结构
  return message.toMarkdown({
    at: () => '',
    image: media('图片'),
    video: media('视频'),
    audio: media('语音'),
  }).replace(/[ \t]{2,}/g, ' ').trim();
}

export const chatsyncFormat = {
  DEFAULT_TIME_FORMAT,
  formatTime,
  fallbackName,
  identityOf,
  render,
  messageText,
};
