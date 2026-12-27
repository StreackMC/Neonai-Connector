/**
 * conversationStore.js — 会话上下文存储（内存窗口 + stop 时同步落盘）
 *
 * 只保存「AI 分支」的多轮对话（用户正文 + assistant 回复），供 `askAI({ conversation: true })`
 * 在下一次请求里展开成多条 messages：
 *   - 私聊 scope = `dm:<userCode>`（executor 只有一层）
 *   - 群聊 scope = `group:<groupCode>`（executor 至少两层，取第二层）
 *
 * 设计要点：
 *   - 窗口按时长 / 条数 / 字符数批量裁剪（超出时一次丢一批，避免每轮滑一条破坏提示词缓存）；
 *   - 仅内存保留，优雅退出时由 `registerCloser` **同步**写快照到
 *     `config/saves/conversations/<hash>.json`（临时文件 + rename）；非优雅退出接受丢窗口；
 *   - 启动时扫描目录加载快照，并按当前配置重新做窗口裁剪；
 *   - 同 scope 的轮次通过 {@link runExclusive} 串行化，保证历史顺序不交错。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';

import { getLogger } from '#src/logger/Logger.js';
import { neonaicAIMultimodal } from '#src/message/ai/multimodal.js';
import { neonaicUserDirectory } from '#src/message/userDirectory.js';
import { neonaicConfManager } from '#src/system/confManager.js';
import { neonaicLifeCycleManager } from '#src/system/lifeCycleManager.js';
import { parseString } from '#src/utils/chore.js';

const ROOT_PATH = neonaicLifeCycleManager.ROOT_PATH;
const DIR = resolvePath(ROOT_PATH, 'config/saves/conversations');

/** 默认窗口配置（可被 config/main.json 的 ai.history 覆盖） */
const DEFAULT_WINDOW = Object.freeze({
  dm: Object.freeze({ maxEntries: 20, ttlMinutes: 30, maxChars: 2000 }),
  group: Object.freeze({ maxEntries: 12, ttlMinutes: 10, maxChars: 1200 }),
});

/** 批量裁剪时一次至少/至多丢弃的比例（相对 maxEntries / 当前条数） */
const TRIM_BATCH_RATIO = 0.25;

/** scope → 条目数组（按时间升序） @type {Map<string, Array<{ts:number, role:'user'|'assistant', speaker:string, text:string}>>} */
const _scopes = new Map();
/** 是否已完成启动加载 */
let _loaded = false;
/** 是否有未落盘的改动 @type {Set<string>} */
const _dirty = new Set();
/** scope → 串行队列尾部的 Promise @type {Map<string, Promise<void>>} */
const _queues = new Map();
/** 周期性节流快照定时器 @type {NodeJS.Timeout|null} */
let _snapshotTimer = null;
/** 是否已注册关闭步骤 */
let _closerRegistered = false;

// ---- 配置 ----

/**
 * 读取窗口配置。`ai.history.enabled` 为 false 时整个功能关闭（不注入、不记录）。
 * @returns {{enabled:boolean, persist:boolean, snapshotIntervalMs:number, dm:{maxEntries:number,ttlMs:number,maxChars:number}, group:{maxEntries:number,ttlMs:number,maxChars:number}}}
 */
function resolveConfig() {
  const conf = neonaicConfManager.getConfig(neonaicConfManager.CONFIG_PATHS.main);
  const readWindow = (prefix, fallback) => {
    const maxEntries = Math.max(1, conf.getInt(`${prefix}.maxEntries`, fallback.maxEntries));
    const ttlMinutes = Math.max(0, conf.getInt(`${prefix}.ttlMinutes`, fallback.ttlMinutes));
    const maxChars = Math.max(1, conf.getInt(`${prefix}.maxChars`, fallback.maxChars));
    return { maxEntries, ttlMs: ttlMinutes * 60 * 1000, maxChars };
  };
  return {
    enabled: conf.getBoolean('ai.history.enabled', true),
    persist: conf.getBoolean('ai.history.persist', true),
    snapshotIntervalMs: Math.max(0, conf.getInt('ai.history.snapshotIntervalMs', 0)),
    dm: readWindow('ai.history.dm', DEFAULT_WINDOW.dm),
    group: readWindow('ai.history.group', DEFAULT_WINDOW.group),
  };
}

/** 功能总开关 */
function isEnabled() {
  return resolveConfig().enabled;
}

// ---- scope ----

/**
 * 由执行者链求会话 scope。
 * @param {string|string[]|null|undefined} executor
 * @returns {string|null} 无可用执行者时为 null
 */
function scopeOf(executor) {
  const list = (Array.isArray(executor) ? executor : (executor == null ? [] : [executor]))
    .map((item) => parseString(item).trim())
    .filter(Boolean);
  if (list.length === 1) return `dm:${list[0]}`;
  if (list.length >= 2) return `group:${list[1]}`;
  return null;
}

/**
 * 从 scope 判断会话类型。
 * @param {string|null|undefined} scope
 * @returns {'dm'|'group'|null}
 */
function kindOfScope(scope) {
  if (typeof scope !== 'string') return null;
  if (scope.startsWith('dm:')) return 'dm';
  if (scope.startsWith('group:')) return 'group';
  return null;
}

// ---- 窗口裁剪 ----

/**
 * 按窗口批量裁剪条目。
 * - 先裁过期；
 * - 条数超限：一次丢掉 maxEntries 的约 25%，避免每轮只滑一条；
 * - 字符数超限：同样按批丢最旧的条目（至少保留最新一条）。
 *
 * @param {Array<object>} entries 按时间升序
 * @param {{maxEntries:number,ttlMs:number,maxChars:number}} window
 * @param {number} now 当前时间戳
 * @returns {Array<object>} 新数组（不修改入参）
 */
function trimEntries(entries, window, now) {
  let list = entries.filter((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    if (window.ttlMs > 0 && now - entry.ts > window.ttlMs) return false;
    return true;
  });

  if (list.length > window.maxEntries) {
    const batch = Math.max(1, Math.ceil(window.maxEntries * TRIM_BATCH_RATIO));
    const keep = Math.max(1, window.maxEntries - batch);
    list = list.slice(list.length - keep);
  }

  let totalChars = list.reduce((sum, entry) => sum + entry.text.length, 0);
  while (totalChars > window.maxChars && list.length > 1) {
    const batch = Math.max(1, Math.ceil(list.length * TRIM_BATCH_RATIO));
    const removed = list.splice(0, Math.min(batch, list.length - 1));
    totalChars -= removed.reduce((sum, entry) => sum + entry.text.length, 0);
  }
  return list;
}

// ---- 磁盘 ----

/**
 * scope 对应的快照文件名（sha256 前 32 位，避免 code 里的特殊字符进路径）。
 * @param {string} scope
 * @returns {string}
 */
function fileOf(scope) {
  const hash = createHash('sha256').update(scope).digest('hex').slice(0, 32);
  return join(DIR, `${hash}.json`);
}

/** 规范化从磁盘读出的条目；非法项返回 null */
function normalizeStoredEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const ts = Number(raw.ts);
  if (!Number.isFinite(ts)) return null;
  const role = raw.role === 'assistant' ? 'assistant' : (raw.role === 'user' ? 'user' : null);
  if (!role) return null;
  const text = parseString(raw.text ?? '').trim();
  if (!text) return null;
  const speaker = parseString(raw.speaker ?? '').trim();
  return { ts, role, speaker, text };
}

/** 启动加载：扫描快照目录，按当前配置过滤过期并裁剪 */
function load() {
  if (_loaded) return;
  _loaded = true;
  if (!existsSync(DIR)) return;
  const cfg = resolveConfig();
  const now = Date.now();
  let files = [];
  try {
    files = readdirSync(DIR).filter((name) => name.endsWith('.json'));
  } catch (e) {
    getLogger().other.warn(`[conversation] 无法读取快照目录 ${DIR}：${e?.message ?? e}`);
    return;
  }
  for (const name of files) {
    try {
      const raw = JSON.parse(readFileSync(join(DIR, name), 'utf8'));
      if (!raw || typeof raw.scope !== 'string') continue;
      const kind = kindOfScope(raw.scope);
      if (!kind || !Array.isArray(raw.entries)) continue;
      const entries = raw.entries
        .map(normalizeStoredEntry)
        .filter(Boolean)
        .sort((a, b) => a.ts - b.ts);
      const trimmed = trimEntries(entries, cfg[kind], now);
      if (trimmed.length) _scopes.set(raw.scope, trimmed);
    } catch (e) {
      getLogger().other.warn(`[conversation] 无法解析快照 ${name}，已跳过：${e?.message ?? e}`);
    }
  }
}

/** 写单个 scope 的当前快照（同步原子写：临时文件 + rename） */
function writeScope(scope) {
  const entries = _scopes.get(scope) ?? [];
  const file = fileOf(scope);
  mkdirSync(DIR, { recursive: true });
  if (!entries.length) {
    if (existsSync(file)) {
      try { unlinkSync(file); } catch { /* 忽略清理失败 */ }
    }
    _dirty.delete(scope);
    return;
  }
  const payload = JSON.stringify({ version: 1, scope, entries }, null, 2)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${payload}\n`, 'utf8');
  renameSync(tmp, file);
  _dirty.delete(scope);
}

/**
 * 同步落盘全部有内容的 scope（供 stop closer 与测试调用）。
 * `ai.history.persist` 为 false 时不写盘（只清掉脏标记）。
 * @returns {number} 写出的 scope 数量
 */
function flushSync() {
  load();
  const cfg = resolveConfig();
  if (!cfg.persist) {
    _dirty.clear();
    return 0;
  }
  let count = 0;
  const scopes = new Set([..._scopes.keys(), ..._dirty]);
  for (const scope of scopes) {
    writeScope(scope);
    count += 1;
  }
  return count;
}

/** 注册关闭步骤（延迟到首次需要时，保证顺序靠后） */
function ensureCloser() {
  if (_closerRegistered) return;
  _closerRegistered = true;
  neonaicLifeCycleManager.registerCloser('conversations', () => { flushSync(); });
}

/** 可选的周期性节流快照（默认关闭，`snapshotIntervalMs <= 0` 时无操作） */
function maybeScheduleSnapshot(cfg) {
  if (!cfg.persist || cfg.snapshotIntervalMs <= 0) return;
  if (_snapshotTimer) return;
  _snapshotTimer = setTimeout(() => {
    _snapshotTimer = null;
    flushSync();
  }, cfg.snapshotIntervalMs);
  _snapshotTimer.unref?.();
}

// ---- 读写 ----

/**
 * 取某个 scope 的可用历史窗口。
 * @param {string|null|undefined} scope
 * @returns {Array<{ts:number, role:'user'|'assistant', speaker:string, text:string}>}
 */
function getHistoryByScope(scope) {
  load();
  const cfg = resolveConfig();
  if (!cfg.enabled) return [];
  const kind = kindOfScope(scope);
  if (!kind) return [];
  const entries = _scopes.get(scope) ?? [];
  return trimEntries(entries, cfg[kind], Date.now()).map((entry) => ({ ...entry }));
}

/**
 * 按执行者链取历史窗口。
 * @param {string|string[]|null|undefined} executor
 * @returns {Array<{ts:number, role:'user'|'assistant', speaker:string, text:string}>}
 */
function getHistory(executor) {
  return getHistoryByScope(scopeOf(executor));
}

/** 解析用户可读名（历史里的「说话人名」用 name，缺省回退 callName；未登记返回空串） */
function speakerNameOf(userCode) {
  if (typeof userCode !== 'string' || !userCode.trim()) return '';
  try {
    const entry = neonaicUserDirectory.get(userCode);
    return parseString(entry?.name || entry?.callName || '').trim();
  } catch {
    return '';
  }
}

/**
 * 记录一轮对话（用户正文 + assistant 回复成对写入）。
 * 媒体消息用 {@link neonaicAIMultimodal.renderTextOnly} 降级为文本。
 *
 * @param {string|null|undefined} scope
 * @param {object} turn
 * @param {string} turn.userId 用户 code（用于查可读名）
 * @param {import('#src/message/messageFragment.js').NeonaicMessage|string} turn.userMessage 本轮用户消息
 * @param {string} turn.assistantText 本轮 assistant 回复
 * @param {number} [turn.now] 时间戳（测试可注入）
 * @returns {boolean} 是否记录成功（功能关闭 / scope 无效 / 内容为空时返回 false）
 */
function recordTurn(scope, turn) {
  load();
  const cfg = resolveConfig();
  if (!cfg.enabled) return false;
  const kind = kindOfScope(scope);
  if (!kind) return false;

  const now = Number.isFinite(turn?.now) ? turn.now : Date.now();
  let userText = '';
  if (typeof turn?.userMessage === 'string') userText = turn.userMessage;
  else if (turn?.userMessage && typeof turn.userMessage.forEachFrag === 'function') {
    userText = neonaicAIMultimodal.renderTextOnly(turn.userMessage);
  } else if (turn?.userMessage != null) userText = parseString(turn.userMessage);
  userText = parseString(userText).trim();
  const assistantText = parseString(turn?.assistantText ?? '').trim();
  if (!userText && !assistantText) return false;

  const list = [...(_scopes.get(scope) ?? [])];
  if (userText) {
    list.push({
      ts: now,
      role: 'user',
      speaker: speakerNameOf(turn?.userId),
      text: userText,
    });
  }
  if (assistantText) {
    list.push({
      ts: now,
      role: 'assistant',
      speaker: '',
      text: assistantText,
    });
  }
  const window = cfg[kind];
  const trimmed = trimEntries(list, window, now);
  _scopes.set(scope, trimmed);
  _dirty.add(scope);
  ensureCloser();
  maybeScheduleSnapshot(cfg);
  return true;
}

/**
 * 同 scope 串行执行（不同 scope 互不阻塞）。
 * @template T
 * @param {string|null|undefined} scope
 * @param {() => Promise<T>|T} task
 * @returns {Promise<T>}
 */
function runExclusive(scope, task) {
  const key = scope || '';
  const prev = _queues.get(key) ?? Promise.resolve();
  const run = prev.then(() => task(), () => task());
  const settled = run.then(() => {}, () => {});
  _queues.set(key, settled);
  settled.then(() => {
    if (_queues.get(key) === settled) _queues.delete(key);
  });
  return run;
}

/** 供测试/诊断：读取内存中的原始 scope 列表 */
function listScopes() {
  load();
  return [..._scopes.keys()];
}

load();

export const neonaicConversationStore = Object.freeze({
  DIR,
  DEFAULT_WINDOW,
  TRIM_BATCH_RATIO,
  load,
  flushSync,
  resolveConfig,
  isEnabled,
  scopeOf,
  kindOfScope,
  fileOf,
  trimEntries,
  getHistory,
  getHistoryByScope,
  recordTurn,
  runExclusive,
  listScopes,
});
