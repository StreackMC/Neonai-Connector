/**
 * protocol/constants.js — Joyous v3 协议常量（唯一事实来源）
 *
 * v3 与 v2 的根本差异：**不再把 Joyous 当成「桥接业务层」，而是当成一个聊天平台**。
 * 因此帧类型、分帧、心跳这些「传输事实」保持不变，业务方法则裁到只剩聊天：
 *
 *   chat.publish  Joyous → Neonaic   把 MC 聊天交给内核（命令 / AI 判定都在内核侧）
 *   chat.toMc     Neonaic → Joyous   把一条统一消息渲染进 MC
 *   status.query  Neonaic → Joyous   可选的服务器状态查询
 *
 * 已删除（v2 有、v3 刻意没有）：`ai.request`、`command.execute`、
 * `identity.bind` / `identity.resolve` / `identity.claim` / `identity.unbind`。
 * 前两个的职责已由内核 `messageIn` 承担；后四个属于「跨身份绑定」，本期不做。
 *
 * 协议全貌见 ../../PROTOCOL-V3.md。
 */

/**
 * 协议主版本。v3 起**接受对端 `v >= 3`**（而不是 v1/v2 的「必须完全相等」），
 * 因为向后兼容的演进不应该逼所有部署同步升级。真正的语义约束靠 `capabilities` 表达：
 * 对端必须申报 {@link REQUIRED_PEER_CAPABILITIES} 里的每一项。
 */
const PROTOCOL_VERSION = 3;

/** 可接受的最低对端主版本（profile 的 `protoMin` 不得低于此值） */
const PROTOCOL_MIN_VERSION = 3;

/** 一帧 = 一行 JSON + 一个 LF */
const FRAME_DELIMITER = '\n';

/** 单帧字节上限（1 MiB），防止对端不发分隔符导致缓冲无限增长 */
const MAX_FRAME_BYTES = 1 << 20;

/** 单条聊天文本上限，超出直接拒绝（避免把超大 payload 送进命令解析器） */
const MAX_CHAT_LENGTH = 8192;

/** 命令 / 状态结果的回传文本上限 */
const MAX_OUTPUT_LENGTH = 16384;

/** 通道终端角色 */
const ROLES = Object.freeze({
  NEONAI: 'neonai',
  JOYOUS: 'joyous',
});

/** 握手次序；UDS 下 Joyous 是监听方，本端默认被动（responder） */
const HANDSHAKE_MODES = Object.freeze({
  RESPONDER: 'responder',
  INITIATOR: 'initiator',
});

/** 帧类型 */
const FRAME_TYPES = Object.freeze({
  HELLO: 'hello',
  WELCOME: 'welcome',
  REQUEST: 'request',
  RESPONSE: 'response',
  EVENT: 'event',
  PING: 'ping',
  PONG: 'pong',
});

/** 方法名 */
const METHODS = Object.freeze({
  /** Joyous 发起：把一条 MC 聊天交给本端 */
  CHAT_PUBLISH: 'chat.publish',
  /** 本端发起：把一条消息渲染进 MC */
  CHAT_TO_MC: 'chat.toMc',
  /** 本端发起：查询服务器状态（可选能力） */
  STATUS_QUERY: 'status.query',
});

/** 能力 token（握手帧的 `capabilities`） */
const CAPABILITIES = Object.freeze({
  CHAT_PUBLISH: 'chat.publish',
  CHAT_TO_MC: 'chat.toMc',
  STATUS_QUERY: 'status.query',
});

/** 本端在握手帧里申报的能力 */
const NEONAI_CAPABILITIES = Object.freeze([
  CAPABILITIES.CHAT_PUBLISH,
  CAPABILITIES.STATUS_QUERY,
]);

/**
 * 对端（Joyous）必须申报的能力。
 * 缺任何一项都拒绝握手——这比只看版本号可靠：版本号可以撒谎，能力是逐项声明的。
 */
const REQUIRED_PEER_CAPABILITIES = Object.freeze([
  CAPABILITIES.CHAT_PUBLISH,
]);

/** 协议错误码 */
const ERROR_CODES = Object.freeze({
  BAD_FRAME: 'bad_frame',
  FRAME_TOO_LARGE: 'frame_too_large',
  UNSUPPORTED_VERSION: 'unsupported_version',
  HANDSHAKE_TIMEOUT: 'handshake_timeout',
  NOT_HANDSHAKEN: 'not_handshaken',
  UNKNOWN_METHOD: 'unknown_method',
  INVALID_ARGUMENT: 'invalid_argument',
  TIMEOUT: 'timeout',
  INTERNAL_ERROR: 'internal_error',
});

/** 通道状态 */
const CHANNEL_STATES = Object.freeze({
  IDLE: 'idle',
  CONNECTING: 'connecting',
  HANDSHAKING: 'handshaking',
  READY: 'ready',
  CLOSED: 'closed',
});

/** 各阶段默认超时（毫秒） */
const DEFAULT_TIMEOUTS = Object.freeze({
  CONNECT: 5000,
  HANDSHAKE: 5000,
  REQUEST: 10000,
  HEARTBEAT: 30000,
});

export const joyous3Constants = Object.freeze({
  PROTOCOL_NAME: 'neonai-joyous-bridge',
  PROTOCOL_VERSION,
  PROTOCOL_MIN_VERSION,
  FRAME_DELIMITER,
  MAX_FRAME_BYTES,
  MAX_CHAT_LENGTH,
  MAX_OUTPUT_LENGTH,
  ROLES,
  HANDSHAKE_MODES,
  FRAME_TYPES,
  METHODS,
  CAPABILITIES,
  NEONAI_CAPABILITIES,
  REQUIRED_PEER_CAPABILITIES,
  ERROR_CODES,
  CHANNEL_STATES,
  DEFAULT_TIMEOUTS,
});
