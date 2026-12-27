/**
 * ai/ask.js — 对外主入口 `askAI`
 *
 * 只做编排：选 Profile（AIlist）、按需优化提示词、逐个尝试并汇总失败原因。
 * 具体一次请求怎么发在 `callProvider.js`，消息怎么构建在 `multimodal.js`。
 */

import z from 'zod';

import { getLogger } from '#src/logger/Logger.js';
import { neonaicConversationStore } from '#src/message/conversationStore.js';
import { NeonaicMessage } from '#src/message/messageFragment.js';
import { neonaicUserMemory } from '#src/message/userMemory.js';
import { neonaicConfManager } from '#src/system/confManager.js';
import { neonaicChore, parseString } from '#src/utils/chore.js';
import { NeonaicIllegalArgumentError, NeonaicIllegalStateError, NeonaicNetworkError } from '#src/utils/NeonaicNewableError.js';
import { neonaicAICallProvider } from './callProvider.js';
import { neonaicAICaller } from './caller.js';
import { neonaicAIMultimodal } from './multimodal.js';
import { neonaicAIPromptPrefix } from './promptPrefix.js';
import { neonaicAIRememberTool } from './rememberTool.js';
import { neonaicAIToolPattern } from './toolPattern.js';

/**
 * 解析身份投递方式（`config/main.json` 的 `ai.speakerDelivery`）。
 * - `prompt`（默认）：拼进本轮 user 开头，模型不用调工具也知道
 * - `tool`：旧行为，挂临时工具 `neonaic:speaker`（逃生口）
 * - `off`：完全不投递身份
 * @returns {'prompt'|'tool'|'off'}
 */
function resolveSpeakerDelivery() {
  const raw = parseString(
    neonaicConfManager.getConfig(neonaicConfManager.CONFIG_PATHS.main).getString('ai.speakerDelivery', 'prompt'),
  ).trim().toLowerCase();
  if (raw === 'prompt' || raw === 'tool' || raw === 'off') return raw;
  getLogger().tool.warn(`[ai] 未知的 ai.speakerDelivery "${raw}"，已回退为 prompt`);
  return 'prompt';
}

/**
 * @param {string|NeonaicMessage|NeonaicMessageFragment|NeonaicMessageFragment[]|string[]} userMessage 用户传入消息或输入提示词
 * @param {object} options 选项
 * @param {string|string[]} [options.AIlist] 允许的 AI Profile 列表：`"*"` 全部、`"!name"` 排除（排除优先）
 * @param {NeonaicCommandContext|{executor?: string|string[], privateExecutor?: boolean}} [options.context] 本轮命令上下文；与 `caller` 互斥
 * @param {string|string[]|null|undefined} [options.caller] 调用者标识（执行者链），用于封禁检查与身份解析
 * @deprecated `options.caller` 已弃用，请改用 `options.context`；仅在未提供 `context` 时作为兼容垫片，`privateExecutor` 固定为 false
 * @param {string|object|null} [options.speaker] 向模型描述「当前对话者是谁」的方式，见 {@link resolveSpeaker} / {@link resolvePrefix}
 * @param {boolean} [options.preprocessWilling] 是否接受优化提示词，是否生效取决于用户配置
 * @param {boolean} [options.conversation=false] 是否带入会话上下文（历史多轮 messages）。
 *   默认关闭：`ai profile test` 等管理调用不受污染；只有 `resolveReply` 的 AI 分支会显式开启
 * @param {import('./toolRegistry.js').NeonaicTAIToolDef[]|import('./toolRegistry.js').NeonaicTAIToolDef} [options.overrideAITool] 要叠加的 AI 工具，将临时覆写已有 AI 工具
 * @param {String} [options.overridePrompt] 存在此字符串将覆写 AI Profile 的提示词
 * @returns {Promise<string>|string} AI 回复文本
 * @throws {NeonaicIllegalStateError} 无权访问
 * @throws {NeonaicIllegalArgumentError} 参数互斥 / 无可用 Profile / 所有 Profile 请求失败
 */
async function askAI(userMessage, options) {
  const rawOptions = options ?? {};
  if (rawOptions.caller != null && rawOptions.context != null) {
    throw new NeonaicIllegalArgumentError('options.caller 与 options.context 互斥，只能提供其中一个');
  }
  if (rawOptions.caller != null) neonaicAICaller.warnCallerDeprecatedOnce();

  // 初始化配置
  const conf = neonaicChore.joinObject({
    AIlist: ['*'],
    speaker: undefined,
    preprocessWilling: false,
    conversation: false,
    overrideAITool: [],
    overridePrompt: undefined,
  }, rawOptions);
  // context 优先；只给 caller 时用兼容垫片（privateExecutor 缺省 false）
  const ctx = neonaicAICaller.toCommandContext(rawOptions.context ?? { executor: rawOptions.caller ?? [] });
  if (neonaicAICaller.isAIBanned(ctx.executor).banned) throw new NeonaicIllegalStateError('对“智能回复”的访问被拒绝');

  // 对 AIlist 做标准化处理：字符串 → 数组，去除空值，trim
  if (!Array.isArray(conf.AIlist)) conf.AIlist = [conf.AIlist];
  conf.AIlist = conf.AIlist.map((v) => (typeof v === 'string' ? v.trim() : parseString(v, false).trim()));

  // 覆写工具只保证是数组；内容的归一化（含字符规整、剔除无效项）统一由 callProvider 负责，
  // 避免这里和 callProvider 各写一套规整规则、日后漂移。
  if (!Array.isArray(conf.overrideAITool)) conf.overrideAITool = [conf.overrideAITool];

  // 身份投递（config/main.json → ai.speakerDelivery，默认 prompt）：
  //   - prompt：渲染成背景块拼在本轮 user 最前（不动 system，prompt 缓存前缀稳定）；
  //   - tool：旧行为，挂临时工具 neonaic:speaker，模型按需调用；
  //   - off：不投递身份。
  // `speaker: null` 表示明确不投递（提示词优化等非对话轮次），三种模式下都生效。
  const delivery = resolveSpeakerDelivery();
  let speakerPrefix = '';
  if (delivery === 'prompt') {
    speakerPrefix = neonaicAIPromptPrefix.build({
      speaker: conf.speaker,
      executor: ctx.executor,
      privateExecutor: ctx.privateExecutor,
    });
  } else if (delivery === 'tool') {
    const speakerText = neonaicAICaller.resolveSpeaker(conf.speaker, ctx.executor);
    if (speakerText) {
      conf.overrideAITool.push({
        namespace: 'neonaic',
        name: 'speaker',
        description: '查询当前与你对话的人是谁。'
          + '返回本地名录中登记的可读身份（昵称、称呼偏好等）；名录未登记时会如实说明。',
        inputSchema: z.object({}),
        execute: async () => speakerText,
      });
    }
  }

  // 长期记忆写入工具：私聊 + 记忆启用 + 非「不投递身份」轮次时强制注入
  // （走 overrideAITool，不吃 provider.tools 白名单；群聊不注入）。
  if (conf.speaker !== null && conf.speaker !== false && ctx.privateExecutor && neonaicUserMemory.isEnabled()) {
    conf.overrideAITool.push(neonaicAIRememberTool.createRememberTool());
  }

  // 搜索可用的 AI Profile
  // AIlist 与 tools 共用同一套模式规则：'*' 全选、'!name' 排除（排除优先）、'!*' 全排除。
  // 刻意启用严格模式：只写排除项会被判为配置错误，而不是静默选出一个空集。
  const allProfiles = neonaicConfManager.getConfig(neonaicConfManager.CONFIG_PATHS.secret).getList('oai');
  const allProfileNames = allProfiles
    .map((p) => p?.name)
    .filter((n) => typeof n === 'string' && n);
  const chosen = new Set(neonaicAIToolPattern.resolvePatternList(conf.AIlist, allProfileNames, {
    requireInclusion: true,
    label: 'AIlist',
  }));

  // available: false 是独立的可用性闸门，不受 AIlist 的排除语义影响
  const oaiList = allProfiles.filter((v) => v?.available !== false && chosen.has(v?.name));

  if (!oaiList.length) {
    throw new NeonaicIllegalArgumentError(
      chosen.size === 0
        ? '未找到可用的 AI Profile（AIlist 把全部 Profile 都排除了）'
        : '未找到可用的 AI Profile（可能都被 available:false 禁用，或不在 AIlist 内）',
    );
  }

  // 归一化消息：字符串 / 单个片段 / 片段数组都装成 NeonaicMessage（构造函数负责）
  const message = (userMessage instanceof NeonaicMessage) ? userMessage : new NeonaicMessage(userMessage);

  // 会话上下文：仅在显式 opt-in（resolveReply 的 AI 分支）且全局开关打开时注入；
  // 提示词优化等非对话轮次（speaker:null）不带历史。
  const conversationScope = (conf.conversation === true && conf.speaker !== null)
    ? neonaicConversationStore.scopeOf(ctx.executor)
    : null;
  const history = conversationScope ? neonaicConversationStore.getHistoryByScope(conversationScope) : [];

  // 尝试优化提示词。优化器只吃文本，因此媒体按 URL 渲染、base64 与本地地址降级成占位文本。
  /** @type {string|null} */
  let optimizedText = null;
  if (neonaicConfManager.getConfig(neonaicConfManager.CONFIG_PATHS.main).getBoolean('ai.acceptOptimizingPrompt', true) && conf.preprocessWilling) {
    try {
      optimizedText = await askAI(neonaicAIMultimodal.renderTextOnly(message), {
        AIlist: neonaicConfManager.getConfig(neonaicConfManager.CONFIG_PATHS.main).getList('ai.model2Optimize', true),
        context: ctx,
        // 提示词优化不是对话轮次，明确不投递身份（也不拼背景前缀、不挂 speaker 工具）
        speaker: null,
        preprocessWilling: false, // 避免无限递归
        overridePrompt: `请将用户输入优化为更适合 LLM AI 理解的提示词，可以少量增删词语，但不得改变原意。`,
      });
    } catch (e) {
      getLogger().tool.warn("无法进行提示词优化:", e);
    }
  }

  // 生成回复。每个 Profile 的多模态能力不同，内容要按 Profile 逐个构建
  const errors = new Map();
  for (const provider of oaiList) {
    try {
      return await neonaicAICallProvider.callProvider(
        provider,
        neonaicAIMultimodal.buildUserContent(message, provider, optimizedText, speakerPrefix),
        conf.overrideAITool,
        conf.overridePrompt,
        ctx,
        { history, scope: conversationScope }
      );
    } catch (err) {
      const reason = err?.message || (err?.statusCode ?? parseString(err));
      getLogger().tool.debug(`× ${provider.name}: ${reason}`);
      errors.set(provider.name, reason);
    }
  }

  let detail = '所有 AI Profile 请求失败: ';
  errors.forEach((v, k) => { detail += `${k}: "${String(v).replace(/\n/g, '\\n')}"; `; });
  throw new NeonaicNetworkError(detail);
}

export const neonaicAIAsk = {
  askAI,
};
