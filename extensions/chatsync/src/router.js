/**
 * chatsync/router.js — 「这条消息该转发到哪」的纯逻辑
 *
 * 不发送、不读写文件、不打日志（除了配置层面的告警），因此可以直接拿假数据单测。
 *
 * 匹配语义与 `aiRouting` 保持一致：
 *   - 字段内的数组是 **OR**（任一项命中即可），`!` 表示反选、**反选优先**；
 *   - 支持 `*`（任意长度的通配）与 `?`（单个字符），由 `neonaicChore.match` 统一实现；
 *   - 字段之间是 **AND**，`from` 的三项都命中才算命中；
 *   - 多条规则**全部**生效（不做「首条命中即停」）：同一条消息转发到多个目的地是常态。
 *
 * @author Neonai
 */

import { neonaicPermissionServer } from '#src/command/permissionServer.js';
import { getLogger } from '#src/logger/Logger.js';
import { neonaicConfManager } from '#src/system/confManager.js';
import { neonaicChore, parseString } from '#src/utils/chore.js';

/** 私聊没有场景 code 时使用的伪场景值，让 `from.scene: ["private"]` 可用 */
const PRIVATE_SCENE = 'private';

/**
 * 规则组对应的权限名。
 *
 * 这**一条**权限同时充当「使用授权」与「用户开关」：
 *   - 具备 → 该规则组对这名用户生效；
 *   - 缺失（显式 false）→ 不生效，即用户用 `chatsync off` 关掉了它；
 *   - 未设置 → 取规则配置里的 `with.default`。
 * 因此命令只是 PermissionServer 的一层薄封装，没有第二份状态。
 *
 * @param {string} flag
 * @returns {string}
 */
function flagPermission(flag) {
  return `chatsync.flag.${flag}`;
}

/**
 * 读取 `secret.json` 里的平台 Profile 清单。
 *
 * `PlatformManager` 只提供 `getProfile(name)` / `getPlatform(name)`，没有枚举接口；
 * 而这里需要「按名字和类型一起匹配」，所以直接读配置——这与平台管理器自己读的是同一份数据。
 *
 * @returns {Array<{ name: string, type: string, enabled: boolean }>}
 */
function listPlatformProfiles() {
  const list = neonaicConfManager.getConfig(neonaicConfManager.CONFIG_PATHS.secret).getList('platforms');
  return list
    .map((p) => ({
      name: parseString(p?.name).trim(),
      type: parseString(p?.type).trim(),
      enabled: p?.enabled !== false,
    }))
    .filter((p) => p.name);
}

/**
 * 把 `from` 的三项与上下文比对。
 *
 * @param {object} route 归一化后的规则
 * @param {object} ctx {@link buildContext} 的产物
 * @returns {boolean}
 */
function matchSource(route, ctx) {
  const from = route.from;
  // 平台名与平台类型都算候选：`qqbot` 这种类型名可以一次覆盖该类型的全部实例
  if (neonaicChore.match([ctx.profile, ctx.type], from.platform).size === 0) return false;
  if (neonaicChore.match(ctx.scenesForMatch, from.scene).size === 0) return false;
  if (neonaicChore.match([ctx.sender], from.who).size === 0) return false;
  return true;
}

/**
 * 这条执行者链是否开启了该规则组。
 *
 * 只查 `chatsync.flag.<flag>` 一条权限：未显式设置时取 `with.default`，
 * 与「谁能用」是同一个问题——开关本身就是授权。
 *
 * @param {object} route
 * @param {string[]} chain 执行者链
 * @returns {boolean}
 */
function isEnabled(route, chain) {
  return neonaicPermissionServer
    .checkPermission(chain, flagPermission(route.flag), route.with.defaultEnabled) === true;
}

/**
 * 规则组开关 + 额外权限。
 *
 * - `chatsync.flag.<flag>`：未设置时取 `with.default`（模板里是 `true`，
 *   即新装的拓展默认可转发；管理员可显式设 `false` 精确封禁）。
 * - `with.permission` 的叶子权限未设置视为不通过（`fallback = false`）：额外要求必须显式授予。
 *
 * @param {object} route
 * @param {string[]} chain 执行者链
 * @returns {boolean}
 */
function isPermitted(route, chain) {
  if (!isEnabled(route, chain)) return false;
  const extra = route.with.permission;
  if (!Array.isArray(extra) || extra.length === 0) return true;
  return neonaicPermissionServer.checkPermission(chain, extra, false) === true;
}

/**
 * 解析一个 `to` 目标对应的平台实例清单。
 *
 * 一个目标**必须**唯一落在一个平台上：`where` 里的 code（`qGRP#…` / `jGRP#…@…`）
 * 只对特定平台有意义，猜错就会把消息发进不存在的群。因此：
 *   - 0 个匹配 → 平台未配置；
 *   - 多个匹配 → 有歧义（例如 `platform: ["*"]` 而同时有 QQ 与 Joyous）。
 * 两种情况都跳过并返回原因，由调用方做「只告警一次」的处理。
 *
 * @param {{ platforms: string[], wheres: string[] }} dest
 * @param {ReturnType<typeof listPlatformProfiles>} table
 * @returns {{ ok: true, profiles: string[], wheres: string[] } | { ok: false, reason: 'empty'|'none'|'ambiguous', detail?: string }}
 */
function resolveDestinations(dest, table) {
  if (!dest.wheres.length) return { ok: false, reason: 'empty' };

  const hits = table.filter((p) => neonaicChore.match([p.name, p.type], dest.platforms).size > 0);
  if (hits.length === 0) {
    return { ok: false, reason: 'none', detail: dest.platforms.join(', ') };
  }
  if (hits.length > 1) {
    return { ok: false, reason: 'ambiguous', detail: hits.map((p) => p.name).join(', ') };
  }
  return { ok: true, profiles: [hits[0].name], wheres: dest.wheres };
}

/**
 * 构造匹配上下文。
 *
 * @param {import('#src/event/neonaicEventInterface.js').NeonaicMessageEvent} event
 * @param {string} text 已渲染的正文
 * @returns {{
 *   pm: import('#src/platform/platformInterface.js').NeonaiPlatform,
 *   profile: string,
 *   type: string,
 *   chain: string[],
 *   sender: string,
 *   scenes: string[],
 *   scenesForMatch: string[],
 * } | null}
 */
function buildContext(event, text) {
  const detail = event?.detail;
  const pm = detail?.pm;
  // 不带平台实例的事件是内核的「消息门控」（resolveReply 自己分发的那条），不是外部消息
  if (!pm) return null;

  const chain = (Array.isArray(detail.user) ? detail.user : [detail.user])
    .map((c) => parseString(c).trim())
    .filter(Boolean);
  if (!chain.length) return null;

  const scenes = chain.slice(1);
  return {
    pm,
    profile: parseString(pm.profile).trim(),
    type: parseString(pm.constructor?.type ?? '').trim(),
    chain,
    sender: chain[0],
    scenes,
    scenesForMatch: scenes.length ? scenes : [PRIVATE_SCENE],
    text,
  };
}

/**
 * 找出命中的所有规则（不做权限与开关判定）。
 *
 * @param {object[]} routes 归一化后的规则
 * @param {object} ctx
 * @returns {object[]}
 */
function matchRoutes(routes, ctx) {
  return routes.filter((route) => matchSource(route, ctx));
}

/**
 * 把规则渲染成一行可读描述，供 `chatsync list` 使用。
 * @param {object} route
 * @returns {string}
 */
function describeRoute(route) {
  const from = `from ${route.from.platform.join(',')}`
    + ` | scene ${route.from.scene.join(',')}`
    + ` | who ${route.from.who.join(',')}`;
  const to = route.to
    .map((d) => `${d.platforms.join(',')} → ${d.wheres.length ? d.wheres.join(',') : '(未设置 where)'}`)
    .join('；');
  return `[${route.flag}] ${from} ⇒ ${to}`;
}

/**
 * 规则未命中任何平台时，按 (规则下标 + 目标下标) 只告警一次。
 * @param {object} route
 * @param {number} destIndex
 * @param {string} detail 已渲染的目标描述
 * @returns {void}
 */
const warned = new Set();
function warnOnce(route, destIndex, detail) {
  const key = `${route.index}:${destIndex}`;
  if (warned.has(key)) return;
  warned.add(key);
  getLogger().ext.warn(`[chatsync] route[${route.index}]（flag=${route.flag}）的目标无法解析：${detail}`);
}

export const chatsyncRouter = {
  PRIVATE_SCENE,
  flagPermission,
  listPlatformProfiles,
  matchSource,
  isEnabled,
  isPermitted,
  resolveDestinations,
  buildContext,
  matchRoutes,
  describeRoute,
  warnOnce,
};
