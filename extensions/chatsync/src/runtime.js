/**
 * chatsync/runtime.js — 当前生效的配置
 *
 * `entry.js` 负责加载并在启停时刷新它；`listener.js` / `commands.js` 只读取。
 * 单独放一个模块是为了**避开循环 import**：entry 需要 listener 的导出，
 * listener 若反过来从 entry 取配置，模块初始化顺序会变成不确定的。
 *
 * @author Neonai
 */

/** @type {import('./config.js').ChatsyncTConfig|null} */
let current = null;

/** 取当前配置；拓展未启用时为 null */
function get() {
  return current;
}

/** 设置当前配置 */
function set(config) {
  current = config;
}

/** 清空（拓展卸载时） */
function clear() {
  current = null;
}

export const chatsyncRuntime = {
  get,
  set,
  clear,
};
