/**
 * src/config.js — 从 `secret.json` 的 platform profile 读取 Joyous v3 配置
 *
 * v3 不再使用拓展自带的 config.json：一个 profile 就是一台 MC 服务器的全部参数，
 * 与 qqbot 完全同形。这样「多服务器」只是 `platforms[]` 里多写一项，
 * 不需要额外发明一套「profile 嵌套 profile」的结构。
 */

import { neonaicPlatformManager } from '#src/platform/platformManager.js';
import { NeonaicIllegalArgumentError } from '#src/utils/NeonaicNewableError.js';
import { parseString } from '#src/utils/chore.js';
import { joyous3Constants as C } from './protocol/constants.js';
import { joyous3Registry } from './registry.js';

/**
 * 读取并归一化一个 joyous profile。
 *
 * @param {string} name profile 名
 * @returns {{
 *   profile: string,
 *   serverName: string,
 *   subname: string,
 *   protoMin: number,
 *   useAI: boolean,
 *   allowedAI: string[],
 *   aiRouting: object[],
 *   uds: {
 *     path: string, pipe: string, mode: string,
 *     timeouts: object, reconnect: object,
 *   },
 *   status: { enabled: boolean, maxPlayerListed: number, timeoutMs: number },
 *   issues: string[],
 * }}
 * @throws {NeonaicIllegalArgumentError} profile 不存在
 */
export function loadProfileConfig(name) {
  const pm = neonaicPlatformManager.getPlatformManager();
  const raw = pm?.getProfile(name);
  if (!raw) {
    throw new NeonaicIllegalArgumentError(
      `找不到平台 Profile “${name}”：请确认 secret.json 的 platforms[] 里有这一项且 type 为 "joyous"`,
    );
  }

  /** @type {string[]} */
  const issues = [];
  const udsRaw = (raw.uds && typeof raw.uds === 'object') ? raw.uds : {};
  const statusRaw = (raw.status && typeof raw.status === 'object') ? raw.status : {};
  const reconnectRaw = (udsRaw.reconnect && typeof udsRaw.reconnect === 'object') ? udsRaw.reconnect : {};

  // 多实例的关键：未显式配置时按 profile 名派生端点，绝不会与另一台服务器撞车
  const path = parseString(udsRaw.path ?? '').trim() || `/tmp/neonai-joyous-${name}.sock`;
  const pipe = parseString(udsRaw.pipe ?? '').trim() || `neonai-joyous-${name}`;

  const mode = String(udsRaw.handshake ?? udsRaw.mode ?? C.HANDSHAKE_MODES.RESPONDER).trim().toLowerCase();
  if (mode !== C.HANDSHAKE_MODES.RESPONDER && mode !== C.HANDSHAKE_MODES.INITIATOR) {
    issues.push(`uds.handshake 取值不合法（${mode}），已回退 responder`);
  }

  const protoMin = toPositiveInt(udsRaw.protoMin ?? raw.protoMin, C.PROTOCOL_MIN_VERSION);
  if (protoMin < C.PROTOCOL_MIN_VERSION) {
    issues.push(`protoMin（${protoMin}）低于协议最低版本 ${C.PROTOCOL_MIN_VERSION}，已抬到下限`);
  }

  const allowedAI = toStringList(raw.allowedAI, ['*']);
  const aiRouting = Array.isArray(raw.aiRouting) ? raw.aiRouting : [];
  if (raw.useAI !== undefined && typeof raw.useAI !== 'boolean') {
    issues.push('useAI 不是布尔值，已按 false 处理');
  }

  return {
    profile: name,
    serverName: parseString(raw.serverName ?? '').trim() || name,
    subname: parseString(raw.subname ?? '').trim(),
    protoMin: Math.max(protoMin, C.PROTOCOL_MIN_VERSION),
    // MC 侧默认开启 AI：@ 机器人本来就是一个明确意图，默认关掉反而费解
    useAI: raw.useAI === undefined ? true : raw.useAI === true,
    allowedAI,
    aiRouting,
    uds: {
      path,
      pipe,
      mode: (mode === C.HANDSHAKE_MODES.INITIATOR) ? C.HANDSHAKE_MODES.INITIATOR : C.HANDSHAKE_MODES.RESPONDER,
      timeouts: {
        CONNECT: toPositiveInt(udsRaw.connectTimeoutMs, C.DEFAULT_TIMEOUTS.CONNECT),
        HANDSHAKE: toPositiveInt(udsRaw.handshakeTimeoutMs, C.DEFAULT_TIMEOUTS.HANDSHAKE),
        REQUEST: toPositiveInt(udsRaw.requestTimeoutMs, C.DEFAULT_TIMEOUTS.REQUEST),
        HEARTBEAT: toNonNegativeInt(udsRaw.heartbeatMs, C.DEFAULT_TIMEOUTS.HEARTBEAT),
      },
      reconnect: {
        enabled: reconnectRaw.enabled !== false,
        initialDelayMs: toPositiveInt(reconnectRaw.initialDelayMs, 1000),
        maxDelayMs: toPositiveInt(reconnectRaw.maxDelayMs, 30000),
        factor: toPositiveNumber(reconnectRaw.factor, 2),
        jitterRatio: toRatio(reconnectRaw.jitterRatio, 0.2),
      },
    },
    status: {
      enabled: statusRaw.enabled !== false,
      maxPlayerListed: Math.max(1, toPositiveInt(statusRaw.maxPlayerListed, 3)),
      timeoutMs: toPositiveInt(statusRaw.timeoutMs, 5000),
    },
    issues,
  };
}

/**
 * 列出所有 `type: 'joyous'` 的 profile 名。
 * @returns {string[]}
 */
export function listJoyousProfiles() {
  return joyous3Registry.list();
}

/**
 * 解析命令参数里的 profile：给了就按名字取，没给且只有一个 joyous profile 就用它。
 * @param {string} [arg]
 * @returns {{ ok: true, profile: string } | { ok: false, message: string }}
 */
export function resolveProfileArg(arg) {
  const wanted = parseString(arg ?? '').trim();
  const all = listJoyousProfiles();

  if (wanted) {
    if (!all.includes(wanted)) {
      return {
        ok: false,
        message: all.length
          ? `没有名为“${wanted}”的 Joyous Profile。可用的有：${all.join('、')}`
          : `当前没有任何 Joyous Profile（请在 secret.json 的 platforms[] 里配置 type 为 "joyous" 的项）。`,
      };
    }
    return { ok: true, profile: wanted };
  }

  if (all.length === 1) return { ok: true, profile: all[0] };
  if (!all.length) {
    return {
      ok: false,
      message: '当前没有任何 Joyous Profile（请在 secret.json 的 platforms[] 里配置 type 为 "joyous" 的项）。',
    };
  }
  return { ok: false, message: `存在多个 Joyous Profile（${all.join('、')}），请显式指定一个。` };
}

/**
 * @param {*} value
 * @param {number} fallback
 * @returns {number}
 */
function toPositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * @param {*} value
 * @param {number} fallback
 * @returns {number}
 */
function toNonNegativeInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/**
 * @param {*} value
 * @param {number} fallback
 * @returns {number}
 */
function toPositiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * @param {*} value
 * @param {number} fallback
 * @returns {number}
 */
function toRatio(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 0.5 ? n : fallback;
}

/**
 * @param {*} value
 * @param {string[]} fallback
 * @returns {string[]}
 */
function toStringList(value, fallback) {
  if (value === undefined || value === null) return [...fallback];
  const arr = Array.isArray(value) ? value : [value];
  const out = arr.map((v) => parseString(v).trim()).filter(Boolean);
  return out.length ? out : [...fallback];
}

export const joyous3Config = Object.freeze({
  loadProfileConfig,
  listJoyousProfiles,
  resolveProfileArg,
});
