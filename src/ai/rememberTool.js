/**
 * ai/rememberTool.js — 长期记忆写入工具（`neonaic:remember`）
 *
 * 由 `askAI` 在**私聊且记忆启用**时通过 `overrideAITool` 强制注入（不吃 `provider.tools` 白名单）。
 * 参数只暴露 `{ text, replaces? }`：目标用户 code 由服务端从本轮 `ctx.executor[0]` 解析，
 * 模型无法指定写到别人名下。群聊不注入；即便被调用也会直接拒绝。
 */

import z from 'zod';

import { neonaicAIMemoryCompressor } from './memoryCompressor.js';

/** 给模型的工具说明：写清何时必须调用 / 什么时候别调 */
const DESCRIPTION = '保存一条关于当前私聊用户的长期记忆，供以后对话使用。'
  + '何时必须调用：对方透露了值得长期记住的稳定信息（偏好、称呼、身份/职业、长期目标、重要关系、明确雷区等），'
  + '且以后对话用得上时，立刻调用一次记下；一次一条，用简洁陈述句（如「喜欢深烘咖啡」）。'
  + '什么时候不要调用：一次性请求或临时状态、猜测或无法确认的内容、敏感隐私（密码、证件号、住址等）、'
  + '已经记住的相同内容，以及任何群聊场景。要更新已有记忆时填写 replaces（对应记忆 id）。';

/**
 * 创建一个可注入的 remember 工具定义（每次新建，避免被归一化冻结后复用同一对象）。
 * @returns {import('./toolRegistry.js').NeonaicTAIToolDef}
 */
function createRememberTool() {
  return {
    namespace: 'neonaic',
    name: 'remember',
    description: DESCRIPTION,
    inputSchema: z.object({
      text: z.string().min(1).describe('要记住的内容：简短陈述句，不超过 80 字，例如「喜欢深烘咖啡」'),
      replaces: z.string().optional().describe('要替换的已有记忆 id（可选）；更新旧记忆时填写'),
    }),
    execute: async (input, options) => {
      const ctx = options?.neonaic;
      if (!ctx?.privateExecutor) {
        return '当前不是私聊场景，无法写入长期记忆（群聊中不记录个人记忆）。';
      }
      const code = Array.isArray(ctx?.executor) ? ctx.executor[0] : null;
      if (!code) return '无法识别当前用户，未写入记忆。';
      try {
        const result = await neonaicAIMemoryCompressor.addWithCompression(code, input?.text, {
          source: 'ai',
          replaces: input?.replaces,
        });
        const note = result.compressed && result.compression
          ? `（已自动整理旧记忆：${result.compression.before} → ${result.compression.after} 条）`
          : '';
        if (result.duplicate) {
          return `这条记忆已经存在（id: ${result.entry.id}），无需重复记录。${note}`;
        }
        if (result.replaced) {
          return `已更新记忆（id: ${result.entry.id}）：${result.entry.text}${note}`;
        }
        return `已记住（id: ${result.entry.id}）：${result.entry.text}${note}`;
      } catch (err) {
        return `未能记住：${err?.message ?? String(err)}`;
      }
    },
  };
}

export const neonaicAIRememberTool = Object.freeze({
  DESCRIPTION,
  createRememberTool,
});
