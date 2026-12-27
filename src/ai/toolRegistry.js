/**
 * ai/toolRegistry.js — AI 工具的注册表
 *
 * 只负责「谁注册了什么工具」这一件事，不掺任何过滤/调用逻辑：
 * 过滤在 `toolPattern.js`，转成 SDK 工具表在 `callProvider.js`。
 */

import { getLogger } from '#src/logger/Logger.js';
import { parseString } from '#src/utils/chore.js';
import { NeonaicIllegalArgumentError } from '#src/utils/NeonaicNewableError.js';

// ---- AI 工具注册 ----

/**
 * AI 工具执行时拿到的上下文。
 *
 * `neonaic` 由 {@link buildToolSet} 在**每次调用时**注入（同一轮的所有工具共享同一个实例），
 * 因此全局注册的拓展工具也能拿到本轮的命令上下文，不需要在注册时捕获。
 * @typedef {object} NeonaicTAIToolExecutionContext
 * @property {NeonaicCommandContext} neonaic 本轮的命令上下文
 * @property {string} userInput 本轮发送给模型的用户文本（多模态时只含文本部分）
 * @property {string} toolCallId 本次工具调用的 ID
 * @property {Array<object>} messages 触发本次调用的消息列表（不含 system）
 */

/**
 * 已注册的 AI 工具。
 * @typedef {object} NeonaicTAIToolDef
 * @property {string} namespace 命名空间（必填，非空）
 * @property {string} name 工具名
 * @property {string} description 工具描述
 * @property {*} inputSchema 输入 schema（zod schema 或 JSON schema）
 * @property {(input: Object, options: NeonaicTAIToolExecutionContext) => unknown|Promise<unknown>} execute 执行函数
 */

/** 全部工具（按注册顺序；同一全名称只有一个，跨命名空间同名属于不同工具） @type {NeonaicTAIToolDef[]} */
const _allTools = [];
/** fqn（namespace:name）→ 工具定义 @type {Map<string, NeonaicTAIToolDef>} */
const _toolFqn = new Map();

/**
 * 规整命名空间 / 工具名片段：只保留 `[a-zA-Z0-9_]`，其余字符替换为 `_`。
 * @param {string} segment
 * @returns {string}
 */
function sanitizeAIToolSegment(segment) {
  return parseString(segment).replace(/[^a-zA-Z0-9_]/g, '_');
}

/**
 * 校验 AI 工具参数，返回不可用的原因（可用时返回 null）。
 *
 * 命名空间**必须非空**：工具全名称是 `namespace:name`，而模型可见名由它替换 `:` 得到，
 * 允许空命名空间会产出 `:name` / `-name` 这种谁都不认识也没法读的形态。
 *
 * @param {*} namespace
 * @param {*} name
 * @param {*} definition
 * @returns {string|null}
 */
function findAIToolArgProblem(namespace, name, definition) {
  if (typeof namespace !== 'string' || !namespace) return '命名空间必须是非空字符串';
  if (typeof name !== 'string' || !name) return '工具名必须是非空字符串';
  if (!definition || typeof definition !== 'object') return '工具定义必须是对象';
  if (typeof definition.execute !== 'function') return '工具的 execute 必须是函数';
  return null;
}

/**
 * 定义一个 AI 工具（只构造定义，不注册）。
 *
 * 命名空间与工具名中的非法字符会被替换成 `_`（只保留 `[a-zA-Z0-9_]`），
 * 因此两段都不含 `:` 与 `-`，全名称到模型可见名的映射是单射，不会出现两个工具同名。
 *
 * @param {string} namespace 命名空间，必须非空；仅允许 [a-zA-Z0-9_]，其余字符会被替换
 * @param {string} name 工具名，必须非空；仅允许 [a-zA-Z0-9_]，其余字符会被替换
 * @param {object} definition 工具定义
 * @param {string} [definition.description] 工具描述（会发送给模型）
 * @param {*} definition.inputSchema 输入 schema（zod schema）
 * @param {(input: Object, options: NeonaicTAIToolExecutionContext) => unknown|Promise<unknown>} definition.execute 执行函数，接收模型生成的输入与本轮上下文
 * @returns {[string|null, NeonaicTAIToolDef|null]} [fqn, def] 定义成功的工具全名称与定义；参数无效则为 [null, null]
 */
function defineAITool(namespace, name, definition) {
  if (findAIToolArgProblem(namespace, name, definition)) return [null, null];
  const def = {
    namespace: sanitizeAIToolSegment(namespace),
    name: sanitizeAIToolSegment(name),
    description: definition.description ? parseString(definition.description) : '',
    inputSchema: definition.inputSchema,
    execute: definition.execute,
  };
  return [`${def.namespace}:${def.name}`, def];
}

/**
 * 把任意来源的工具定义归一化成注册表认可的形态；无效定义返回 null。
 *
 * 临时工具（`askAI` 的 `overrideAITool`、`ai chat profile` 的临时上下文工具）不经过
 * `registerAITool`，字符规整必须走同一条路，否则含 `:` / `-` / 空格的名字会绕过规整，
 * 在模型可见名那一层与别的工具撞上。
 *
 * @param {NeonaicTAIToolDef|null|undefined} definition
 * @returns {NeonaicTAIToolDef|null}
 */
function normalizeAIToolDef(definition) {
  if (!definition || typeof definition !== 'object') return null;
  return defineAITool(definition.namespace, definition.name, definition)[1];
}

/**
 * 注册一个 AI 工具。
 *
 * 冲突规则：**全名称**（`namespace:name`）已存在则不注册。不同命名空间可以同名——
 * 它们本就是两个工具，各自用 `ns:name` 访问（与命令注册一致）。
 *
 * 同一全名称重复注册只 warn 并返回 false，不覆盖已有定义：
 * 拓展重载时不会悄悄换掉别人正在用的工具。
 *
 * @param {string} namespace 命名空间，必须非空
 * @param {string} name 工具名，必须非空
 * @param {object} definition 工具定义
 * @param {string} [definition.description] 工具描述（会发送给模型）
 * @param {unknown} definition.inputSchema 输入 schema（zod schema）
 * @param {(input: Object, options: NeonaicTAIToolExecutionContext) => unknown|Promise<unknown>} definition.execute 执行函数，接收模型生成的输入
 * @returns {boolean} true 注册成功；false 冲突（已存在同名工具）
 * @throws {NeonaicIllegalArgumentError} 无效的 AI 工具参数
 */
function registerAITool(namespace, name, definition) {
  const problem = findAIToolArgProblem(namespace, name, definition);
  if (problem) throw new NeonaicIllegalArgumentError(`无效的 AI 工具参数：${problem}`);
  const [fqn, def] = defineAITool(namespace, name, definition);
  if (_toolFqn.has(fqn)) {
    getLogger().tool.warn(`AI 工具 "${fqn}" 已被注册`);
    return false;
  }
  // 冻结后外部改不动已注册的工具定义（与命令表推入 Object.freeze(cmd) 一致）
  const frozen = Object.freeze(def);
  _toolFqn.set(fqn, frozen);
  _allTools.push(frozen);
  return true;
}

/**
 * 注销一个 AI 工具。
 *
 * 供拓展在 `onDisable` 里回收自己注册的工具：只 abort 任务而不注销工具，
 * 会让「已停用」的工具继续可被模型调用（还能重新拉起子进程）。
 *
 * @param {string} namespace 命名空间
 * @param {string} name 工具名
 * @returns {boolean} true 表示确实移除了一个工具；false 表示未找到
 */
function unregisterAITool(namespace, name) {
  if (typeof namespace !== 'string' || !namespace || typeof name !== 'string' || !name) return false;
  const fqn = `${sanitizeAIToolSegment(namespace)}:${sanitizeAIToolSegment(name)}`;
  const def = _toolFqn.get(fqn);
  if (!def) return false;
  _toolFqn.delete(fqn);
  const index = _allTools.indexOf(def);
  if (index >= 0) _allTools.splice(index, 1);
  return true;
}

/**
 * 获取所有已注册的 AI 工具（按注册顺序）。
 *
 * 返回**副本**：`registerAITool` / `unregisterAITool` 是唯一的写入入口，
 * 调用方直接改这个数组不会让注册表进入「能被列出但取不到定义」的分裂状态。
 * @returns {NeonaicTAIToolDef[]}
 */
function getAITools() { return _allTools.slice(); }

/** 按 fqn（namespace:name）取工具定义，未注册返回 null */
function getAIToolByFqn(fqn) { return _toolFqn.get(fqn) ?? null; }

export const neonaicAIToolRegistry = {
  defineAITool,
  normalizeAIToolDef,
  registerAITool,
  unregisterAITool,
  getAITools,
  getAIToolByFqn,
};
