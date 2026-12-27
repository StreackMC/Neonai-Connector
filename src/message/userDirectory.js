/**
 * userDirectory.js — 用户名录：内部代号 → 人类可读身份
 *
 * ── 为什么需要它 ──
 * 平台侧的标识对模型而言是纯噪声：QQ 给的是 `USR#<32位openid>`、`GRP#<32位openid>`，
 * 模型看到它只会当作随机字符串。而 `askAI` 手上的 `caller` 链全是这种代号。
 * 名录把「机器代号 ↔ 人话」这层翻译集中到一处，供 AI 工具/提示词按需取用。
 *
 * ── 为什么放内核（而不是各平台的 profile）──
 * 判据是「会不会留下『本体只在某拓展存在时才有意义』的东西」：
 *   - 名录本身是**通用概念**：任何平台都面临「内部代号 vs 人类可读名」，
 *     内核只认识「一个字符串 → 一段可读描述」的字典，**不认识任何平台的 ID 形态** ⇒ 放内核。
 *   - 「某个平台怎么拿到名字」是**平台特定**的：QQ 用 openid、Minecraft 用 UUID ⇒ 放拓展
 *     （qqbot 会在群消息里自动登记 `group_name`，那是免费的；发送者昵称 QQ 官方接口不提供）。
 *
 * ── 存储 ──
 * `config/saves/identities.json`（JSON5）。写入是低频操作（仅命令/显式设置时），
 * 平台侧的自动登记走内存态（`persist: false`），不会每条消息都写盘。
 */

import JSON5 from 'json5';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getLogger } from '#src/logger/Logger.js';
import { parseString } from '#src/utils/chore.js';
import { NeonaicIllegalArgumentError } from '#src/utils/NeonaicNewableError.js';
import { neonaicLifeCycleManager } from '#src/system/lifeCycleManager.js';

const ROOT_PATH = neonaicLifeCycleManager.ROOT_PATH;
const FILE = resolvePath(ROOT_PATH, 'config/saves/identities.json');

/** 去抖落盘的延迟（毫秒） */
const DEBOUNCE_MS = 10 * 1000;
/** 去抖落盘的最大攒批条数：攒够这么多直接写盘，不等定时器 */
const DEBOUNCE_MAX = 20;

/** 字段长度上限（防止用户可控文本过长污染上下文） */
const FIELD_MAX_LENGTH = Object.freeze({
  name: 20,
  callName: 20,
  pronoun: 40,
  note: 80,
});

/** 默认的 user 前缀指令句（产品语气，可在运行时以 options.instruction 覆写） */
const DEFAULT_PREFIX_INSTRUCTION = '请依赖上文的背景内容，解决下方需求。';

/**
 * 名录条目。
 * @typedef {object} DirectoryEntry
 * @property {string} name 可读名（必填）：昵称 / 群名
 * @property {string} [callName] 模型应当如何称呼该用户；缺省时使用 `name`
 * @property {string} [pronoun] 用户自己对称呼的性别偏好，自由文本（如 `'她'`）
 * @property {string} [note] 补充说明（如 `'群主'`）
 */

/** 内存态名录：code → 条目 @type {Map<string, DirectoryEntry>} */
const store = new Map();

/** 是否已尝试从磁盘加载过 */
let _loaded = false;
/** 去抖写盘定时器 @type {NodeJS.Timeout|null} */
let _saveTimer = null;
/** 尚未落盘的改动条数 */
let _dirtyCount = 0;
/** 是否已把 flush 注册为关闭步骤 */
let _closerRegistered = false;

// ---- 磁盘 ----

/** 从磁盘载入（只在首次调用 get/set/list 前自动执行一次） */
function load() {
  if (_loaded) return;
  _loaded = true;
  if (!existsSync(FILE)) return;
  try {
    const raw = JSON5.parse(readFileSync(FILE, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [code, entry] of Object.entries(raw)) {
        const normalized = normalizeEntry(entry);
        if (normalized) store.set(String(code), normalized);
      }
    }
  } catch (e) {
    // 文件损坏不应让 AI 链路崩掉：当作空名录继续，只留下告警
    getLogger().other.warn(`[directory] 无法解析 ${FILE}，已按空名录继续：${e?.message ?? e}`);
  }
}

/** 强制重新从磁盘载入（丢弃内存中的临时条目） */
function reload() {
  _loaded = false;
  store.clear();
  load();
}

/** 立即把内存态写回磁盘（原子写：临时文件 + rename） */
function writeNow() {
  const out = Object.fromEntries(store);
  // 与 permissionServer 一致：JSON.stringify 能正确转义孤立代理项与 U+2028/2029
  const json = JSON.stringify(out, null, 2)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  mkdirSync(dirname(FILE), { recursive: true });
  const tmp = `${FILE}.${process.pid}.tmp`;
  writeFileSync(tmp, `${json}\n`, 'utf8');
  renameSync(tmp, FILE);
}

/** 把内存态写回磁盘（同时取消尚未触发的去抖写盘） */
function save() {
  if (_saveTimer) {
    clearTimeout(_saveTimer);
    _saveTimer = null;
  }
  _dirtyCount = 0;
  writeNow();
}

/**
 * 立即落盘尚未写入的去抖改动。
 * @returns {boolean} 是否确实有改动被写出
 */
function flush() {
  if (!_saveTimer && _dirtyCount <= 0) return false;
  if (_saveTimer) {
    clearTimeout(_saveTimer);
    _saveTimer = null;
  }
  _dirtyCount = 0;
  writeNow();
  return true;
}

/**
 * 登记一次「稍后落盘」：攒批到阈值立即写，否则最多等 {@link DEBOUNCE_MS}。
 * 首次使用时把 {@link flush} 注册进生命周期关闭步骤，保证优雅退出不丢改动。
 */
function scheduleSave() {
  _dirtyCount += 1;
  if (_dirtyCount >= DEBOUNCE_MAX) {
    flush();
    return;
  }
  if (!_closerRegistered) {
    _closerRegistered = true;
    neonaicLifeCycleManager.registerCloser('user-directory', () => { flush(); });
  }
  if (_saveTimer) return;
  _saveTimer = setTimeout(() => {
    _saveTimer = null;
    flush();
  }, DEBOUNCE_MS);
  _saveTimer.unref?.();
}

// ---- 清洗 ----

/**
 * 清洗单行文本：控制符/换行折叠为空格，压缩连续空白，并限制长度。
 * @param {*} raw
 * @param {number} maxLength
 * @returns {string}
 */
function sanitizeField(raw, maxLength) {
  const text = (typeof raw === 'string' ? raw : (raw == null ? '' : parseString(raw)))
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!maxLength || text.length <= maxLength) return text;
  return text.slice(0, maxLength).trim();
}

// ---- 归一化与渲染 ----

/**
 * 归一化一个条目。字符串视为 `{ name }`；`name` 为空则视为无效。
 * 所有可读字段都会被清洗（去换行/控制符并限长），防止用户可控文本伪造轮次或注入指令。
 * @param {string|object|null|undefined} raw
 * @returns {DirectoryEntry|null}
 */
function normalizeEntry(raw) {
  if (typeof raw === 'string') {
    const name = sanitizeField(raw, FIELD_MAX_LENGTH.name);
    return name ? { name } : null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const name = sanitizeField(raw.name ?? '', FIELD_MAX_LENGTH.name);
  if (!name) return null;

  const entry = { name };
  const callName = sanitizeField(raw.callName ?? '', FIELD_MAX_LENGTH.callName);
  const pronoun = sanitizeField(raw.pronoun ?? '', FIELD_MAX_LENGTH.pronoun);
  const note = sanitizeField(raw.note ?? '', FIELD_MAX_LENGTH.note);
  if (callName) entry.callName = callName;
  if (pronoun) entry.pronoun = pronoun;
  if (note) entry.note = note;
  return entry;
}

/**
 * 渲染单条为「名（补充，补充）」。
 * @param {DirectoryEntry} entry
 * @returns {string}
 */
function renderEntry(entry) {
  if (!entry?.name) return '';
  const extras = [entry.pronoun, entry.note].filter(Boolean).join('，');
  return extras ? `${entry.name}（${extras}）` : entry.name;
}

/**
 * 归一化 code 入参为字符串数组。
 * @param {string|string[]|null|undefined} codes
 * @returns {string[]}
 */
function toCodeList(codes) {
  const arr = Array.isArray(codes) ? codes : (codes == null ? [] : [codes]);
  return arr.map((c) => parseString(c).trim()).filter(Boolean);
}

// ---- 查询 ----

/**
 * 取单条。
 * @param {string} code
 * @returns {DirectoryEntry|null}
 */
function get(code) {
  load();
  const key = parseString(code).trim();
  if (!key) return null;
  return store.get(key) ?? null;
}

/**
 * 列出全部（含内存态条目）。
 * @returns {Array<{ code: string, entry: DirectoryEntry }>}
 */
function list() {
  load();
  return [...store].map(([code, entry]) => ({ code, entry }));
}

/** 条目数量 @returns {number} */
function size() {
  load();
  return store.size;
}

// ---- 写入 ----

/**
 * 设置一条。
 * @param {string} code
 * @param {string|DirectoryEntry} info 可读描述；字符串等价于 `{ name }`
 * @param {object} [options]
 * @param {boolean|'debounce'} [options.persist=true] 落盘方式：
 *   `true` 立即写盘；`'debounce'` 去抖攒批落盘（平台自动登记用，最多 10 秒或 20 条flush 一次）；
 *   `false` 只留内存
 * @param {boolean} [options.overwrite=true] 已存在时是否覆盖。自动登记建议传 `false`，以免盖掉人工设置的名字
 * @returns {DirectoryEntry} 生效后的条目
 * @throws {NeonaicIllegalArgumentError} code 为空，或 info 无法归一化出 name
 */
function set(code, info, options = {}) {
  const { persist = true, overwrite = true } = options;
  const key = parseString(code).trim();
  if (!key) throw new NeonaicIllegalArgumentError('用户名录的 code 不能为空');

  load();
  if (!overwrite && store.has(key)) return store.get(key);

  const entry = normalizeEntry(info);
  if (!entry) throw new NeonaicIllegalArgumentError(`用户名录条目缺少可读名（name）：${JSON.stringify(info)}`);

  store.set(key, entry);
  if (persist === 'debounce') scheduleSave();
  else if (persist) save();
  return entry;
}

/**
 * 删除一条。
 * @param {string} code
 * @param {object} [options]
 * @param {boolean|'debounce'} [options.persist=true] 落盘方式，语义同 {@link set}
 * @returns {boolean} 是否确实删除了
 */
function remove(code, options = {}) {
  const { persist = true } = options;
  load();
  const key = parseString(code).trim();
  if (!key || !store.delete(key)) return false;
  if (persist === 'debounce') scheduleSave();
  else if (persist) save();
  return true;
}

// ---- 渲染 ----

/**
 * 由「说话者条目 + 场景 code 链」渲染成完整句子。
 * @param {DirectoryEntry|null} selfEntry 说话者条目；为 null 时只渲染场景
 * @param {string|string[]|null} [contextCodes] 场景 code（如群），查不到的一律丢弃
 * @returns {string} 无可读信息时返回空串
 */
function composeSentence(selfEntry, contextCodes) {
  const parts = [];
  if (selfEntry) parts.push(`当前与你对话的人：${renderEntry(selfEntry)}`);

  const contexts = toCodeList(contextCodes)
    .map((code) => get(code))
    .filter(Boolean)
    .map((entry) => renderEntry(entry));
  if (contexts.length) parts.push(`所在场景：${contexts.join('、')}`);

  return parts.length ? `${parts.join('；')}。` : '';
}

/**
 * 由 code 链渲染：第一个 code 视为说话者，其余视为场景。
 * @apiNote 查不到的 code **一律丢弃** —— 绝不把原始代号透给模型，否则本模块就白做了。
 * @param {string|string[]|null|undefined} codes
 * @returns {string} 无可读信息时返回空串
 */
function describe(codes) {
  const list_ = toCodeList(codes);
  if (!list_.length) return '';
  return composeSentence(get(list_[0]), list_.slice(1));
}

/**
 * 结构化解析 code 链：第一个 code 视为说话者，其余视为场景；未登记的一律丢弃。
 * @param {string|string[]|null|undefined} codes
 * @returns {{speaker: {code: string, entry: DirectoryEntry}|null, scenes: Array<{code: string, entry: DirectoryEntry}>}}
 */
function resolve(codes) {
  const codes_ = toCodeList(codes);
  const speakerCode = codes_[0] ?? null;
  const speakerEntry = speakerCode ? get(speakerCode) : null;
  const scenes = [];
  for (const code of codes_.slice(1)) {
    const entry = get(code);
    if (entry) scenes.push({ code, entry });
  }
  return {
    speaker: speakerEntry ? { code: speakerCode, entry: speakerEntry } : null,
    scenes,
  };
}

/**
 * 渲染本轮 user 前缀（背景块）。
 *
 * 形如：
 * ```
 * 用户是小明，喜欢深烘咖啡。
 * 请依赖上文的背景内容，解决下方需求。请称呼用户为「明明」，用户偏好「她」。
 *
 * ```
 * 返回值以 `\n\n` 结尾，可直接拼到本轮正文之前；无任何身份信息（且无 extraFacts）时返回空串（零前缀）。
 *
 * @param {string|string[]|{speaker: (object|null), scenes: Array<object>}|null|undefined} input code 链或 {@link resolve} 的结果
 * @param {object} [options]
 * @param {string[]} [options.memories] 接在「用户是 X」之后的记忆短句（仅说话者存在时生效）
 * @param {string} [options.memoryCue] 背景句后的提示行（如记忆 cue）
 * @param {string[]} [options.extraFacts] 额外背景事实（用于平台自行解析好的文本身份）
 * @param {string} [options.instruction] 覆写固定的指令句
 * @returns {string}
 */
function renderBlock(input, options = {}) {
  const resolved = input && typeof input === 'object' && !Array.isArray(input)
    && Object.prototype.hasOwnProperty.call(input, 'speaker')
    ? input
    : resolve(input);
  const speaker = resolved?.speaker?.entry ?? null;
  const scenes = Array.isArray(resolved?.scenes) ? resolved.scenes.filter((item) => item?.entry) : [];

  /** @type {string[]} */
  const facts = [];
  if (speaker) {
    facts.push(`用户是${speaker.name}`);
    for (const memory of (Array.isArray(options.memories) ? options.memories : [])) {
      const line = sanitizeField(memory, 80);
      if (line) facts.push(line);
    }
  }
  for (const fact of (Array.isArray(options.extraFacts) ? options.extraFacts : [])) {
    const line = sanitizeField(fact, 120);
    if (line) facts.push(line);
  }
  if (scenes.length) {
    facts.push(`所在场景：${scenes.map((item) => renderEntry(item.entry)).join('、')}`);
  }
  if (!facts.length) return '';

  const lines = [`${facts.join('，')}。`];
  if (options.memoryCue) {
    const cue = sanitizeField(options.memoryCue, 200);
    if (cue) lines.push(cue);
  }

  let instruction = options.instruction === undefined
    ? DEFAULT_PREFIX_INSTRUCTION
    : sanitizeField(options.instruction, 200);
  if (instruction && !/[。！？.!?]$/.test(instruction)) instruction += '。';
  if (speaker) {
    const callName = speaker.callName || speaker.name;
    const address = speaker.pronoun
      ? `请称呼用户为「${callName}」，用户偏好「${speaker.pronoun}」。`
      : `请称呼用户为「${callName}」。`;
    instruction = instruction ? `${instruction}${address}` : address;
  }
  if (instruction) lines.push(instruction);
  return `${lines.join('\n')}\n\n`;
}

export const neonaicUserDirectory = Object.freeze({
  FILE,
  FIELD_MAX_LENGTH,
  DEFAULT_PREFIX_INSTRUCTION,
  DEBOUNCE_MS,
  DEBOUNCE_MAX,
  load,
  reload,
  save,
  flush,
  get,
  list,
  size,
  set,
  remove,
  normalizeEntry,
  renderEntry,
  composeSentence,
  describe,
  resolve,
  renderBlock,
  sanitizeField,
});
