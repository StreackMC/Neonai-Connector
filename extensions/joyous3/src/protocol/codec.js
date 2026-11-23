/**
 * protocol/codec.js — 「JSON + LF」帧编解码器
 *
 * 约定：一帧 = 一行 JSON + 一个 LF。`JSON.stringify` 永不产生裸换行，
 * 所以 LF 只可能出现在帧尾，天然适合做分隔符。
 *
 * TCP/UDS 是字节流：一次 `data` 可能只给半帧，也可能一次给好几帧。
 * 本实现维护残余缓冲，只在凑齐 LF 时出帧；行首尾空白与 CRLF 都被容忍
 * （避免 Java 侧误用 `println` 就让整条链路报废）。
 */

import {
  NeonaicIllegalArgumentError,
  NeonaicProtocolError,
} from '#src/utils/NeonaicNewableError.js';
import { joyous3Constants as C } from './constants.js';
import { Joyous3Newable } from '../utils.js';

/** 展示坏帧时的最大保留长度 */
const BAD_FRAME_PREVIEW = 200;

/**
 * @typedef {object} BadFrame
 * @property {string} raw 原始行（已 trim，可能被截断）
 * @property {string} error 失败原因
 */

/**
 * @typedef {object} PushResult
 * @property {object[]} frames 解析成功的帧，按到达顺序
 * @property {BadFrame[]} bad 解析失败的帧（切分与内容无关，流不会失步）
 */

export class Joyous3FrameCodec extends Joyous3Newable {
  /** 尚未凑成完整帧的残余文本 @type {string} */
  #rest = '';
  /** 单帧字节上限 @type {number} */
  #maxBytes;

  /**
   * @param {number} [maxBytes=C.MAX_FRAME_BYTES]
   */
  constructor(maxBytes = C.MAX_FRAME_BYTES) {
    super();
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      throw new NeonaicIllegalArgumentError(`帧编解码器的单帧上限不合法：${maxBytes}`);
    }
    this.#maxBytes = maxBytes;
  }

  /** 单帧字节上限 @returns {number} */
  get maxBytes() { return this.#maxBytes; }

  /** 是否还压着半包 @returns {boolean} */
  get pending() { return this.#rest.length > 0; }

  /** 残余缓冲字节数 @returns {number} */
  get pendingBytes() { return Buffer.byteLength(this.#rest, 'utf8'); }

  /**
   * 把一条消息编码为整帧。
   * @param {object} message
   * @returns {string} 一行 JSON + LF
   * @throws {NeonaicProtocolError} 无法序列化（如循环引用）
   */
  static encode(message) {
    let text;
    try {
      text = JSON.stringify(message);
    } catch (e) {
      const err = new NeonaicProtocolError(`消息无法序列化为 JSON：${e?.message ?? e}`, e);
      err.code = C.ERROR_CODES.BAD_FRAME;
      throw err;
    }
    if (typeof text !== 'string') {
      const err = new NeonaicProtocolError('消息无法序列化为 JSON：不含可序列化内容');
      err.code = C.ERROR_CODES.BAD_FRAME;
      throw err;
    }
    return text + C.FRAME_DELIMITER;
  }

  /**
   * 送入一段文本，切出已完整的帧。
   * @param {string} chunk
   * @returns {PushResult}
   * @throws {NeonaicProtocolError} 残余缓冲超过单帧上限（此时缓冲已被丢弃）
   */
  push(chunk) {
    if (typeof chunk !== 'string' || chunk.length === 0) return { frames: [], bad: [] };
    this.#rest += chunk;

    const frames = [];
    const bad = [];

    let cut = this.#rest.indexOf(C.FRAME_DELIMITER);
    while (cut !== -1) {
      const raw = this.#rest.slice(0, cut);
      this.#rest = this.#rest.slice(cut + 1);

      const line = raw.trim();
      if (line) {
        let parsed = null;
        try {
          parsed = JSON.parse(line);
        } catch (e) {
          bad.push({ raw: preview(line), error: e?.message ?? String(e) });
        }
        if (parsed !== null) {
          if (typeof parsed !== 'object' || Array.isArray(parsed)) {
            bad.push({ raw: preview(line), error: '帧不是 JSON 对象' });
          } else {
            frames.push(parsed);
          }
        }
      }

      cut = this.#rest.indexOf(C.FRAME_DELIMITER);
    }

    const pending = this.pendingBytes;
    if (pending > this.#maxBytes) {
      this.reset();
      const err = new NeonaicProtocolError(
        `单帧长度超过上限（${pending} > ${this.#maxBytes} 字节），已丢弃接收缓冲`,
      );
      err.code = C.ERROR_CODES.FRAME_TOO_LARGE;
      throw err;
    }

    return { frames, bad };
  }

  /** 丢弃残余半包（重连 / 复位时调用） */
  reset() { this.#rest = ''; }
}

/**
 * 截断过长的原始行，避免把整段垃圾日志打出去。
 * @param {string} line
 * @returns {string}
 */
function preview(line) {
  return line.length > BAD_FRAME_PREVIEW ? `${line.slice(0, BAD_FRAME_PREVIEW)}…` : line;
}
