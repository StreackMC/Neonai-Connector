/**
 * src/status.js — 服务器状态的文本渲染
 *
 * 只依赖一个注入的 `query()`，不认识 UDS；因此协议层换实现时这里不用动。
 * v3 的状态查询走 `status.query`（Neonaic → Joyous），与聊天主链路共用同一条 UDS。
 */

import { neonaicConfManager } from '#src/system/confManager.js';
import { formatDateTime, formatMcTime, valToString } from './utils.js';

/**
 * @typedef {{ ok: true, data: object } | { ok: false, reason: string }} StatusResult
 */

/**
 * 把 StatusAPI 数据渲染为可读文本。
 * @param {object|null} data
 * @param {string} name
 * @param {number} [maxPlayerListed=3]
 * @returns {string}
 */
export function formatStatus(data, name, maxPlayerListed = 3) {
  if (data == null) return `“${name}”可能正在运行；没有可用的额外信息。`;
  if (!data.online) return `“${name}”已离线；如果这不是计划维护，请向 Staff 报告。`;

  const lines = [`“${name}”正在运行；`];

  if (data?.tps?.avg_5m != null) lines.push(`最近5分钟的TPS：${data.tps.avg_5m}`);

  const list = data?.players?.list;
  if (data?.players?.max != null && data?.players?.online != null) {
    lines.push(`在线冒险家：${data.players.online}/${data.players.max}`);
    if (Array.isArray(list) && list.length > 0) {
      const shown = [];
      for (let i = 0; i < list.length && shown.length < maxPlayerListed; i++) {
        const label = valToString(list[i]?.name);
        if (label) shown.push(`→ ${label}`);
      }
      if (shown.length) {
        const rest = list.length - shown.length;
        if (rest > 0) shown.push(`……以及另外${rest}位冒险家`);
        lines.push(...shown, '');
      }
    }
  }

  if (data?.expires_at) lines.push(`下次更新应晚于${formatDateTime(data.expires_at)}。`);
  return lines.join('\n');
}

/**
 * @param {object|null} data
 * @returns {string}
 */
export function formatWorldMeta(data) {
  const world = data?.worlds?.world ?? data?.worlds?.overworld;
  if (!world) return '接口没有返回该信息。';
  const time = world.inday_time != null
    ? `现在是24小时制的${formatMcTime(world.inday_time).join(':')}`
    : '时间未知。';
  return (world.has_storm ? '正在下雨雪，' : '未在下雨雪，')
    + (world.is_thundering ? '正在打雷，' : '未在打雷，')
    + time;
}

/**
 * 统一渲染：把查询结果转成一句/一段给人看的话。
 * @param {StatusResult} result
 * @param {string} name
 * @param {number} [maxPlayerListed=3]
 * @returns {string}
 */
export function renderStatus(result, name, maxPlayerListed = 3) {
  if (result.ok) return formatStatus(result.data, name, maxPlayerListed);
  return `“${neonaicConfManager.getBotName()}”无法查询“${name}”的状态，因为“${result.reason}”。`;
}

/**
 * 发起一次状态查询。
 * @param {{ request: (method: string, payload: object, timeoutMs?: number) => Promise<object> }} link
 * @param {number} timeoutMs
 * @param {string} [address]
 * @returns {Promise<StatusResult>}
 */
export async function queryStatus(link, timeoutMs, address) {
  try {
    const payload = await link.request('status.query', { address: address ?? '' }, timeoutMs);
    if (payload?.ok === true) return { ok: true, data: payload.data };
    if (payload?.ok === false) return { ok: false, reason: String(payload.reason ?? 'unknown') };
    // 对端直接回传状态体也接受
    return { ok: true, data: payload };
  } catch (e) {
    return { ok: false, reason: e?.message ?? String(e) };
  }
}

export const joyous3Status = Object.freeze({
  formatStatus,
  formatWorldMeta,
  renderStatus,
  queryStatus,
});
