/**
 * src/registry.js — 「profile 名 → 平台实例」的注册表
 *
 * 为什么需要它：`PlatformManager` 只提供 `getProfile` / `getPlatform(name)`，
 * 没有「按 type 枚举」的公开接口。而命令与 AI 工具需要回答「现在有哪些 Joyous 服务器」，
 * 所以由实例在构造时自行登记。
 *
 * 登记的是**实例引用**，不是连接状态——连接状态仍然只存在于实例自己的字段里，
 * 因此不会破坏多实例隔离。
 */

/** @type {Map<string, import('./entry.js').PlatformJoyous>} */
const instances = new Map();

/**
 * @param {string} profile
 * @param {import('./entry.js').PlatformJoyous} instance
 */
function add(profile, instance) {
  instances.set(String(profile), instance);
}

/** @param {string} profile */
function remove(profile) {
  instances.delete(String(profile));
}

/**
 * @param {string} profile
 * @returns {import('./entry.js').PlatformJoyous|undefined}
 */
function get(profile) {
  return instances.get(String(profile));
}

/** @returns {string[]} */
function list() {
  return [...instances.keys()];
}

/** @returns {Array<[string, import('./entry.js').PlatformJoyous]>} */
function entries() {
  return [...instances.entries()];
}

export const joyous3Registry = Object.freeze({
  add,
  remove,
  get,
  list,
  entries,
});
