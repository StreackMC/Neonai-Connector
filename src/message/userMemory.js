/**
 * userMemory.js — 用户长期记忆存储
 *
 * 键 = 平台 code（与 permissions.json 同键，不引入 uid），条目：
 *   `{ id, text, createdAt, updatedAt, source }`
 *
 * 存储于 `config/saves/memories.json`（原子写：临时文件 + rename）。
 * 写入一律先清洗：折叠换行/控制符、压缩空白、限制单条 ≤ 80 字，
 * 防止用户可控文本在拼进 prompt 时伪造新一轮或注入指令。
 * 批量替换（LLM 压缩整理）前会把旧条目归档到 `config/saves/memories.archive.json`（每用户保留最近 5 份）。
 *
 * 只负责「存 / 取 / 清洗 / 配额 / 渲染素材」；工具（`neonaic:remember`）、
 * 命令（`memory ...`）、压缩器与提示词拼接分别在各自的模块里消费本模块。
 */

import JSON5 from 'json5';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve as resolvePath } from 'node:path';

import { getLogger } from '#src/logger/Logger.js';
import { neonaicConfManager } from '#src/system/confManager.js';
import { neonaicLifeCycleManager } from '#src/system/lifeCycleManager.js';
import { parseString } from '#src/utils/chore.js';
import { NeonaicIllegalArgumentError } from '#src/utils/NeonaicNewableError.js';

const ROOT_PATH = neonaicLifeCycleManager.ROOT_PATH;
const FILE = resolvePath(ROOT_PATH, 'config/saves/memories.json');
/** 批量替换前的旧条目归档文件 */
const ARCHIVE_FILE = resolvePath(ROOT_PATH, 'config/saves/memories.archive.json');
/** 每个用户最多保留的历史归档份数 */
const MAX_ARCHIVE_SNAPSHOTS = 5;

/** 单条记忆最大字数（按 Unicode 码点计） */
const MAX_TEXT_LENGTH = 80;
/** 允许的来源（compressed = 经 LLM 压缩整理后重写的条目） */
const SOURCES = Object.freeze(['ai', 'command', 'auto', 'compressed']);

/**
 * 记忆条目。
 * @typedef {object} NeonaicTMemoryEntry
 * @property {string} id 短 id（8 位十六进制）
 * @property {string} text 清洗后的记忆正文（≤ 80 字）
 * @property {number} createdAt 创建时间戳（毫秒）
 * @property {number} updatedAt 最近更新时间戳（毫秒）
 * @property {'ai'|'command'|'auto'|'compressed'} source 写入来源
 */

/** code → 条目数组 @type {Map<string, NeonaicTMemoryEntry[]>} */
const _store = new Map();
/** 是否已从磁盘加载 */
let _loaded = false;

// ---- 配置 ----

/**
 * 读取记忆相关配置。
 * `ai.memory.enabled=false` 时关闭记忆（不注入、不注册工具、不追加准则）。
 * @returns {{enabled:boolean, maxEntries:number, maxPerPrompt:number, maxPromptTokens:number, guideline:string, autoExtract:{enabled:boolean, everyTurns:number, profile:string[], maxCandidates:number}, compress:{enabled:boolean, targetEntries:number, profile:string[]}}}
 */
function resolveConfig() {
  const conf = neonaicConfManager.getConfig(neonaicConfManager.CONFIG_PATHS.main);
  const maxEntries = Math.max(1, conf.getInt('ai.memory.maxEntries', 20));
  const rawCompressTarget = conf.getInt('ai.memory.compress.targetEntries', 0);
  const compressTarget = rawCompressTarget > 0
    ? rawCompressTarget
    : Math.max(1, Math.floor(maxEntries / 2));
  return {
    enabled: conf.getBoolean('ai.memory.enabled', true),
    maxEntries,
    maxPerPrompt: Math.max(1, conf.getInt('ai.memory.maxPerPrompt', 5)),
    maxPromptTokens: Math.max(1, conf.getInt('ai.memory.maxPromptTokens', 150)),
    guideline: conf.getString('ai.memory.guideline', ''),
    autoExtract: {
      enabled: conf.getBoolean('ai.memory.autoExtract.enabled', false),
      everyTurns: Math.max(1, conf.getInt('ai.memory.autoExtract.everyTurns', 6)),
      profile: conf.getList('ai.memory.autoExtract.profile', []),
      maxCandidates: Math.max(1, conf.getInt('ai.memory.autoExtract.maxCandidates', 2)),
    },
    compress: {
      enabled: conf.getBoolean('ai.memory.compress.enabled', true),
      // 目标条数不会超过 maxEntries - 1（至少要腾出 1 个位置）
      targetEntries: Math.max(0, Math.min(compressTarget, maxEntries - 1)),
      profile: conf.getList('ai.memory.compress.profile', []),
    },
  };
}

/** 记忆功能总开关 */
function isEnabled() {
  return resolveConfig().enabled;
}

// ---- 磁盘 ----

/**
 * 归一化单个条目（加载时也用）；非法项返回 null。
 * @param {*} raw
 * @returns {NeonaicTMemoryEntry|null}
 */
function normalizeStoredEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = parseString(raw.id ?? '').trim();
  const text = sanitizeText(raw.text ?? '');
  if (!id || !text) return null;
  const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now();
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : createdAt;
  const source = SOURCES.includes(raw.source) ? raw.source : 'command';
  return { id, text: truncateText(text), createdAt, updatedAt, source };
}

/** 从磁盘载入（首次访问时自动执行一次）；文件损坏时按空库继续并告警 */
function load() {
  if (_loaded) return;
  _loaded = true;
  if (!existsSync(FILE)) return;
  try {
    const raw = JSON5.parse(readFileSync(FILE, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    for (const [code, entries] of Object.entries(raw)) {
      if (!Array.isArray(entries)) continue;
      const list = entries.map(normalizeStoredEntry).filter(Boolean);
      if (list.length) _store.set(String(code), list);
    }
  } catch (e) {
    getLogger().other.warn(`[memory] 无法解析 ${FILE}，已按空记忆继续：${e?.message ?? e}`);
  }
}

/** 原子写回磁盘（临时文件 + rename） */
function save() {
  const out = Object.fromEntries(_store);
  const json = JSON.stringify(out, null, 2)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  mkdirSync(dirname(FILE), { recursive: true });
  const tmp = `${FILE}.${process.pid}.tmp`;
  writeFileSync(tmp, `${json}\n`, 'utf8');
  renameSync(tmp, FILE);
}

/** 强制重新加载（丢弃内存态） */
function reload() {
  _loaded = false;
  _store.clear();
  load();
}

// ---- 归档（批量替换前留底） ----

/**
 * 读取归档文件；文件不存在或损坏时返回空对象。
 * @returns {Record<string, Array<{ts:number, reason:string, entries:NeonaicTMemoryEntry[]}>>}
 */
function readArchive() {
  if (!existsSync(ARCHIVE_FILE)) return {};
  try {
    const raw = JSON5.parse(readFileSync(ARCHIVE_FILE, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch (e) {
    getLogger().other.warn(`[memory] 无法解析归档 ${ARCHIVE_FILE}，已忽略旧归档：${e?.message ?? e}`);
    return {};
  }
}

/** 原子写 JSON5 文件（临时文件 + rename） */
function writeAtomicJson(file, data, pretty = true) {
  const json = (pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data))
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${json}\n`, 'utf8');
  renameSync(tmp, file);
}

/**
 * 把某用户当前的条目快照写入归档（每用户仅保留最近 MAX_ARCHIVE_SNAPSHOTS 份）。
 * 写归档失败会抛出，调用方据此中止有损替换。
 * @param {string} code
 * @param {NeonaicTMemoryEntry[]} entries
 * @param {string} reason
 * @param {number} [now]
 */
function saveArchiveSnapshot(code, entries, reason, now = Date.now()) {
  if (!entries.length) return;
  const archive = readArchive();
  const snapshots = Array.isArray(archive[code]) ? [...archive[code]] : [];
  snapshots.push({
    ts: now,
    reason: parseString(reason || 'replaceAll'),
    entries: entries.map(cloneEntry),
  });
  archive[code] = snapshots.slice(-MAX_ARCHIVE_SNAPSHOTS);
  writeAtomicJson(ARCHIVE_FILE, archive);
}

// ---- 清洗与校验 ----

/**
 * 清洗记忆文本：换行/控制符折叠为空格，压缩连续空白，去除首尾空白。
 * @param {*} raw
 * @returns {string}
 */
function sanitizeText(raw) {
  return (typeof raw === 'string' ? raw : (raw == null ? '' : parseString(raw)))
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 按 Unicode 码点截断到上限（避免切坏代理对）。
 * @param {string} text
 * @param {number} [max=MAX_TEXT_LENGTH]
 * @returns {string}
 */
function truncateText(text, max = MAX_TEXT_LENGTH) {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join('').trim();
}

/** 规范化 code；为空抛错 */
function requireCode(code) {
  const key = typeof code === 'string' ? code.trim() : parseString(code ?? '').trim();
  if (!key || key === 'undefined' || key === 'null') {
    throw new NeonaicIllegalArgumentError('记忆需要有效的用户 code');
  }
  return key;
}

/** 规范化并校验记忆文本：空则抛错；超长截断到 80 字 */
function normalizeText(raw) {
  const text = sanitizeText(raw);
  if (!text) throw new NeonaicIllegalArgumentError('记忆内容不能为空');
  return truncateText(text);
}

/** 规范化 source */
function normalizeSource(source, fallback = 'command') {
  return SOURCES.includes(source) ? source : fallback;
}

/** 生成唯一短 id */
function newId(existing) {
  for (let i = 0; i < 8; i++) {
    const id = randomBytes(4).toString('hex');
    if (!existing.some((entry) => entry.id === id)) return id;
  }
  return `${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;
}

/** 返回条目的浅拷贝，避免调用方改到内存态 */
function cloneEntry(entry) {
  return { ...entry };
}

// ---- 查询 ----

/**
 * 列出某用户全部记忆（副本）。
 * @param {string} code
 * @returns {NeonaicTMemoryEntry[]}
 */
function list(code) {
  load();
  const key = typeof code === 'string' ? code.trim() : '';
  if (!key) return [];
  return (_store.get(key) ?? []).map(cloneEntry);
}

/**
 * 按 id 取单条。
 * @param {string} code
 * @param {string} id
 * @returns {NeonaicTMemoryEntry|null}
 */
function get(code, id) {
  load();
  const key = typeof code === 'string' ? code.trim() : '';
  const target = parseString(id ?? '').trim();
  if (!key || !target) return null;
  const entry = (_store.get(key) ?? []).find((item) => item.id === target);
  return entry ? cloneEntry(entry) : null;
}

// ---- 写入 ----

/**
 * 新增一条记忆。
 * - 相同文本不会重复写入（返回 `duplicate: true`）；
 * - `replaces` 指定 id 时改为替换该条（保持 id 与 createdAt，更新 text/updatedAt/source）；
 * - 超过每用户配额时抛出可读错误。
 *
 * @param {string} code
 * @param {string} rawText
 * @param {object} [options]
 * @param {'ai'|'command'|'auto'} [options.source='command']
 * @param {string} [options.replaces] 要替换的已有记忆 id
 * @param {number} [options.now] 时间戳（测试可注入）
 * @returns {{entry: NeonaicTMemoryEntry, duplicate: boolean, replaced: boolean}}
 * @throws {NeonaicIllegalArgumentError} code/文本无效、replaces 不存在、配额已满、替换后与其它记忆重复
 */
function add(code, rawText, options = {}) {
  load();
  const key = requireCode(code);
  const text = normalizeText(rawText);
  const source = normalizeSource(options.source, 'command');
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const cfg = resolveConfig();
  const entries = [...(_store.get(key) ?? [])];

  const replaces = parseString(options.replaces ?? '').trim();
  if (replaces) {
    const index = entries.findIndex((entry) => entry.id === replaces);
    if (index < 0) throw new NeonaicIllegalArgumentError(`未找到要替换的记忆（id: ${replaces}）`);
    const conflict = entries.find((entry, i) => i !== index && entry.text === text);
    if (conflict) throw new NeonaicIllegalArgumentError(`已有相同的记忆（id: ${conflict.id}），无需重复记录`);
    const target = entries[index];
    const updated = { ...target, text, updatedAt: now, source };
    entries[index] = updated;
    _store.set(key, entries);
    save();
    return { entry: cloneEntry(updated), duplicate: false, replaced: true };
  }

  const existing = entries.find((entry) => entry.text === text);
  if (existing) return { entry: cloneEntry(existing), duplicate: true, replaced: false };

  if (entries.length >= cfg.maxEntries) {
    throw new NeonaicIllegalArgumentError(
      `记忆数量已达上限（${cfg.maxEntries} 条），请先删除或替换旧记忆（可用 memory list / memory del <id> / memory compact）。`,
    );
  }

  const entry = {
    id: newId(entries),
    text,
    createdAt: now,
    updatedAt: now,
    source,
  };
  entries.push(entry);
  _store.set(key, entries);
  save();
  return { entry: cloneEntry(entry), duplicate: false, replaced: false };
}

/**
 * 修改某条记忆的文本（保持 id 与 createdAt，更新 updatedAt/source）。
 * @param {string} code
 * @param {string} id
 * @param {string} rawText
 * @param {object} [options]
 * @param {'ai'|'command'|'auto'} [options.source='command']
 * @param {number} [options.now]
 * @returns {NeonaicTMemoryEntry}
 * @throws {NeonaicIllegalArgumentError} 找不到该条 / 文本无效 / 与其它条重复
 */
function edit(code, id, rawText, options = {}) {
  load();
  const key = requireCode(code);
  const targetId = parseString(id ?? '').trim();
  if (!targetId) throw new NeonaicIllegalArgumentError('需要指定记忆 id');
  const text = normalizeText(rawText);
  const source = normalizeSource(options.source, 'command');
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const entries = [...(_store.get(key) ?? [])];
  const index = entries.findIndex((entry) => entry.id === targetId);
  if (index < 0) throw new NeonaicIllegalArgumentError(`未找到记忆（id: ${targetId}）`);
  const conflict = entries.find((entry, i) => i !== index && entry.text === text);
  if (conflict) throw new NeonaicIllegalArgumentError(`已有相同的记忆（id: ${conflict.id}），无需重复记录`);
  const updated = { ...entries[index], text, updatedAt: now, source };
  entries[index] = updated;
  _store.set(key, entries);
  save();
  return cloneEntry(updated);
}

/**
 * 用一组新文本整体替换某用户的全部记忆（供 LLM 压缩整理使用）。
 * 先清洗 / 截断 / 精确去重；替换前把旧条目快照写入归档文件以便回溯。
 *
 * @param {string} code
 * @param {string[]} rawTexts 新记忆文本数组（顺序即新顺序）
 * @param {object} [options]
 * @param {'ai'|'command'|'auto'|'compressed'} [options.source='compressed'] 新条目来源
 * @param {string} [options.reason='replaceAll'] 归档里记录的原因
 * @param {boolean} [options.archive=true] 是否把旧条目写入归档
 * @param {number} [options.now] 时间戳（测试可注入）
 * @returns {{entries: NeonaicTMemoryEntry[], before: number, after: number}}
 * @throws {NeonaicIllegalArgumentError} code 无效 / 新文本为空数组或清洗后全空
 */
function replaceAll(code, rawTexts, options = {}) {
  load();
  const key = requireCode(code);
  if (!Array.isArray(rawTexts)) throw new NeonaicIllegalArgumentError('记忆整理结果必须是字符串数组');
  const seen = new Set();
  const texts = [];
  for (const raw of rawTexts) {
    const clipped = truncateText(sanitizeText(raw));
    if (!clipped || seen.has(clipped)) continue;
    seen.add(clipped);
    texts.push(clipped);
  }
  if (!texts.length) throw new NeonaicIllegalArgumentError('整理后的记忆不能为空');

  const source = normalizeSource(options.source, 'compressed');
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const prev = _store.get(key) ?? [];
  if (options.archive !== false && prev.length) {
    saveArchiveSnapshot(key, prev, options.reason ?? 'replaceAll', now);
  }

  const entries = [];
  for (const text of texts) {
    entries.push({
      id: newId([...prev, ...entries]),
      text,
      createdAt: now,
      updatedAt: now,
      source,
    });
  }
  _store.set(key, entries);
  save();
  return { entries: entries.map(cloneEntry), before: prev.length, after: entries.length };
}

/**
 * 删除单条记忆。
 * @param {string} code
 * @param {string} id
 * @returns {boolean} 是否确实删除了
 */
function remove(code, id) {
  load();
  const key = typeof code === 'string' ? code.trim() : '';
  const targetId = parseString(id ?? '').trim();
  if (!key || !targetId) return false;
  const entries = _store.get(key);
  if (!entries) return false;
  const index = entries.findIndex((entry) => entry.id === targetId);
  if (index < 0) return false;
  const next = entries.filter((_, i) => i !== index);
  if (next.length) _store.set(key, next);
  else _store.delete(key);
  save();
  return true;
}

/**
 * 清空某用户全部记忆。
 * @param {string} code
 * @returns {number} 删除的条数
 */
function clear(code) {
  load();
  const key = typeof code === 'string' ? code.trim() : '';
  if (!key) return 0;
  const entries = _store.get(key);
  if (!entries || !entries.length) return 0;
  _store.delete(key);
  save();
  return entries.length;
}

// ---- Prompt 渲染素材 ----

/**
 * 粗略估算文本 token 数（CJK 字符约 1 token/字，其余约 4 字符/token）。
 * @param {string} text
 * @returns {number}
 */
function estimateTokens(text) {
  let tokens = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const isCjk = (code >= 0x2E80 && code <= 0x9FFF)
      || (code >= 0xF900 && code <= 0xFAFF)
      || (code >= 0xFF00 && code <= 0xFFEF)
      || (code >= 0x3000 && code <= 0x303F);
    tokens += isCjk ? 1 : 0.25;
  }
  return Math.ceil(tokens);
}

/**
 * 选出要注入本轮 prompt 的记忆短句（最新优先，受条数与估算 token 上限约束）。
 * @param {string} code
 * @param {object} [options]
 * @param {number} [options.maxEntries] 覆写 `ai.memory.maxPerPrompt`
 * @param {number} [options.maxTokens] 覆写 `ai.memory.maxPromptTokens`
 * @returns {string[]} 按创建顺序（旧 → 新）排列的记忆短句
 */
function renderForPrompt(code, options = {}) {
  const cfg = resolveConfig();
  if (!cfg.enabled) return [];
  const maxEntries = Number.isFinite(options.maxEntries) ? options.maxEntries : cfg.maxPerPrompt;
  const maxTokens = Number.isFinite(options.maxTokens) ? options.maxTokens : cfg.maxPromptTokens;
  const entries = list(code);
  if (!entries.length) return [];

  const picked = [];
  let tokens = 0;
  for (let i = entries.length - 1; i >= 0 && picked.length < maxEntries; i--) {
    const cost = estimateTokens(entries[i].text);
    if (picked.length > 0 && tokens + cost > maxTokens) break;
    if (picked.length === 0 && cost > maxTokens) {
      // 单条就超预算：仍保留最新一条（它是当前最相关的记忆）
      picked.push(entries[i]);
      break;
    }
    picked.push(entries[i]);
    tokens += cost;
  }
  return picked.reverse().map((entry) => entry.text);
}

load();

export const neonaicUserMemory = Object.freeze({
  FILE,
  ARCHIVE_FILE,
  MAX_TEXT_LENGTH,
  SOURCES,
  resolveConfig,
  isEnabled,
  load,
  reload,
  save,
  saveArchiveSnapshot,
  sanitizeText,
  truncateText,
  normalizeText,
  list,
  get,
  add,
  edit,
  replaceAll,
  remove,
  clear,
  estimateTokens,
  renderForPrompt,
});
