import { neonaicMath } from "#src/utils/math.js";
import { NeonaicIllegalArgumentError, NeonaicIllegalStateError, NeonaicNullPointerError } from '#src/utils/NeonaicNewableError.js';

/** 当前是否处于调试模式（与 entry.js / Logger.js 保持同一判定） */
const DEBUGING = process.argv.some((a) => a === '--debug=true' || a === '--debug');

const STORAGE_UNIT = Object.freeze({
  /** 1000 进制 */
  SI: Object.freeze(['B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB', 'RB', 'QB']),
  /** 1024 进制 */
  IEC: Object.freeze(['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB', 'ZiB', 'YiB', 'RiB', 'QiB']),
});

const RACE_SYMBOL = Symbol('race_timeout');

/**
 * 尝试将输入尽可能地转化为文本
 * @param {*} val 输入值
 * @param {boolean} [short=false] 是否要截断：会只枚举前3个属性/对象；为保证非日志场景的间接性，自 0.2.0 起默认为 false，日志场景请显式传入 true
 * @param {boolean} [processString=false] 是否要把文本规整化：当输入值已经是字符串时，会对其进行转义和格式化。**需要严格为真以防传入参数语义不明**
 * @returns {String} 处理后的文本。Array→[1, 2, ...]  Map→{key=value, k=v, ...}  Set→{1, 2, ...}  Object→.toString()/{key: value, ...}
 * @apiNote 本函数为全项目通用文本化工具，被大量模块直接引用；为避免调用点过度冗长，
 *          它保持顶层具名导出，不收纳进 NeonaicLogger 对象。
 */
export function parseString(val, short = false, processString = false) {
  // 基础类型：字符串加单引号，并转义特殊字符
  if (typeof val === 'string') {
    return (processString === true) ? `'${val.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}'` : val;
  }

  // 空值与布尔值
  if (val === null) return 'null';
  if (val === undefined) return 'undefined';

  // 错误对象
  if (val instanceof Error) return val.message ?? String(val);

  // 数组
  if (Array.isArray(val)) {
    const items = short === true ? val.slice(0, 3) : val;
    const body = items.map((v) => parseString(v, short, true)).join(', ');
    const suffix = short === true && val.length > 3 ? ` ... (+${val.length - 3})` : '';
    return `[${body}${suffix}]`;
  }

  // Map
  if (val instanceof Map) {
    const entries = Array.from(val.entries());
    const visible = short === true ? entries.slice(0, 3) : entries;
    const body = visible.map(([key, value]) =>
      `${parseString(key, short, true)}=${parseString(value, short, true)}`
    ).join(', ');
    const suffix = short === true && val.size > 3 ? ` ... (+${val.size - 3})` : '';
    return `{${body}${suffix}}`;
  }

  // Set
  if (val instanceof Set) {
    const items = Array.from(val);
    const visible = short === true ? items.slice(0, 3) : items;
    const body = visible.map(v => parseString(v, short, true)).join(', ');
    const suffix = short === true && val.size > 3 ? ` ... (+${val.size - 3})` : '';
    return `{${body}${suffix}}`;
  }

  // 只对非普通对象使用 toString
  if (typeof val?.toString === 'function' && val.toString !== Object.prototype.toString) {
    try {
      return parseString(val.toString(), short, processString);
    } catch (error) {
      // 静默忽略
    }
  }

  // 只对非普通对象使用 toJSON，作为回退
  if (typeof val?.toJSON === 'function' && val.toJSON !== Object.prototype.toJSON) {
    try {
      return parseString(JSON.stringify(val), short, processString);
    } catch (error) {
      // 静默忽略，走属性枚举
    }
  }

  // 对象
  if (typeof val === 'object') {
    const keys = Object.keys(val);
    const visibleKeys = short === true ? keys.slice(0, 3) : keys;
    const body = visibleKeys
      .map((k) => `${k}: ${parseString(val[k], short, true)}`)
      .join(', ');
    const suffix = short === true && keys.length > 3 ? ` ... (+${keys.length - 3})` : '';
    return `{${body}${suffix}}`;
  }

  // 数字等直接转字符串
  return String(val);
}

export const neonaicChore = Object.freeze({
  parseString,

  /**
   * 断言不是 Null/Undefined ，否则抛出{@link NeonaicNullPointerError}。
   * @template T
   * @param {T|null|undefined} v 数据
   * @param {String} cause 抛错信息
   * @returns {T} 断言成功返回数据
   */
  assertNoNull: (v, cause) => {
    if (v === null || v === undefined) throw new NeonaicNullPointerError(parseString(cause));
    return v;
  },

  /**
   * 断言不是 Null/Undefined ，否则返回回退值。
   * @template T
   * @template V
   * @param {T|null|undefined} v 数据
   * @param {V} fallback 回退结果
   * @returns {T|V} 断言成功返回数据，否则为回退值
   */
  assertNoNullOrElse: (v, fallback) => {
    return v ?? fallback;
  },

  /**
   * 断言一个函数返回值严格相等指定值，否则将抛出{@link NeonaicIllegalStateError}。
   * @template T
   * @param {(...any) => T} operation 函数
   * @param {T} excepted 期望结果
   * @param {any} args 函数参数
   * @returns {T} 断言成功返回函数结果
   */
  assertResult: (operation, excepted, ...args) => {
    if (typeof operation !== 'function') throw new NeonaicIllegalArgumentError("期待的传入值不是函数：" + parseString(operation));
    const v = operation.apply(this, args);
    if (v !== excepted) throw new NeonaicIllegalStateError(`断言函数的返回值为“${parseString(excepted)}”时失败了，发现了:${parseString(v)}`);
    return v;
  },

  /**
   * 断言一个函数返回值严格相等指定值，否则将返回默认值。
   * @template T
   * @template V
   * @param {(...any) => T} operation 函数
   * @param {T} excepted 期望结果
   * @param {V} fallback 回退结果
   * @param {any} args 函数参数
   * @returns {T|V} 断言成功返回函数结果，否则为回退值
   */
  assertResultOrElse: (operation, excepted, fallback, ...args) => {
    if (typeof operation !== 'function') throw new NeonaicIllegalArgumentError("期待的传入值不是函数：" + parseString(operation));
    const v = operation.apply(this, args);
    return (v !== excepted) ? fallback : v;;
  },

  /**
   * 断言一个函数返回文本合理，否则将抛出{@link NeonaicIllegalStateError}。
   * @param {(...any) => String} operation 函数
   * @param {RegExp|String} excepted 期望结果，文本时返回值需要包含，正则时需要匹配。**复用正则可能导致 last_index 紊乱，需要手动重置。**
   * @param {any} args 函数参数
   * @returns {String} 断言成功返回函数结果
   */
  assertResultFullfill: (operation, excepted, ...args) => {
    if (typeof operation !== 'function') throw new NeonaicIllegalArgumentError("期待的传入值不是函数：" + parseString(operation));
    if (typeof excepted !== 'string' || !(excepted instanceof RegExp)) throw new NeonaicIllegalArgumentError("期待的传入值类型不是文本或正则：" + parseString(operation));
    const v = parseString(operation.apply(this, args));
    if (!(typeof excepted === 'string' && v.includes(excepted)) && !(excepted instanceof RegExp && excepted.test(v))) throw new NeonaicIllegalStateError(`断言函数的返回值为“${parseString(excepted)}”时失败了，发现了:${v}`);
    return v;
  },

  /**
   * 断言一个函数返回文本合理，否则将返回默认值。
   * @template T
   * @param {T} fallback 回退值
   * @param {(...any) => String} operation 函数
   * @param {RegExp|String} excepted 期望结果，文本时返回值需要包含，正则时需要匹配。**复用正则可能导致 last_index 紊乱，需要手动重置。**
   * @param {any} args 函数参数
   * @returns {String|T} 断言成功返回函数结果，否则为回退值
   */
  assertResultFullfillOrElse: (operation, excepted, ...args) => {
    if (typeof operation !== 'function') throw new NeonaicIllegalArgumentError("期待的传入值不是函数：" + parseString(operation));
    if (typeof excepted !== 'string' || !(excepted instanceof RegExp)) throw new NeonaicIllegalArgumentError("期待的传入值类型不是文本或正则：" + parseString(operation));
    const v = parseString(operation.apply(this, args));
    return (!(typeof excepted === 'string' && v.includes(excepted)) && !(excepted instanceof RegExp && excepted.test(v))) ? fallback : v;
  },

  /**
   * 将多个对象合并，后者覆盖前者，会自动跳过数组和原型链注入
   * @param  {...object} objects 对象
   * @returns {object} 合并后的对象，**不是任何 class 的实例**
   */
  joinObject: (...objects) => {
    const r = {};
    for (const v of objects) {
      if (v === null || typeof v !== 'object' || Array.isArray(v)) continue;
      for (const k of Object.keys(v)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        r[k] = v[k];
      }
    }
    return r;
  },

  /** 人类可读存储单位 */
  STORAGE_UNIT,

  /**
   * 将字节数字转换为人类可读存储数据
   * @param {number} byte 字节
   * @param {object} [option] 配置
   * @param {number} [option.minFractionDigits=2] 最少小数位数，默认2
   * @param {number} [option.maxFractionDigits=2] 最多小数位数，默认2
   * @param {boolean} [option.useIecDef=false] 是否使用 IEC 标准的 1024 进制（XiB系列）；默认为 SI 标准，即 1000 进制。
   * @returns {String} 返回值为 "100 MB" 这种单位与数字有间隔的形式，可手动使用{@link String.trim()}
   * @apiNote 超过 9 PB 的输入会产生误差
   */
  parseStorageText: (byte, option = {}) => {
    option = neonaicChore.joinObject(
      { useIecDef: false, minFractionDigits: 2, maxFractionDigits: 2 },
      option
    );
    byte = Math.abs(
      Math.floor(
        neonaicMath.assertNoNaN(
          neonaicMath.toNumber(byte),
          '非法传入值'
        )
      )
    );
    const formatter = new Intl.NumberFormat('zh-CN', {
      minimumFractionDigits: neonaicMath.assertNoNaNOrElse(
        neonaicMath.toNumber(option?.minFractionDigits),
        2
      ),
      maximumFractionDigits: neonaicMath.assertNoNaNOrElse(
        neonaicMath.toNumber(option?.maxFractionDigits),
        2
      ),
    });
    const units = option.useIecDef ? STORAGE_UNIT.IEC : STORAGE_UNIT.SI;
    const base = option.useIecDef ? 1024 : 1000;

    let times = 0;
    let value = byte;

    while (value >= base && times < units.length - 1) {
      value /= base;
      times++;
    }

    // 小于 base 时直接显示 B，保持整数观感
    if (times === 0) {
      return `${byte} B`;
    }

    return `${formatter.format(value)} ${units[times]}`;
  },

  /**
   * 解析持续时间字符串，如 '1y2M3d4h5m6s'。
   * 单位（区分大小写）：y=年，M=月，d=天，h=时，m=分，s=秒。
   * @param {string} input 持续时间，如 '1y'、'2h30m'、'1y2M3d4h5m6s'
   * @returns {number|null} 对应的毫秒数；无法解析返回 null
   */
  parseDuration: (input) => {
    if (!input) return null;
    const s = parseString(input).trim();
    if (!s) return null;

    const UNIT_MS = {
      y: 365 * 24 * 60 * 60 * 1000,   // 年（按 365 天计）
      M: 30 * 24 * 60 * 60 * 1000,    // 月（按 30 天计）
      d: 24 * 60 * 60 * 1000,         // 天
      h: 60 * 60 * 1000,              // 时
      m: 60 * 1000,                   // 分
      s: 1000,                        // 秒
    };

    // 至少一段 "数字+单位"，可重复拼接；单位仅限定 y/M/d/h/m/s，不允许空段
    if (!/^(\d+(?:[yMdhm]|s))+$/.test(s)) return null;

    let total = 0;
    const re = /(\d+)(?:([yMdhm])|(s))/g;
    let m;
    while ((m = re.exec(s))) {
      const unit = m[2] || m[3];
      total += Number(m[1]) * UNIT_MS[unit];
    }
    return total;
  },

  /**
   * 将时间解析为中国时区的日期时间对象
   * 
   * @param {Date|number} time 原始时间
   */
  parseCnDatetime: (time) => new Date(time).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  }),

  /** 
   * 将输入的毫秒数解析为人类可读的时间长度，如 "1天2小时3分钟4秒"。
   * @param {number} ms 毫秒数
   * @param {Partial<Record<('days'|'hours'|'minutes'|'seconds'),string>>} spiltToken 分隔符配置，默认使用中文时间单位
   * @returns {string} 人类可读的时间长度
   */
  parseDuration2Text: (ms, spiltToken = {}) => {
    if (typeof ms !== 'number' || isNaN(ms) || ms < 0) return '0秒';
    const seconds = Math.floor(ms / 1000);
    const days = Math.floor(seconds / (24 * 3600));
    const hours = Math.floor((seconds % (24 * 3600)) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;
    const { days: daysSplit, hours: hoursSplit, minutes: minutesSplit, seconds: secondsSplit } = Object.assign({
      days: '天',
      hours: '小时',
      minutes: '分钟',
      seconds: '秒'
    }, spiltToken);

    let result = '';
    if (days > 0) result += `${days}${daysSplit || '天'}`;
    if (hours > 0) result += `${hours}${hoursSplit || '小时'}`;
    if (minutes > 0) result += `${minutes}${minutesSplit || '分钟'}`;
    if (secs > 0 || result === '') result += `${secs}${secondsSplit || '秒'}`;
    return result;
  },

  /**
   * 断言一个或多个异步任务在指定时间内完成，否则调用一个给定函数。
   * @template T 异步任务返回类型
   * @param {Promise<T>|Promise<T>[]} promises 异步任务列表，**超时并不会终止任务**
   * @param {number} timeoutMs 超时时间（毫秒）
   * @param {() => (void|Promise<void>)} ifTimeout 超时后触发的回调函数，**如果是 async 则会等待其完成，本函数再收集结果**；**抛出错误静默忽略**
   * @param {Object} [option] 可选参数
   * @param {boolean} [option.unref=false] 是否取消引用定时器，避免阻止 Node.js 进程退出
   * @param {boolean} [option.all=true] 是否需要等待全部任务完成：如果不为真，只要一个及时完成就不会触发回调
   * @return {Promise<{result?: T, error?: unknown, status: 'fulfilled' | 'rejected'}[]>} 异步任务结果，顺序与传入顺序一致
   * @throws {NeonaicIllegalArgumentError} 参数错误
   */
  assertFulfillInTime: async (promises, timeoutMs, ifTimeout, option) => {
    if (!Array.isArray(promises)) promises = [promises];
    if (promises.some(p => !(p instanceof Promise))) throw new NeonaicIllegalArgumentError("期待的传入值不是 Promise 数组：" + parseString(promises));
    if (typeof timeoutMs !== 'number' || isNaN(timeoutMs) || timeoutMs <= 0) throw new NeonaicIllegalArgumentError("期待的传入值不是正数：" + parseString(timeoutMs));
    if (typeof ifTimeout !== 'function') throw new NeonaicIllegalArgumentError("期待的传入值不是函数：" + parseString(ifTimeout));

    const { unref = false, all = true } = option ?? {};

    if (promises.length === 0) return [];

    // 安全化：每个 Promise 无论成败都变成 resolved，永不 reject，防止意外行为
    const settled = promises.map(p => p.then(
      result => ({ status: 'fulfilled', result }),
      error => ({ status: 'rejected', error }),
    ));

    let timer;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => resolve(RACE_SYMBOL), timeoutMs);
      if (unref) timer.unref?.();
    });

    // 两个分支都不会因 rejection 抛错
    const raceResult = all
      ? await Promise.race([Promise.all(settled), timeoutPromise])
      : await Promise.race([...settled, timeoutPromise]);

    if (raceResult === RACE_SYMBOL) {
      try { await ifTimeout(); } catch (_) { /* 静默 */ }
    } else {
      clearTimeout(timer);
    }

    // settled 已在 race 中启动，这里直接等全部落定，顺序天然对应
    return Promise.all(settled);
  },

  /**
   * 根据给定的规则匹配输入数据集，返回匹配结果
   * @param {Set<String>|String[]} inputs 原始数据集，隐式类型对齐为 Set
   * @param {Set<String>|String[]} rules 匹配规则：* 通配、?单配、开头!反选。隐式类型对齐为 Set
   * @returns {Set<String>} 匹配结果
   */
  match: (inputs, rules) => {
    const toSet = (v) =>
      v instanceof Set ? v
        : Array.isArray(v) ? v
          : [v];

    const data = new Set(toSet(inputs).map(parseString).filter(Boolean));
    const ruleList = [...new Set(toSet(rules).map(parseString))];

    const positive = [];
    const negative = [];
    let matchAll = false;

    for (const rule of ruleList) {
      if (rule === '*') { matchAll = true; continue; }
      if (rule.startsWith('!')) {
        const p = rule.slice(1);
        if (p) negative.push(p);
      } else {
        positive.push(rule);
      }
    }

    const toRegex = (p) =>
      new RegExp('^' + p
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.') + '$');

    const matched = new Set();
    const posRes = positive.map(toRegex);
    const negRes = negative.map(toRegex);

    for (const item of data) {
      const hit = matchAll || posRes.some(r => r.test(item));
      if (!hit) continue;
      if (negRes.some(r => r.test(item))) continue;
      matched.add(item);
    }

    return matched;
  },
});
