/**
 * messageIn.js — 消息入口：命令 → AI 双层回复
 *
 * 1. 匹配 main.json.prefix 作为命令前缀 → 执行命令
 * 2. 无匹配 → AI 回复
 */

import { NeonaicCommandContext, neonaicCommandServer } from '#src/command/commandServer.js';
import { neonaicPermissionServer } from '#src/command/permissionServer.js';
import { NeonaicMessageEvent } from '#src/event/neonaicEventInterface.js';
import { getLogger } from '#src/logger/Logger.js';
import { neonaicAI } from '#src/message/ai.js';
import { neonaicAIMemoryExtractor } from '#src/message/ai/memoryExtractor.js';
import { neonaicConversationStore } from '#src/message/conversationStore.js';
import { NeonaicMessage } from '#src/message/messageFragment.js';
import { neonaicConfManager } from '#src/system/confManager.js';
import { neonaicChore, parseString } from '#src/utils/chore.js';
import { NeonaicIllegalArgumentError } from '#src/utils/NeonaicNewableError.js';
import stripAnsi from 'strip-ansi';

/**
 * @typedef {Object} NeonaicTReplyPayload
 * @property {NeonaicMessage} text 回复内容
 * @property {boolean} failed 如果为真，表示回复失败，此时另外一个字段就不是 null 了
 * @property {NeonaicTReplyStatus} status 回复状态
 * @typedef {'SUCCESS' | 'CANCELED_BY_EVENT' | 'PERMISSION_OF_AI_DENIED' | 'AI_DISABLED' | 'AI_FAILED' | 'CMD_FAILED' | 'VOID_CMD' | 'UNKNOWN_CMD' | 'PERMISSION_OF_CMD_DENIED' | 'UNABLE_TO_GET_CMD'} NeonaicTReplyStatus
 */

/** 回复因各种原因失败的预设值 */
const REPLY_FALLBACK = Object.freeze({
  /** 被事件中断 */
  CANCELED_BY_EVENT: (r) => r ?
    `（${r}）`
    : `（${neonaicConfManager.getBotName()}静静地看着你，并未言语）`,
  /** 无权限使用 AI */
  PERMISSION_OF_AI_DENIED: (pardonTime) =>
    `（${neonaicConfManager.getBotName()}静静地看着别处，并未言语）`
    + (pardonTime instanceof Date ? `\n在 ${neonaicChore.parseCnDatetime(pardonTime)} 之前，你无法使用“智能回复”。` : "")
    + (typeof pardonTime === 'number' ? `\n在 ${neonaicChore.parseCnDatetime(new Date(pardonTime))} 之前，你无法使用“智能回复”。` : ""),
  /** AI 回复被禁用 */
  AI_DISABLED: () => `（${neonaicConfManager.getBotName()}可能在看着你，但并未言语）`,
  /** AI 回复失败 */
  AI_FAILED: () => `（${neonaicConfManager.getBotName()}静静地看着你，并未言语）`,
  /** 无法执行命令 */
  CMD_FAILED: (err, cmdName) => stripAnsi(`“${neonaicConfManager.getBotName()}”无法执行“${cmdName}”，因为“${parseString(err)}”。`),
  /** 命令没有返回值 */
  VOID_CMD: (cmdName) => `“${neonaicConfManager.getBotName()}”成功执行了“${cmdName}”。`,
  /** 未知命令 */
  UNKNOWN_CMD: (cmdName) => `“${neonaicConfManager.getBotName()}”无法执行“${cmdName}”，因为“${neonaicConfManager.getBotName()}”无法理解这个命令。`,
  /** 执行命令的权限不足，使用未知为由隐藏存在 */
  PERMISSION_OF_CMD_DENIED: (cmdName) => `“${neonaicConfManager.getBotName()}”无法执行“${cmdName}”，因为“${neonaicConfManager.getBotName()}”无法理解这个命令。`,
  /** 未能解析到命令 */
  UNABLE_TO_GET_CMD: (trimmed) => `“${neonaicConfManager.getBotName()}”无法执行“${trimmed}”，因为“${neonaicConfManager.getBotName()}”无法理解这个命令。`,
});

/**
 * @param {import('#src/message/messageFragment.js').NeonaicTValidMessage} msg
 * @param {object} [options]
 * @param {boolean} [options.dispatchEvent=true] 是否要广播事件
 * @param {boolean} [options.preventedByEvent=true] 本回复是否能通过事件来取消
 * @param {boolean} [options.AI=true] 是否要使用 AI
 * @param {string[]|string} [options.AIlist="*"]
 * @param {boolean} [options.resolveCommand=true] 是否要执行命令
 * @param {import('#src/command/commandServer.js').NeonaicCommandContext} options.resolveCommandWith 执行时命令上下文
 * @returns {Promise<NeonaicTReplyPayload>}
 * @throws {NeonaicIllegalArgumentError} 参数不合法
 */
async function resolveReply(msg, options) {
  getLogger().tool.debug('[msgIn] 正为消息生成回复：', { msg, options });
  const config = Object.assign({
    AI: true,
    AIlist: '*',
    resolveCommand: true,
    /** @type { import('../command/commandServer.js').NeonaicCommandContext } */
    resolveCommandWith: {
      executor: [this],
      this: this,
    },
    preventedByEvent: true,
    dispatchEvent: true,
  }, (typeof options === 'object') ? options : {});
  /** 参数化消息 */
  const message = (msg instanceof NeonaicMessage) ? msg : new NeonaicMessage(msg);
  /** 用于参与解析命令的文本 */
  const msgForCmd = (typeof msg === 'string') ? msg.trim() : message.markdown(/* 移除不需要的消息 */{ at: () => "" }).join("").trim();

  // ---- 事件广播 ----
  if (config.dispatchEvent) {
    const eventBus = (await import('../event/neonaicEventBus.js')).neonaicEventBus;
    const event = new NeonaicMessageEvent(
      null,
      config.resolveCommandWith.executor,
      message,
      undefined,
      {
        cancelable: config?.preventedByEvent,
      }
    );
    if (!eventBus.dispatchEvent(event)) {
      getLogger().tool.debug('[msgIn] 消息被事件取消：', event.reason);
      return {
        text: new NeonaicMessage(REPLY_FALLBACK.CANCELED_BY_EVENT(event.reason)),
        failed: true,
        status: 'CANCELED_BY_EVENT'
      };
    }
  }

  // ---- 命令匹配 ----
  if (config.resolveCommand && msgForCmd) {
    const prefixes = neonaicConfManager.getConfig(neonaicConfManager.CONFIG_PATHS.main).getList('prefix');
    /** 解析结果；为 null 说明没有任何命令前缀匹配，即「这不是一条命令」，交给 AI 兜底 */
    const parsed = neonaicCommandServer.resolveCommandArgs(msgForCmd, prefixes, true);
    if (parsed) {
      const [cmdName, cmdArgs] = parsed;
      if (/* 只有前缀、没有命令名 */!cmdName) return {
        text: new NeonaicMessage(REPLY_FALLBACK.UNABLE_TO_GET_CMD(msgForCmd)),
        failed: true,
        status: 'UNABLE_TO_GET_CMD'
      };

      if (/* 命令不存在 */!neonaicCommandServer.hasCommand(cmdName)) return {
        text: new NeonaicMessage(REPLY_FALLBACK.UNKNOWN_CMD(cmdName)),
        failed: true,
        status: 'UNKNOWN_CMD'
      };

      /* 开始执行命令 */
      const ctx = new NeonaicCommandContext(config.resolveCommandWith || {});
      /** 目标命令元信息（上游 hasCommand 已确认存在） */
      const cmdMeta = neonaicCommandServer.resolveCommand(cmdName);
      if (neonaicPermissionServer.checkPermissionFromContext(ctx, cmdMeta.permissions, cmdMeta.permissionDefault) === false) {
        getLogger().cmd.debug(`[msgIn] 无法以“`, ctx.executor, `”执行命令“${cmdName}”: 权限不足`);
        return {
          text: new NeonaicMessage(REPLY_FALLBACK.PERMISSION_OF_CMD_DENIED(cmdName)),
          failed: true,
          status: 'PERMISSION_OF_CMD_DENIED'
        };
      }
      try {
        const result = await neonaicCommandServer.executeCommandSilent(cmdName, ctx, ...cmdArgs);
        return {
          text: new NeonaicMessage(result != null
            ? result
            : REPLY_FALLBACK.VOID_CMD(cmdName)),
          failed: false,
          status: 'SUCCESS'
        };
      } catch (err) {
        getLogger().cmd.warn(`[msgIn] 无法以“`, ctx.executor, `”执行命令“${cmdName}”: ${err.message}`);
        return {
          text: new NeonaicMessage(REPLY_FALLBACK.CMD_FAILED(err, cmdName)),
          failed: true,
          status: 'CMD_FAILED'
        };
      }
    }
  }

  // ---- AI 兜底 ----
  if (/* 禁用 AI 回复时 */!config.AI) return {
    text: new NeonaicMessage(REPLY_FALLBACK.AI_DISABLED()),
    failed: false,
    status: 'AI_DISABLED'
  };
  const aiBan = neonaicAI.isAIBanned(config.resolveCommandWith?.executor);
  if (/* 无权使用 AI */aiBan.banned) return {
    text: new NeonaicMessage(REPLY_FALLBACK.PERMISSION_OF_AI_DENIED(aiBan.until)),
    failed: true,
    status: 'PERMISSION_OF_AI_DENIED'
  };
  try {
    const askContext = config.resolveCommandWith;
    const executor = askContext?.executor;
    const conversationEnabled = neonaicConversationStore.isEnabled();
    const scope = conversationEnabled ? neonaicConversationStore.scopeOf(executor) : null;

    const runTurn = async () => {
      const replyText = stripAnsi(await neonaicAI.askAI(message, {
        AIlist: config.AIlist,
        context: askContext,
        conversation: true,
      })).trim();
      if (scope) {
        let recorded = false;
        try {
          recorded = neonaicConversationStore.recordTurn(scope, {
            userId: Array.isArray(executor) ? executor[0] : undefined,
            userMessage: message,
            assistantText: replyText,
          });
        } catch (recordError) {
          getLogger().tool.warn('[msgIn] 记录会话上下文失败:', recordError);
        }
        // 可选兜底：每 N 轮私聊异步抽取候选记忆（默认关闭；不阻塞本轮回复）
        if (recorded && scope.startsWith('dm:') && Array.isArray(executor) && executor[0]) {
          neonaicAIMemoryExtractor.afterPrivateTurn({ code: executor[0], scope });
        }
      }
      return replyText;
    };

    /** 同 scope 并发消息串行化：保证历史读取与轮次写入不错序 */
    const replyText = scope
      ? await neonaicConversationStore.runExclusive(scope, runTurn)
      : await runTurn();

    return {
      text: new NeonaicMessage(replyText),
      failed: false,
      status: 'SUCCESS'
    };
  } catch (err) {
    getLogger().tool.error(`[msgIn] AI 回复失败: `, err);
    return {
      text: new NeonaicMessage(REPLY_FALLBACK.AI_FAILED()),
      failed: true,
      status: 'AI_FAILED'
    };
  }
}

export const neonaicMessageIn = {
  resolveReply,
  REPLY_FALLBACK,
};
