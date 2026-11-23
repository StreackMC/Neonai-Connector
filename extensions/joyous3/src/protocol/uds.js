/**
 * protocol/uds.js — 与 JoyousPlugin 的 UDS 长连接（拨号 → 握手 → 收发 → 退避重连）
 *
 * 为什么 v3 只保留 UDS：
 *   HTTP 服务端要占一个端口，而端口是**进程级单例资源**。v3 的核心诉求是多实例
 *   （一个进程连多个 MC 服务器），端口方案必然互相冲突；UDS 的端点天然按 profile 隔离
 *   （一个 profile 一个 socket 路径 / 命名管道），也不需要额外监听。
 *
 * 跨平台一致性：把差异压缩到「端点字符串解析」这一处（{@link resolveUdsEndpoint}），
 * 握手 / 分帧 / 请求应答 / 心跳 / 重连全部共用 {@link Joyous3Session}。
 *
 * 为什么必须自己做重连与心跳：UDS 半开连接不会自己报错（对端进程被杀后,
 * 本端 socket 仍显示已连接、读写永不返回），只能靠心跳探活 + 指数退避重拨。
 */

import { connect } from 'node:net';
import { basename } from 'node:path';
import {
  NeonaicIllegalArgumentError,
} from '#src/utils/NeonaicNewableError.js';
import { Joyous3Newable } from '../utils.js';
import { Joyous3Session } from './session.js';
import { joyous3Constants as C } from './constants.js';

/** POSIX 下的默认套接字路径（多实例时实际应在 profile 里显式指定） */
export const JOYOUS3_DEFAULT_UDS_PATH = '/tmp/neonai-joyous3.sock';

/** Windows 下的默认命名管道名（不含 `\\.\pipe\` 前缀） */
export const JOYOUS3_DEFAULT_PIPE_NAME = 'neonai-joyous3';

/** Windows 命名管道前缀 */
const WINDOWS_PIPE_PREFIX = '\\\\.\\pipe\\';

/** 空日志器 */
const NULL_LOG = Object.freeze({ debug() { }, info() { }, warn() { }, error() { } });

/**
 * 把逻辑端点解析成当前平台 `net.connect` 可用的字符串。
 *
 * - Windows：优先用显式 `pipe`；未配置则从 `path` 的文件名推导（去 `.sock`）。
 * - POSIX：忽略 `pipe`，直接用 `path`。
 *
 * @param {string} [path]
 * @param {string} [pipe='']
 * @param {string} [platform=process.platform]
 * @returns {string}
 */
export function resolveUdsEndpoint(
  path = JOYOUS3_DEFAULT_UDS_PATH,
  pipe = '',
  platform = process.platform,
) {
  const rawPath = String(path ?? '').trim();
  const rawPipe = String(pipe ?? '').trim();

  if (platform !== 'win32') {
    if (!rawPath) throw new NeonaicIllegalArgumentError('UDS 套接字路径不能为空');
    return rawPath;
  }

  if (rawPipe) {
    return rawPipe.startsWith(WINDOWS_PIPE_PREFIX) ? rawPipe : `${WINDOWS_PIPE_PREFIX}${rawPipe}`;
  }
  if (!rawPath) throw new NeonaicIllegalArgumentError('UDS 套接字路径不能为空');
  if (rawPath.startsWith(WINDOWS_PIPE_PREFIX)) return rawPath;

  const segment = String(basename(rawPath.replace(/\\/g, '/'))).replace(/\.sock$/i, '');
  return `${WINDOWS_PIPE_PREFIX}${segment || JOYOUS3_DEFAULT_PIPE_NAME}`;
}

/**
 * 把连接失败翻译成可执行的排查提示。
 * @param {Error} error
 * @param {string} endpoint
 * @param {string} platform
 * @returns {string}
 */
export function describeConnectError(error, endpoint, platform = process.platform) {
  const code = error?.code ?? '';
  if (platform === 'win32') {
    if (code === 'ENOENT') return `命名管道 ${endpoint} 不存在：JoyousPlugin 未启动，或管道名不一致`;
    if (code === 'EACCES') return `无权连接命名管道 ${endpoint}：请确认两个进程运行在同一账户下`;
    return `连接命名管道 ${endpoint} 失败：${error?.message ?? error}`;
  }

  if (code === 'ENOENT') return `套接字文件 ${endpoint} 不存在：JoyousPlugin 未启动，或路径不一致`;
  if (code === 'ECONNREFUSED') {
    return `套接字文件 ${endpoint} 存在但无人监听：多为插件上次异常退出留下的陈留套接字。`
      + '本端是连接方、不是该文件的所有者，不会自行删除它；请重启 JoyousPlugin 或由插件侧清理。';
  }
  if (code === 'EACCES') return `无权连接套接字 ${endpoint}：请检查文件权限与运行账户`;
  return `连接套接字 ${endpoint} 失败：${error?.message ?? error}`;
}

/**
 * UDS 链路的可观测事件。
 * @typedef {'state'|'ready'|'closed'|'error'|'retry'|'event'} UdsLinkEvent
 */

export class Joyous3UdsLink extends Joyous3Newable {
  static type = 'joyous3.uds';

  /** @type {string} 解析后的实际端点 */
  #endpoint;
  /** @type {string} 平台（构造时固定） */
  #platform;
  /** @type {string} profile 名（仅用于日志与状态） */
  #profile;
  /** @type {object} */
  #options;
  /** @type {object} */
  #log;
  /** @type {Map<string, Function>} */
  #methods = new Map();
  /** @type {import('node:net').Socket|null} */
  #socket = null;
  /** @type {Joyous3Session|null} */
  #session = null;
  /** @type {Map<string, Set<Function>>} */
  #listeners = new Map();
  /** @type {boolean} */
  #running = false;
  /** @type {any} */
  #retryTimer = null;
  /** @type {number} 连续失败次数，握手成功即清零 */
  #attempt = 0;
  /** @type {string} */
  #lastError = '';
  /** @type {string} */
  #state = C.CHANNEL_STATES.IDLE;
  /** @type {number} */
  #nextRetryAt = 0;

  /**
   * @param {object} options
   * @param {string} options.profile profile 名（用于日志）
   * @param {string} [options.path]
   * @param {string} [options.pipe]
   * @param {string} [options.mode=C.HANDSHAKE_MODES.RESPONDER]
   * @param {object} options.self
   * @param {object} [options.methods]
   * @param {object} [options.timeouts]
   * @param {number} [options.minVersion]
   * @param {string[]} [options.requiredCapabilities]
   * @param {object} [options.reconnect]
   * @param {object} [options.log]
   * @param {string} [options.platform=process.platform]
   */
  constructor(options = {}) {
    super();
    const {
      profile = '<profile>',
      path = JOYOUS3_DEFAULT_UDS_PATH, pipe = '',
      mode = C.HANDSHAKE_MODES.RESPONDER,
      self, methods, timeouts, minVersion, requiredCapabilities,
      reconnect, log, platform = process.platform,
    } = options;

    if (!self || typeof self !== 'object') {
      throw new NeonaicIllegalArgumentError('UDS 链路必须提供 self 自述信息');
    }
    if (mode !== C.HANDSHAKE_MODES.RESPONDER && mode !== C.HANDSHAKE_MODES.INITIATOR) {
      throw new NeonaicIllegalArgumentError(`未知的握手次序：${mode}`);
    }

    this.#profile = String(profile);
    this.#platform = platform;
    this.#endpoint = resolveUdsEndpoint(path, pipe, platform);
    this.#log = log ?? NULL_LOG;
    this.#options = {
      mode,
      timeouts: { ...C.DEFAULT_TIMEOUTS, ...(timeouts ?? {}) },
      self,
      minVersion: Number.isFinite(minVersion) ? minVersion : C.PROTOCOL_MIN_VERSION,
      requiredCapabilities: Array.isArray(requiredCapabilities)
        ? [...requiredCapabilities]
        : [...C.REQUIRED_PEER_CAPABILITIES],
      reconnect: {
        enabled: true, initialDelayMs: 1000, maxDelayMs: 30000, factor: 2, jitterRatio: 0.2,
        ...(reconnect ?? {}),
      },
    };

    if (methods && typeof methods === 'object') {
      for (const [name, handler] of Object.entries(methods)) {
        if (typeof handler === 'function') this.#methods.set(name, handler);
      }
    }
  }

  // ---- 只读视图 ----

  /** @returns {string} */
  get endpoint() { return this.#endpoint; }
  /** @returns {string} */
  get state() { return this.#state; }
  /** @returns {boolean} */
  get ready() { return this.#state === C.CHANNEL_STATES.READY; }
  /** @returns {Joyous3Session|null} */
  get session() { return this.#session; }
  /** @returns {object|null} */
  get peer() { return this.#session?.peer ?? null; }
  /** @returns {number} */
  get attempts() { return this.#attempt; }
  /** @returns {string} */
  get lastError() { return this.#lastError; }

  /** 供状态命令展示的一句话快照 @returns {object} */
  get status() {
    return {
      profile: this.#profile,
      endpoint: this.#endpoint,
      platform: this.#platform,
      state: this.#state,
      ready: this.ready,
      peer: this.peer,
      attempts: this.#attempt,
      lastError: this.#lastError,
      nextRetryAt: this.#nextRetryAt || null,
    };
  }

  // ---- 事件 ----

  /**
   * @param {UdsLinkEvent} event
   * @param {Function} handler
   * @returns {() => void}
   */
  on(event, handler) {
    if (typeof handler !== 'function') throw new NeonaicIllegalArgumentError('事件处理器必须是函数');
    if (!this.#listeners.has(event)) this.#listeners.set(event, new Set());
    this.#listeners.get(event).add(handler);
    return () => this.off(event, handler);
  }

  /** @param {UdsLinkEvent} event @param {Function} handler */
  off(event, handler) { this.#listeners.get(event)?.delete(handler); }

  // ---- 生命周期 ----

  /** 开始连接（掉线后自动重连） @returns {this} */
  start() {
    if (this.#running) return this;
    this.#running = true;
    this.#log.info?.(
      `[joyous3/${this.#profile}] 将以${this.#options.mode === C.HANDSHAKE_MODES.RESPONDER ? '被动' : '主动'}端身份连接 ${this.#endpoint}`,
    );
    this.#dial();
    return this;
  }

  /** 停止连接与重连，并关闭当前会话 @returns {void} */
  stop() {
    this.#running = false;
    this.#clearRetryTimer();
    const session = this.#session;
    this.#session = null;

    if (session && session.state !== C.CHANNEL_STATES.CLOSED) {
      session.close('本端已停止 UDS 桥接');
    }
    if (this.#socket && !this.#socket.destroyed) {
      this.#socket.destroy();
    }
    this.#socket = null;
    this.#setState(C.CHANNEL_STATES.CLOSED);
  }

  /**
   * 主动向对端发起一次请求。
   * @param {string} method
   * @param {object} [payload]
   * @param {number} [timeoutMs]
   * @returns {Promise<object>}
   */
  request(method, payload = {}, timeoutMs) {
    const session = this.#session;
    if (!session || !session.ready) {
      const err = new NeonaicIllegalArgumentError(
        `UDS 链路尚未就绪（${this.#profile}，状态：${this.#state}`
        + `${this.#lastError ? `，最近错误：${this.#lastError}` : ''}）`,
      );
      err.code = C.ERROR_CODES.NOT_HANDSHAKEN;
      throw err;
    }
    return session.request(method, payload, timeoutMs);
  }

  /**
   * 发送单向事件（不等待应答）。
   * @param {string} name
   * @param {object} [payload]
   * @returns {boolean}
   */
  notify(name, payload = {}) {
    try {
      return this.#session?.notify(name, payload) === true;
    } catch {
      return false;
    }
  }

  /**
   * 等待链路就绪，超时抛错。
   * @param {number} [timeoutMs]
   * @returns {Promise<object>}
   */
  waitUntilReady(timeoutMs = C.DEFAULT_TIMEOUTS.HANDSHAKE) {
    if (this.ready) return Promise.resolve(this.peer);
    return new Promise((resolve, reject) => {
      const off = this.on('ready', (peer) => {
        clearTimeout(timer);
        off();
        resolve(peer);
      });
      const timer = setTimeout(() => {
        off();
        reject(new NeonaicIllegalArgumentError(`等待 UDS 链路就绪超时（${timeoutMs}ms）`));
      }, timeoutMs);
      timer.unref?.();
    });
  }

  // ---- 内部：连接与重连 ----

  #dial() {
    if (!this.#running) return;
    this.#clearRetryTimer();
    this.#lastError = '';
    this.#setState(C.CHANNEL_STATES.CONNECTING);

    /** @type {import('node:net').Socket} */
    let socket;
    try {
      socket = connect({ path: this.#endpoint });
    } catch (e) {
      this.#onConnectFailure(e);
      return;
    }
    this.#socket = socket;
    // 直接按 UTF-8 解码：StringDecoder 会正确处理跨 chunk 的多字节字符
    socket.setEncoding('utf8');

    const session = new Joyous3Session({
      write: (text) => {
        if (!socket.destroyed) socket.write(text);
      },
      teardown: (why) => {
        this.#log.debug?.(`[joyous3/${this.#profile}] 会话要求断开：${why}`);
        socket.destroy();
      },
      mode: this.#options.mode,
      self: this.#options.self,
      minVersion: this.#options.minVersion,
      requiredCapabilities: this.#options.requiredCapabilities,
      timeouts: this.#options.timeouts,
      log: this.#log,
    });
    for (const [name, handler] of this.#methods) session.registerMethod(name, handler);
    this.#session = session;
    this.#bindSession(session);

    socket.on('connect', () => {
      this.#setState(C.CHANNEL_STATES.HANDSHAKING);
      session.beginHandshake();
    });
    socket.on('data', (chunk) => session.acceptChunk(chunk));
    socket.on('error', (err) => {
      this.#lastError = describeConnectError(err, this.#endpoint, this.#platform);
      // `connect()` 失败在 Node 里是**异步 emit**，只处理同步抛出会让最常见失败完全静默
      this.#emit('error', err);
    });
    socket.on('close', () => {
      if (this.#session !== session) return; // 已被更新的连接取代
      this.#session = null;
      this.#socket = null;
      session.transportClosed(this.#lastError || '底层连接已关闭');
      this.#setState(C.CHANNEL_STATES.CLOSED);
      this.#scheduleReconnect();
    });
  }

  /** @param {Joyous3Session} session */
  #bindSession(session) {
    session.on('ready', (peer) => {
      // 只有握手成功才清零退避，否则「连上就被踢」会变成高频重连风暴
      this.#attempt = 0;
      this.#lastError = '';
      this.#nextRetryAt = 0;
      this.#setState(C.CHANNEL_STATES.READY);
      this.#emit('ready', peer);
    });
    session.on('state', (state, previous) => {
      this.#log.debug?.(`[joyous3/${this.#profile}] 会话状态 ${previous} → ${state}`);
    });
    session.on('error', (err) => this.#emit('error', err));
    session.on('event', (frame) => this.#emit('event', frame));
  }

  /** @param {Error} error */
  #onConnectFailure(error) {
    this.#lastError = describeConnectError(error, this.#endpoint, this.#platform);
    this.#emit('error', error);
    this.#setState(C.CHANNEL_STATES.CLOSED);
    this.#scheduleReconnect();
  }

  #scheduleReconnect() {
    if (!this.#running || !this.#options.reconnect.enabled) {
      if (this.#running) this.#log.warn?.(`[joyous3/${this.#profile}] 已禁用自动重连，桥接将保持断开`);
      return;
    }
    this.#attempt += 1;

    const { initialDelayMs, maxDelayMs, factor, jitterRatio } = this.#options.reconnect;
    const base = Math.min(maxDelayMs, initialDelayMs * Math.pow(factor, this.#attempt - 1));
    const jitter = base * jitterRatio * (Math.random() * 2 - 1);
    const delay = Math.max(0, Math.round(base + jitter));

    this.#nextRetryAt = Date.now() + delay;
    this.#log.warn?.(
      `[joyous3/${this.#profile}] ${this.#lastError || '连接已断开'}；`
      + `第 ${this.#attempt} 次重连将在 ${delay}ms 后发起`,
    );
    this.#emit('retry', { attempt: this.#attempt, delay, at: this.#nextRetryAt, reason: this.#lastError });

    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      this.#dial();
    }, delay);
    this.#retryTimer.unref?.();
  }

  #clearRetryTimer() {
    if (this.#retryTimer) {
      clearTimeout(this.#retryTimer);
      this.#retryTimer = null;
    }
    this.#nextRetryAt = 0;
  }

  /** @param {string} next */
  #setState(next) {
    if (this.#state === next) return;
    const previous = this.#state;
    this.#state = next;
    this.#emit('state', next, previous);
  }

  /**
   * @param {UdsLinkEvent} event
   * @param {...*} args
   */
  #emit(event, ...args) {
    const set = this.#listeners.get(event);
    if (!set) return;
    for (const handler of [...set]) {
      try {
        handler(...args);
      } catch (e) {
        this.#log.error?.(`[joyous3/${this.#profile}] 事件 ${event} 的监听器抛出异常：${e?.message ?? e}`);
      }
    }
  }
}
