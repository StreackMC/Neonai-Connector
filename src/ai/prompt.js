/**
 * ai/prompt.js — 系统提示词加载与缓存
 *
 * 提示词文件位于 `config/prompts/<profile>.md`；按文件名缓存，进程生命周期内只读一次。
 */

import { readFileSync } from 'node:fs';

import { getLogger } from '#src/logger/Logger.js';
import { neonaicConfManager } from '#src/system/confManager.js';
import { neonaicFileSystem } from '#src/utils/io.js';
import { NeonaicIllegalStateError } from '#src/utils/NeonaicNewableError.js';

// ---- 提示词加载 ----

/**
 * 恒定的「记忆准则」：追加到 system 末尾（随提示词一起缓存，每轮字节不变）。
 * 管理员可在 `config/main.json` 用 `ai.memory.guideline` 覆写；`ai.memory.enabled=false` 时整段省略。
 */
const DEFAULT_MEMORY_GUIDELINE = '【记忆准则】当对方在私聊中透露值得长期记住的稳定信息（如偏好、称呼、身份、长期目标、重要关系等），'
  + '且会影响今后的交流时，请调用 neonaic:remember 记住它；一次一条、简洁陈述。'
  + '不要记录一次性的请求、临时状态、敏感隐私猜测或你无法确认的内容；已有记忆过时或变化时，可用 replaces 更新对应条目。'
  + '群聊中不要调用该工具。调用后无需向对方强调“我记住了”，自然继续对话即可。';

/** 文件提示词缓存 @type {Map<string, string>} */
const _promptCache = new Map();

/** 读取当前生效的记忆准则（未启用时返回空串） */
function resolveMemoryGuideline() {
  const conf = neonaicConfManager.getConfig(neonaicConfManager.CONFIG_PATHS.main);
  if (!conf.getBoolean('ai.memory.enabled', true)) return '';
  const custom = conf.getString('ai.memory.guideline', '').trim();
  return custom || DEFAULT_MEMORY_GUIDELINE;
}

function loadSystemPrompt(promptFilename) {
  if (_promptCache.has(promptFilename)) return _promptCache.get(promptFilename);
  let prompt;
  try {
    const path = neonaicFileSystem.resolveStrict('config/prompts', promptFilename);
    prompt = readFileSync(path, 'utf8').trim();
  } catch (e) {
    getLogger().tool.debug(`无法加载提示词 ${promptFilename}`, e);
    throw new NeonaicIllegalStateError(`无法加载提示词：${e?.message ?? '未知原因'}`, e);
  }
  const guideline = resolveMemoryGuideline();
  const fullPrompt = guideline ? `${prompt}\n\n${guideline}` : prompt;
  _promptCache.set(promptFilename, fullPrompt);
  return fullPrompt;
}

export const neonaicAIPrompt = {
  DEFAULT_MEMORY_GUIDELINE,
  loadSystemPrompt,
};
