/**
 * chatsync/state.js — 每个用户对每个规则组的开关
 *
 * 与 `config/chatsync.json` 分开存：配置是**规则**（谁都可以读到、手工编辑），
 * 状态是**用户偏好**（命令会改它，不能顺带把配置里的注释冲掉）。
 *
 * 存放于 `config/saves/chatsync-state.json`（该目录 gitignore），形如：
 *
 * ```json5
 * {
 *   // flag → 用户 code → 是否启用
 *   "q2mc": { "qUSR#1@123": { enabled: false, at: 1730000000000 } }
 * }
 * ```
 *
 * @author Neonai
 */

import { resolve } from 'node:path';

import { getLogger } from '#src/logger/Logger.js';
import { neonaicLifeCycleManager } from '#src/system/lifeCycleManager.js';
import { NeonaicConfig } from '#src/utils/NeonaicConfig.js';
import { parseString } from '#src/utils/chore.js';

/** 状态文件绝对路径 */
function statePath() {
  return resolve(neonaicLifeCycleManager.ROOT_PATH, 'config', 'saves', 'chatsync-state.json');
}

/** @type {NeonaicConfig|null} 惰性加载；`null` 表示尚未初始化 */
let store = null;

/**
 * 组装配置键。
 *
 * `NeonaicConfig` 用点号表示嵌套，而 flag 与用户 code 都可能含点（例如 `a.b`、
 * 带域名后缀的 id）⇒ 段内点号必须写成 `\.`，否则会凭空多出一层嵌套。
 *
 * @param {string} flag
 * @param {string} user
 * @returns {string}
 */
function keyOf(flag, user) {
  const esc = (s) => String(s).replace(/\./g, '\\.');
  return `${esc(flag)}.${esc(user)}`;
}

/** 加载状态文件（INERTIA = 只在 `save()` 时落盘，避免每条命令写一次盘） */
function load() {
  if (store) return store;
  try {
    store = new NeonaicConfig(statePath(), { writeMode: NeonaicConfig.WRITE_MODES.INERTIA });
  } catch (err) {
    getLogger().ext.warn(`[chatsync] 状态文件读取失败，将在内存里重建：${err?.message ?? err}`);
    store = NeonaicConfig.fromObject({});
  }
  return store;
}

/**
 * 取某个用户对某个规则组的显式设置。
 * @param {string} flag
 * @param {string} user 用户 code（执行者链第一项）
 * @returns {boolean|null} `null` 表示从未设置过，应回落到规则的 `default`
 */
function get(flag, user) {
  const key = parseString(user).trim();
  if (!key) return null;
  const entry = load().get(keyOf(flag, key));
  return (entry && typeof entry === 'object' && typeof entry.enabled === 'boolean')
    ? entry.enabled
    : null;
}

/**
 * 写入某个用户对某个规则组的设置。
 * @param {string} flag
 * @param {string} user
 * @param {boolean} enabled
 * @returns {boolean} 是否真的写入了（参数无效时 false）
 */
function set(flag, user, enabled) {
  const key = parseString(user).trim();
  if (!flag || !key) return false;
  load().set(keyOf(flag, key), { enabled: !!enabled, at: Date.now() });
  return true;
}

/**
 * 清掉某个用户的显式设置（回到规则默认值）。
 * @param {string} flag
 * @param {string} user
 * @returns {boolean} 是否确实删除了
 */
function clear(flag, user) {
  const key = parseString(user).trim();
  if (!flag || !key) return false;
  const conf = load();
  if (!conf.isExist(keyOf(flag, key))) return false;
  conf.remove(keyOf(flag, key));
  return true;
}

/**
 * 计算某用户对某规则组的**最终**状态。
 * @param {string} flag
 * @param {string} user
 * @param {boolean} fallback 从未设置时的默认值（来自 `with.default`）
 * @returns {boolean}
 */
function isEnabled(flag, user, fallback) {
  const v = get(flag, user);
  return v === null ? !!fallback : v;
}

/** 列出某个用户的全部显式设置 @param {string} user @returns {Record<string, boolean>} */
function listForUser(user) {
  const key = parseString(user).trim();
  const out = {};
  if (!key) return out;
  for (const flag of Object.keys(load().getRawData() ?? {})) {
    const v = get(flag, key);
    if (v !== null) out[flag] = v;
  }
  return out;
}

/** 立即落盘；进程退出前由 entry 调用 */
function save() {
  if (!store) return;
  try {
    store.save();
  } catch (err) {
    getLogger().ext.warn(`[chatsync] 状态文件写入失败：${err?.message ?? err}`);
  }
}

/**
 * 丢弃内存态并重新读取磁盘。
 * @apiNote 只应在「用户手工改了状态文件」后调用；命令写入走 {@link set}。
 */
function reload() {
  store = null;
  load();
}

export const chatsyncState = {
  statePath,
  get,
  set,
  clear,
  isEnabled,
  listForUser,
  save,
  reload,
};
