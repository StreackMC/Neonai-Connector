/**
 * ai/memoryExtractor.js — 记忆自动抽取兜底（可选，默认关闭）
 *
 * 每 N 轮私聊（`ai.memory.autoExtract.enabled` 为 true 时）用便宜的 Profile 扫描当前会话窗口，
 * 让模型输出候选记忆（JSON 字符串数组），经 `userMemory.add(..., { source: 'auto' })`
 * 去重 / 清洗 / 配额校验后入库。抽取失败只记日志，不影响正常回复。
 *
 * 注意：抽取调用本身用 `speaker: null`、`conversation: false`，
 * 因此不会注入身份/记忆，也不会挂 `neonaic:remember` 或触发新的一轮。
 */

import { neonaicCommandInterface } from '#src/command/commandInterface.js';
import { getLogger } from '#src/logger/Logger.js';
import { neonaicConversationStore } from '#src/message/conversationStore.js';
import { neonaicUserMemory } from '#src/message/userMemory.js';
import { neonaicConfManager } from '#src/system/confManager.js';
import { parseString } from '#src/utils/chore.js';
import { neonaicAIAsk } from './ask.js';

/** 每个用户已累计的私聊轮数（内存态） @type {Map<string, number>} */
const _turnCounts = new Map();
/** 正在抽取中的用户 code，防止重叠触发 @type {Set<string>} */
const _running = new Set();

/**
 * 从模型输出里解析候选记忆数组。
 * @param {string} text
 * @param {number} [maxCandidates=2]
 * @returns {string[]}
 */
function parseCandidates(text, maxCandidates = 2) {
  const raw = parseString(text ?? '');
  const match = raw.match(/\[[\s\S]*\]/);
  if (!match) return [];
  let parsed;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((item) => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, Math.max(0, maxCandidates));
}

/** 选抽取用的 Profile 列表：优先 autoExtract.profile，留空沿用 ai.model2Optimize */
function resolveExtractProfiles(cfg) {
  if (Array.isArray(cfg.autoExtract.profile) && cfg.autoExtract.profile.length) {
    return cfg.autoExtract.profile;
  }
  const main = neonaicConfManager.getConfig(neonaicConfManager.CONFIG_PATHS.main);
  const list = main.getList('ai.model2Optimize', ['*']);
  return list.length ? list : ['*'];
}

/**
 * 立即执行一次抽取（不改变轮数计数）。
 * @param {object} input
 * @param {string} input.code 用户平台 code
 * @param {string} input.scope 会话 scope（dm:…）
 * @param {ReturnType<typeof neonaicUserMemory.resolveConfig>} [input.cfg]
 * @returns {Promise<{candidates: string[], added: string[]}>}
 */
async function extractCandidates({ code, scope, cfg }) {
  const config = cfg ?? neonaicUserMemory.resolveConfig();
  if (!config.enabled || !config.autoExtract.enabled) return { candidates: [], added: [] };
  if (!code || typeof scope !== 'string' || !scope.startsWith('dm:')) return { candidates: [], added: [] };

  const history = neonaicConversationStore.getHistoryByScope(scope);
  if (history.length < 2) return { candidates: [], added: [] };

  const existing = neonaicUserMemory.list(code).map((entry) => entry.text);
  const transcript = history
    .map((entry) => `${entry.role === 'assistant' ? '助手' : '用户'}：${entry.text}`)
    .join('\n')
    .slice(-4000);
  const prompt = [
    '请从以下私聊记录中提取值得长期保存的用户个人记忆（稳定的偏好、称呼、身份、长期目标、重要关系等）。',
    `只输出一个 JSON 字符串数组，最多 ${config.autoExtract.maxCandidates} 项；每项是一条简短陈述句（不超过 40 字，如「喜欢深烘咖啡」）。`,
    '不要输出任何解释文字；没有值得记住的新信息时输出 []。',
    `已有记忆（不要重复）：${existing.length ? existing.join('；') : '无'}`,
    '对话记录：',
    transcript,
  ].join('\n');

  const text = await neonaicAIAsk.askAI(prompt, {
    AIlist: resolveExtractProfiles(config),
    context: { executor: [neonaicCommandInterface.COMMAND_ENUMS.FROM_CONSOLE], privateExecutor: false },
    speaker: null,
    preprocessWilling: false,
    conversation: false,
    overridePrompt: '你是一个信息抽取助手。只按要求输出 JSON 数组，不要输出其它内容。',
  });

  const candidates = parseCandidates(text, config.autoExtract.maxCandidates);
  const added = [];
  for (const candidate of candidates) {
    try {
      const result = neonaicUserMemory.add(code, candidate, { source: 'auto' });
      if (!result.duplicate) added.push(result.entry.text);
    } catch (err) {
      getLogger().tool.debug(`[memory/autoExtract] 跳过候选「${candidate}」：${err?.message ?? err}`);
    }
  }
  return { candidates, added };
}

/**
 * 记录一轮私聊后调用：累计到每 N 轮时异步触发一次抽取（永不 reject）。
 * @param {{ code?: string, scope?: string|null }} input
 * @returns {Promise<{candidates: string[], added: string[]}|null>}
 */
async function afterPrivateTurn({ code, scope } = {}) {
  try {
    if (!code || typeof scope !== 'string' || !scope.startsWith('dm:')) return null;
    const cfg = neonaicUserMemory.resolveConfig();
    if (!cfg.enabled || !cfg.autoExtract.enabled) return null;

    const count = (_turnCounts.get(code) ?? 0) + 1;
    if (count < cfg.autoExtract.everyTurns) {
      _turnCounts.set(code, count);
      return null;
    }
    _turnCounts.set(code, 0);
    if (_running.has(code)) return null;
    _running.add(code);
    try {
      const result = await extractCandidates({ code, scope, cfg });
      if (result.added.length) {
        getLogger().tool.info(`[memory/autoExtract] 为 ${code} 自动补充 ${result.added.length} 条记忆`);
      }
      return result;
    } finally {
      _running.delete(code);
    }
  } catch (err) {
    getLogger().tool.debug(`[memory/autoExtract] 自动抽取失败（忽略）：${err?.message ?? err}`);
    return null;
  }
}

/** 清空轮数计数与运行标记（测试用） */
function resetState() {
  _turnCounts.clear();
  _running.clear();
}

export const neonaicAIMemoryExtractor = Object.freeze({
  parseCandidates,
  resolveExtractProfiles,
  extractCandidates,
  afterPrivateTurn,
  resetState,
});
