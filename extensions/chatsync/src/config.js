/**
 * chatsync/config.js — 配置加载与归一化
 *
 * `config/chatsync.json` 是**手写**配置（JSON5），本模块只读不写：
 * 用户的开关就是 `chatsync.flag.<flag>` 权限，由 PermissionServer 落盘到
 * `config/saves/permissions.json`，本拓展不另存运行时状态，
 * 因此配置文件里的注释、排布永远不会被命令改动冲掉。
 *
 * 归一化的目的只有一个：让 listener 拿到的规则**已经填好默认值、已经剔掉垃圾项**，
 * 它只负责「匹配 → 发送」，不再做任何 `??` 兜底。
 *
 * @author Neonai
 */

import { resolve } from 'node:path';

import { getLogger } from '#src/logger/Logger.js';
import { neonaicLifeCycleManager } from '#src/system/lifeCycleManager.js';
import { NeonaicConfig } from '#src/utils/NeonaicConfig.js';
import { parseString } from '#src/utils/chore.js';

/** 默认转发格式：`format` 缺省时使用 */
const DEFAULT_FORMAT = Object.freeze(['Neonaic-ChatSync', '%msg%', '—— %username%']);

/** `options.maxLength` 的上下限；超出范围按边界值处理 */
const MAX_LENGTH_LIMIT = Object.freeze({ min: 64, max: 20000, def: 4000 });
/** `options.echoWindowMs` 的上下限；900000 = 15 分钟 */
const ECHO_WINDOW_LIMIT = Object.freeze({ min: 1000, max: 900000, def: 30000 });

/** 配置文件绝对路径 */
function configPath() {
  return resolve(neonaicLifeCycleManager.ROOT_PATH, 'config', 'chatsync.json');
}

/**
 * 把任意值归一化为「非空字符串数组」。
 *
 * 单个字符串等价于只有一项的数组；数字/布尔等走 `parseString`；
 * 空字符串、null、对象项一律丢弃（不报错——配置文件是手写的，
 * 一处写错不应该让整个拓展起不来）。
 *
 * @param {*} value
 * @returns {string[]}
 */
function toStringList(value) {
  const arr = Array.isArray(value) ? value : (value === null || value === undefined ? [] : [value]);
  return arr
    .map((v) => (typeof v === 'string' ? v : parseString(v)).trim())
    .filter(Boolean);
}

/**
 * 归一化 `to` 的单个目标。
 *
 * `platform` 缺省为 `['*']`；`where` 缺省为空 ⇒ 该目标无效（由 {@link loadConfig} 报错），
 * 因为「发到哪里」没有合理默认值——靠猜只会把消息发进错误的群。
 *
 * @param {*} raw
 * @returns {{ platforms: string[], wheres: string[], valid: boolean }}
 */
function normalizeDest(raw) {
  const platforms = toStringList(raw?.platform);
  const wheres = toStringList(raw?.where);
  return {
    platforms: platforms.length ? platforms : ['*'],
    wheres,
    valid: wheres.length > 0,
  };
}

/**
 * 归一化一条路由规则。
 * @param {*} raw
 * @param {number} index 0 起始下标，用于生成缺省 flag
 * @returns {object|null} 结构不成立（不是对象）时返回 null
 */
function normalizeRoute(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const toRaw = Array.isArray(raw.to) ? raw.to : [raw.to];
  const to = toRaw.map(normalizeDest);
  const format = toStringList(raw.format);
  const flag = parseString(raw?.with?.flag ?? '').trim() || String(index + 1);

  /** 空列表视为「不过滤」，与手写配置的直觉一致 */
  const fromList = (value) => {
    const list = toStringList(value);
    return list.length ? list : ['*'];
  };

  return {
    index,
    flag: flag.replace(/[^a-zA-Z0-9_.-]/g, '_'),
    from: {
      platform: fromList(raw?.from?.platform),
      scene: fromList(raw?.from?.scene),
      who: fromList(raw?.from?.who),
    },
    to,
    format: format.length ? format : [...DEFAULT_FORMAT],
    with: {
      // 权限表达式：外层 AND、内层 OR，与 commandServer 完全一致；[] 表示无要求
      permission: (Array.isArray(raw?.with?.permission))
        ? raw.with.permission
        : (typeof raw?.with?.permission === 'string' ? [raw.with.permission] : []),
      // 是否允许用户用 `chatsync on/off` 自己拨动 chatsync.flag.<flag>
      allowChangedByUser: raw?.with?.allow_changed_by_user !== false,
      // chatsync.flag.<flag> 未设置时的取值（命令 `reset` 回落到的就是它）
      defaultEnabled: raw?.with?.default !== false,
    },
  };
}

/**
 * 把配置里的整数选项夹到合法区间。
 * @param {*} value
 * @param {{ min: number, max: number, def: number }} limit
 * @returns {number}
 */
function clampInt(value, limit) {
  const n = Number(value);
  if (!Number.isFinite(n)) return limit.def;
  return Math.min(limit.max, Math.max(limit.min, Math.floor(n)));
}

/**
 * 读取全局选项。
 * @param {NeonaicConfig} conf
 * @returns {{ ignoreCommands: boolean, echoWindowMs: number, maxLength: number }}
 */
function readOptions(conf) {
  const raw = conf.get('options');
  const opt = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  return {
    ignoreCommands: opt.ignoreCommands !== false,
    echoWindowMs: clampInt(opt.echoWindowMs, ECHO_WINDOW_LIMIT),
    maxLength: clampInt(opt.maxLength, MAX_LENGTH_LIMIT),
  };
}

/**
 * @typedef {Object} ChatsyncTRoute
 * @property {number} index 在配置文件里的下标
 * @property {string} flag 规则组名（对应权限 `chatsync.flag.<flag>`：既是使用授权，也是用户开关）
 * @property {{ platform: string[], scene: string[], who: string[] }} from
 * @property {Array<{ platforms: string[], wheres: string[], valid: boolean }>} to
 * @property {string[]} format
 * @property {{ permission: Array<*>, allowChangedByUser: boolean, defaultEnabled: boolean }} with
 *
 * @typedef {Object} ChatsyncTConfig
 * @property {NeonaicConfig} conf 原始配置对象（只读用途）
 * @property {string} path 配置文件绝对路径
 * @property {ChatsyncTRoute[]} routes 已归一化的规则
 * @property {string[]} flags 出现过的规则组名（去重，保持顺序）
 * @property {{ ignoreCommands: boolean, echoWindowMs: number, maxLength: number }} options
 */

/**
 * 加载并归一化配置。
 *
 * 文件不存在时返回空路由（拓展照常工作，只是什么都不转发）——这比启动即抛错更适合
 * 「先装拓展、后写配置」的流程。
 *
 * @returns {ChatsyncTConfig}
 */
function loadConfig() {
  const path = configPath();
  const conf = new NeonaicConfig(path);
  const logger = getLogger().ext;

  const routes = [];
  const flags = [];
  for (const [i, raw] of conf.getList('route').entries()) {
    const route = normalizeRoute(raw, i);
    if (!route) {
      logger.warn(`[chatsync] route[${i}] 不是对象，已忽略`);
      continue;
    }
    if (!route.to.length || route.to.some((d) => !d.valid)) {
      logger.warn(`[chatsync] route[${i}]（flag=${route.flag}）存在缺少 "to.where" 的目标，该目标不会发送任何消息`);
    }
    if (!flags.includes(route.flag)) flags.push(route.flag);
    routes.push(route);
  }

  if (!routes.length) {
    // 首次安装时配置文件就是空的，用 info 而不是 warn：这不是错误，只是还没配置
    logger.info(`[chatsync] ${path} 中没有可用的 route，本拓展不会转发任何消息`);
  }

  return { conf, path, routes, flags, options: readOptions(conf) };
}

export const chatsyncConfig = {
  DEFAULT_FORMAT,
  configPath,
  toStringList,
  normalizeDest,
  normalizeRoute,
  loadConfig,
};
