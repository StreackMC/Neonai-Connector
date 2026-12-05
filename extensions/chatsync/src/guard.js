/**
 * chatsync/guard.js — 回环守卫
 *
 * 双向转发（A→B 与 B→A 同时存在）会让一条消息在两端之间来回弹。
 * 平台不会告诉我们「这条是我自己刚发出去的」，所以只能用**短窗口内容指纹**兜住：
 *
 *   1. 发送成功后，把「目标端 + 目标场景 + 渲染后的文本」记进内存；
 *   2. 收到一条消息时，若同样的指纹还在窗口内，就认定它是我们刚发出去的副本，跳过。
 *
 * 取舍：
 *   - 指纹用**渲染后**的文本，而不是原始消息——到达对端时看到的是渲染后的样子；
 *   - 窗口默认 30 秒、上限 2000 条，只存在内存里（重启丢失无妨，弹跳发生在秒级）；
 *   - 同一句话在 30 秒内被两个人分别发出，会被误判为回环。比起刷屏，这个代价可以接受。
 *
 * @author Neonai
 */

/** 指纹 → 记录时间 @type {Map<string, number>} */
const recent = new Map();

/** 容量上限：超过就按写入顺序丢最旧的（Map 保持插入顺序） */
const MAX_ENTRIES = 2000;

/**
 * 归一化用于比较的文本：折叠空白、去首尾。
 * @param {string} text
 * @returns {string}
 */
function normalize(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * 组装指纹。
 * @param {string} profile 目标平台 Profile
 * @param {string|string[]} scene 目标场景（执行者链的 scene 部分）
 * @param {string} text
 * @returns {string}
 */
function fingerprint(profile, scene, text) {
  const sceneKey = Array.isArray(scene) ? scene.join('>') : String(scene ?? '');
  return `${profile}\u0001${sceneKey}\u0001${normalize(text)}`;
}

/** 丢弃窗口外的记录；顺带保证容量不超上限 */
function prune(windowMs) {
  const now = Date.now();
  for (const [key, at] of recent) {
    if (now - at > windowMs) recent.delete(key);
  }
  while (recent.size > MAX_ENTRIES) {
    const oldest = recent.keys().next().value;
    if (oldest === undefined) break;
    recent.delete(oldest);
  }
}

/**
 * 记下一次发送。
 * @param {string} profile 目标平台 Profile
 * @param {string|string[]} scene 目标场景
 * @param {string} text 实际发出的文本
 * @param {number} windowMs 窗口（同时用于清理过期项）
 * @returns {void}
 */
function remember(profile, scene, text, windowMs) {
  prune(windowMs);
  recent.set(fingerprint(profile, scene, text), Date.now());
}

/**
 * 这条消息是否是我们刚发出去的副本。
 * @param {string} profile 收到消息的平台 Profile
 * @param {string|string[]} scene 收到消息的场景
 * @param {string} text 收到的文本
 * @param {number} windowMs 窗口
 * @returns {boolean}
 */
function isEcho(profile, scene, text, windowMs) {
  prune(windowMs);
  const key = fingerprint(profile, scene, text);
  const at = recent.get(key);
  if (at === undefined) return false;
  if (Date.now() - at > windowMs) {
    recent.delete(key);
    return false;
  }
  return true;
}

/** 清空内存态（仅测试与拓展卸载使用） */
function reset() {
  recent.clear();
}

/** 当前记录条数（调试用） */
function size() {
  return recent.size;
}

export const chatsyncGuard = {
  normalize,
  fingerprint,
  remember,
  isEcho,
  reset,
  size,
};
