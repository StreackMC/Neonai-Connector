/**
 * ai/memoryCommands.js — `memory` 命令（查看 / 管理自己的长期记忆）
 *
 * 命令在 import 时自注册（与项目其余命令一致），由 `index.js` 导入以触发。
 * 要求私密上下文；默认操作对象恒为执行者自己；超级管理员可用 `--as <code>` 操作他人。
 * 与 `neonaic:remember` 工具共用同一份 `userMemory` 存储。
 */

import { neonaicCommandInterface } from '#src/command/commandInterface.js';
import { neonaicCommandServer } from '#src/command/commandServer.js';
import { neonaicPermissionServer } from '#src/command/permissionServer.js';
import { neonaicUserMemory } from '#src/message/userMemory.js';
import { neonaicConfManager } from '#src/system/confManager.js';
import { neonaicChore } from '#src/utils/chore.js';
import { neonaicAIMemoryCompressor } from './memoryCompressor.js';

const USAGE = 'memory list | show <id> | add <text> | edit <id> <text> | del <id> | clear | compact';
const SUPERADMIN = neonaicCommandInterface.COMMAND_ENUMS.PERM_SUPERADMIN;

/**
 * 从参数中取出可选的 `--as <code>`。
 * @param {string[]} args
 * @returns {{args: string[], as: string|null}}
 */
function parseTargetArgs(args) {
  const list = [...args];
  const index = list.indexOf('--as');
  if (index < 0) return { args: list, as: null };
  const as = list[index + 1] ?? null;
  list.splice(index, as == null ? 1 : 2);
  return { args: list, as };
}

/** 格式化时间戳 */
function formatTime(ts) {
  try {
    return neonaicChore.parseCnDatetime(new Date(ts));
  } catch {
    return String(ts);
  }
}

/**
 * `memory` 命令入口。
 * @this {import('#src/command/commandServer.js').NeonaicCommandContext}
 * @param {string} sub 子命令
 * @param {...string} rest 参数
 */
async function memoryCommand(sub, ...rest) {
  /** @type {import('#src/command/commandServer.js').NeonaicCommandContext} */
  const ctx = this;
  if (!ctx.privateExecutor) {
    return `“${neonaicConfManager.getBotName()}”未能完成操作，因为当前上下文不是私密的。`;
  }

  const parsed = parseTargetArgs(rest);
  const args = parsed.args;
  const selfCode = Array.isArray(ctx.executor) ? ctx.executor[0] : undefined;
  let targetCode = selfCode;
  if (parsed.as) {
    if (neonaicPermissionServer.checkPermission(ctx.executor, SUPERADMIN) !== true) {
      return '只有超级管理员才能操作他人的记忆。';
    }
    targetCode = parsed.as;
  }
  if (!targetCode) return '无法识别当前用户。';

  switch (sub) {
    case 'list': {
      const entries = neonaicUserMemory.list(targetCode);
      if (!entries.length) return '暂无长期记忆。';
      const cfg = neonaicUserMemory.resolveConfig();
      const lines = entries.map((entry) => `[${entry.id}] ${entry.text}（${entry.source}）`);
      return [`长期记忆（${entries.length}/${cfg.maxEntries} 条）：`, ...lines].join('\n');
    }
    case 'show': {
      const id = args[0];
      if (!id) return '用法: memory show <id>';
      const entry = neonaicUserMemory.get(targetCode, id);
      if (!entry) return `未找到记忆：${id}`;
      return [
        `[${entry.id}] ${entry.text}`,
        `来源：${entry.source}`,
        `创建：${formatTime(entry.createdAt)}`,
        `更新：${formatTime(entry.updatedAt)}`,
      ].join('\n');
    }
    case 'add': {
      const text = args.join(' ').trim();
      if (!text) return '用法: memory add <text>';
      try {
        const result = await neonaicAIMemoryCompressor.addWithCompression(targetCode, text, { source: 'command' });
        const note = result.compressed && result.compression
          ? `（已自动整理旧记忆：${result.compression.before} → ${result.compression.after} 条）`
          : '';
        if (result.duplicate) return `已存在相同记忆（id: ${result.entry.id}）。${note}`;
        return `已记住（id: ${result.entry.id}）：${result.entry.text}${note}`;
      } catch (err) {
        return `未能记住：${err?.message ?? String(err)}`;
      }
    }
    case 'edit': {
      const id = args[0];
      const text = args.slice(1).join(' ').trim();
      if (!id || !text) return '用法: memory edit <id> <text>';
      try {
        const entry = neonaicUserMemory.edit(targetCode, id, text, { source: 'command' });
        return `已更新记忆（id: ${entry.id}）：${entry.text}`;
      } catch (err) {
        return `未能更新：${err?.message ?? String(err)}`;
      }
    }
    case 'del': {
      const id = args[0];
      if (!id) return '用法: memory del <id>';
      return neonaicUserMemory.remove(targetCode, id)
        ? `已删除记忆（id: ${id}）`
        : `未找到记忆：${id}`;
    }
    case 'clear': {
      const count = neonaicUserMemory.clear(targetCode);
      return count > 0 ? `已清空 ${count} 条长期记忆。` : '没有可清空的长期记忆。';
    }
    case 'compact': {
      const result = await neonaicAIMemoryCompressor.compressNow(targetCode, { force: true });
      if (!result.ok) {
        return result.skipped ? result.reason : `整理失败：${result.reason ?? '未知原因'}`;
      }
      const lines = (result.entries ?? []).map((entry) => `[${entry.id}] ${entry.text}`);
      return [
        `已整理长期记忆：${result.before} 条 → ${result.after} 条（旧条目已归档，可回溯 memories.archive.json）。`,
        ...lines,
      ].join('\n');
    }
    default:
      return `用法: ${USAGE}`;
  }
}

neonaicCommandServer.registerCommand('neonaic', 'memory', memoryCommand, {
  alias: ['mem', 'remember', 'rememberance'],
  description: '查看和管理你的长期记忆',
  usage: USAGE,
});

export const neonaicAIMemoryCommands = Object.freeze({
  USAGE,
  parseTargetArgs,
  memoryCommand,
});
