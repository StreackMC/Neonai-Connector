/**
 * ai/promptPrefix.js — 本轮 user 前缀（背景块）的统一构建
 *
 * 在身份背景（userDirectory.renderBlock）之上，按场景叠加「用户长期记忆」：
 *   - 只有**私聊**（`privateExecutor === true`）且记忆开关打开时才查记忆；
 *   - 记忆短句直接接在「用户是 X」之后，并附一句「可用 neonaic:remember 更新」的 cue；
 *   - `speaker: null/false`（提示词优化等非对话轮次）恒返回空串；
 *   - 群聊不注入任何个人记忆（防泄漏），只保留身份/场景。
 */

import { neonaicUserMemory } from '#src/message/userMemory.js';
import { neonaicAICaller } from './caller.js';

/** 有记忆时附在背景句后的提示行 */
const MEMORY_CUE = '【关于对方】以上是已有记忆；如有变化，可用 neonaic:remember 更新。';

/**
 * 构建本轮 user 前缀。
 * @param {object} input
 * @param {string|object|null|undefined} input.speaker `askAI` 的 speaker 选项语义
 * @param {string|string[]|undefined} input.executor 执行者链
 * @param {boolean} [input.privateExecutor=false] 是否私聊上下文
 * @returns {string} 以 `\n\n` 结尾的背景块；无任何背景时返回空串
 */
function build({ speaker, executor, privateExecutor = false } = {}) {
  if (speaker === null || speaker === false) return '';
  const caller = Array.isArray(executor) ? executor : (executor == null ? [] : [executor]);
  const options = {};

  if (privateExecutor) {
    const cfg = neonaicUserMemory.resolveConfig();
    const code = caller[0];
    if (cfg.enabled && code) {
      const memories = neonaicUserMemory.renderForPrompt(code);
      if (memories.length) {
        options.memories = memories;
        options.memoryCue = MEMORY_CUE;
      }
    }
  }

  return neonaicAICaller.resolvePrefix(speaker, caller, options);
}

export const neonaicAIPromptPrefix = Object.freeze({
  MEMORY_CUE,
  build,
});
