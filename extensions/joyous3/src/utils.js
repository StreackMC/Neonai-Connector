/**
 * src/utils.js — Joyous v3 拓展内部的小工具
 *
 * 只放「与协议、与平台都无关」的纯函数与基类；任何有业务含义的东西都不该放这里。
 */

import { NeonaicNewable } from '#src/utils/NeonaicNewableClass.js';

/**
 * 把任意值转成人类可读字符串。
 * 对象优先取语义字段（name / clean / raw / text），否则 JSON 化。
 * @param {*} v
 * @returns {string}
 */
export function valToString(v) {
  if (v == null) return '';
  if (typeof v !== 'object') return String(v);
  if (v.name) return String(v.name);
  if (v.clean) return String(v.clean);
  if (v.raw) return String(v.raw);
  if (v.text) return String(v.text);
  return JSON.stringify(v);
}

/**
 * 时间戳（毫秒）转中文式 `YYYY-MM-DD HH:mm:ss`（本地时区，24 小时制）。
 * @param {number} ts
 * @returns {string}
 */
export function formatDateTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
    + ` ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * Minecraft 游戏刻 → 24 小时制 `[小时, 分钟]`。
 * @param {number} tick 0~24000
 * @returns {[number, number]}
 */
export function formatMcTime(tick) {
  const dayTick = Math.floor(tick) % 24000;
  // 24000 刻 = 1440 分钟，故 1 分钟 = 50/3 刻；0 刻对应 06:00（偏移 6000 刻）
  const totalMinutes = (dayTick + 6000) * 0.06;
  const hours = Math.floor(totalMinutes / 60) % 24;
  const minutes = Math.floor(totalMinutes % 60);
  return [hours, minutes];
}

/** 拓展内部类的共同基类（与内核 `NeonaicNewable` 保持同一套唯一 ID / 时间戳语义） */
export class Joyous3Newable extends NeonaicNewable {}
