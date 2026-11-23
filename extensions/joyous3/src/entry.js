/**
 * extensions/joyous3 — 把 Minecraft（Joyous Plugin v3）变成一个**规范聊天平台**
 *
 * ── 定位 ──
 * 本拓展**不再**自己管理「消息业务」：命令解析、AI 判定、权限、事件广播全部交给内核。
 * 它只做两件事：
 *   1. 传输：维护与 Joyous 的 UDS 长连接（握手 / 心跳 / 指数退避重连）
 *   2. 翻译：`chat.publish` ↔ `NeonaicMessage`，`sendMsg` → `chat.toMc`
 *
 * 这正是 qqbot 的分工：平台类只负责「把 SDK 协议翻成内核消息」，生命周期由
 * `PlatformManager` 按 profile 驱动。与 qqbot 的唯一区别是「SDK」换成了自研协议。
 *
 * ── 多实例 ──
 * `secret.json.platforms[]` 里每个 `type: "joyous"` 的项都会各 `new PlatformJoyous(name)` 一次。
 * 因此本类**不得**持有任何模块级连接状态；所有字段都是实例私有。
 * UDS 端点按 profile 派生，两个实例不会抢同一个 socket。
 *
 * 协议文档：../../PROTOCOL-V3.md
 */

import z from 'zod';

import { neonaicCommandInterface } from '#src/command/commandInterface.js';
import { neonaicCommandServer } from '#src/command/commandServer.js';
import { getLogger } from '#src/logger/Logger.js';
import { neonaicAI } from '#src/message/ai.js';
import { NeonaicMessage } from '#src/message/messageFragment.js';
import { NeonaiPlatform } from '#src/platform/platformInterface.js';
import { neonaicPlatformManager } from '#src/platform/platformManager.js';
import { neonaicConfManager } from '#src/system/confManager.js';
import { parseString } from '#src/utils/chore.js';

import { joyous3Config } from './config.js';
import { joyous3Convert } from './convert.js';
import { joyous3Dispatch } from './dispatch.js';
import { joyous3Constants as C } from './protocol/constants.js';
import { Joyous3UdsLink } from './protocol/uds.js';
import { joyous3Registry } from './registry.js';
import { joyous3Status } from './status.js';
import { formatDateTime } from './utils.js';

/** 拓展自述版本；由 onEnable 从 manifest 读入，供握手使用 */
let extensionVersion = '0.1.0';

/** 命令与 AI 工具的命名空间。刻意与 v2 的 `joyous` 区分，便于灰度期两版并存。 */
const NS = 'joyous3';

/**
 * 一个 MC 服务器 = 一个 `PlatformJoyous` 实例。
 */
export class PlatformJoyous extends NeonaiPlatform {
  static type = 'joyous';

  /** @type {object|null} 归一化后的 profile 配置 */
  #cfg = null;
  /** @type {Joyous3UdsLink|null} */
  #link = null;
  /** @type {{ handleChatPublish: (payload: object) => Promise<object> }|null} */
  #dispatcher = null;

  /**
   * @param {string} profile profile 名
   */
  constructor(profile) {
    super(profile);
    // 登记实例供命令 / AI 工具按名字反查。登记的是引用，不含连接状态。
    joyous3Registry.add(profile, this);
  }

  /** 当前配置（未启动时为 null） @returns {object|null} */
  get config() { return this.#cfg; }

  /** 传输链路（未启动时为 null） @returns {Joyous3UdsLink|null} */
  get link() { return this.#link; }

  /** 是否已启动 @returns {boolean} */
  get running() { return this.#link !== null; }

  /**
   * 启动：装配传输 + 注册 `chat.publish` 处理器。
   * @returns {Promise<{ close: () => Promise<void> }>}
   */
  async start() {
    // 幂等：PlatformManager 某些路径可能重复调用
    if (this.#link) {
      getLogger().platP.warn(`[joyous3/${this.profile}] 已在运行，忽略重复启动`);
      return { close: () => this.stop() };
    }

    const cfg = joyous3Config.loadProfileConfig(this.profile);
    for (const issue of cfg.issues) {
      getLogger().platP.warn(`[joyous3/${this.profile}] 配置问题：${issue}`);
    }

    const self = {
      name: neonaicConfManager.getBotName(),
      // 副名：profile 优先，缺省回退 main.json；@ 判定也用它
      subname: cfg.subname || neonaicConfManager.getBotSubName() || '',
      version: extensionVersion,
      capabilities: [...C.NEONAI_CAPABILITIES],
    };

    this.#cfg = cfg;
    this.#dispatcher = joyous3Dispatch.createDispatcher({
      profile: this.profile,
      getConfig: () => this.#cfg,
      logger: getLogger().platP,
    });

    const link = new Joyous3UdsLink({
      profile: this.profile,
      path: cfg.uds.path,
      pipe: cfg.uds.pipe,
      mode: cfg.uds.mode,
      self,
      minVersion: cfg.protoMin,
      requiredCapabilities: C.REQUIRED_PEER_CAPABILITIES,
      timeouts: cfg.uds.timeouts,
      reconnect: cfg.uds.reconnect,
      log: getLogger().platP,
      methods: {
        [C.METHODS.CHAT_PUBLISH]: (payload) => this.#dispatcher.handleChatPublish(payload),
      },
    });

    this.#link = link;
    link.start();

    getLogger().platP.info(
      `[joyous3/${this.profile}] 已启动：端点 ${cfg.uds.path}，`
      + `展示名“${cfg.serverName}”，握手最低 v${cfg.protoMin}，AI ${cfg.useAI ? '开' : '关'}`,
    );

    return { close: () => this.stop() };
  }

  /**
   * 停止：关闭链路与重连定时器。
   * @returns {Promise<void>}
   */
  async stop() {
    const link = this.#link;
    this.#link = null;
    this.#dispatcher = null;
    if (link) {
      link.stop();
      getLogger().platP.info(`[joyous3/${this.profile}] 已停止`);
    }
  }

  /**
   * 向 MC 侧发送一条消息。
   *
   * `who` 形如 `jUSR#<uuid>@<profile>` 或 `jGRP#<channel>@<profile>`：
   * `@<profile>` 用于确认「这条消息确实属于本实例」，与 qqbot 的 botId 校验同义。
   *
   * @param {string} who
   * @param {...*} msg
   * @returns {Promise<string>}
   */
  async sendMsg(who, ...msg) {
    const botName = neonaicConfManager.getBotName();
    const target = parseTarget(who);

    if (!target) {
      return `“${botName}”无法发送消息：目标“${parseString(who)}”格式不正确`
        + '（应形如 jUSR#<uuid>@<profile> 或 jGRP#<channel>@<profile>）。';
    }
    if (target.profile && target.profile !== this.profile) {
      return `“${botName}”无法向“${parseString(who)}”发送消息：`
        + `目标 profile 为“${target.profile}”，当前实例为“${this.profile}”。`;
    }

    const link = this.#link;
    if (!link?.ready) {
      return `“${botName}”暂时无法向“${target.id}”发送消息：`
        + `Joyous Profile“${this.profile}”的桥接通道未就绪。`;
    }

    const content = new NeonaicMessage(msg.length === 1 ? msg[0] : msg);
    const text = joyous3Convert.toPlainText(content);
    if (!text) return `“${botName}”没有可发送的内容（消息为空）。`;

    try {
      const result = await link.request(C.METHODS.CHAT_TO_MC, {
        profile: this.profile,
        target: { kind: target.kind, id: target.id },
        channel: target.kind === 'channel' ? target.id : 'direct',
        message: text,
        visibility: target.kind === 'user' ? 'private' : 'public',
        ts: Date.now(),
      }, this.#cfg?.uds?.timeouts?.REQUEST);

      this.logMsgOut('Command:', `to=${target.id} | msg=`, text);
      return result?.rendered === false
        ? `“${botName}”已把消息交给“${this.profile}”，但对端报告未渲染。`
        : `“${botName}”已向“${target.id}”发送消息。`;
    } catch (e) {
      return `“${botName}”无法向“${target.id}”发送消息，因为“${e?.message ?? e}”。`;
    }
  }

  /**
   * 查询该 profile 对应服务器的状态。
   * @param {string} [address]
   * @returns {Promise<string>}
   */
  async describeServer(address) {
    const cfg = this.#cfg;
    if (!cfg) return `Joyous Profile“${this.profile}”尚未启动。`;
    if (!cfg.status.enabled) return `Joyous Profile“${this.profile}”未启用状态查询（status.enabled = false）。`;
    if (!this.#link?.ready) {
      return `无法查询“${cfg.serverName}”的状态：桥接通道未就绪`
        + `${this.#link?.lastError ? `（${this.#link.lastError}）` : ''}。`;
    }

    const result = await joyous3Status.queryStatus(
      this.#link,
      cfg.status.timeoutMs,
      parseString(address ?? '').trim(),
    );
    return joyous3Status.renderStatus(result, cfg.serverName, cfg.status.maxPlayerListed);
  }

  /**
   * 查询该 profile 对应服务器的世界信息。
   * @param {string} [address]
   * @returns {Promise<string>}
   */
  async describeWorld(address) {
    const cfg = this.#cfg;
    if (!cfg) return `Joyous Profile“${this.profile}”尚未启动。`;
    if (!this.#link?.ready) return `无法获取世界信息：桥接通道未就绪。`;

    const result = await joyous3Status.queryStatus(
      this.#link,
      cfg.status.timeoutMs,
      parseString(address ?? '').trim(),
    );
    return result.ok ? joyous3Status.formatWorldMeta(result.data) : '无法获取，请求失败。';
  }

  /**
   * 供 `/joyous3:bridge` 展示的多行状态。
   * @returns {string}
   */
  describeLink() {
    const cfg = this.#cfg;
    const link = this.#link;
    const lines = [`· ${this.profile}（${cfg?.serverName ?? this.profile}）`];

    if (!cfg) {
      lines.push('  尚未启动');
      return lines.join('\n');
    }

    lines.push(`  配置：端点 ${cfg.uds.path}，握手 ${cfg.uds.mode}，最低协议 v${cfg.protoMin}`);
    if (!link) {
      lines.push('  运行：已停止');
      return lines.join('\n');
    }

    const s = link.status;
    lines.push(`  运行：${s.state}${s.ready ? '' : '（未就绪）'}，累计失败 ${s.attempts} 次`);
    if (s.peer) {
      lines.push(
        `  对端：${s.peer.role}/${s.peer.name} v${s.peer.version}`
        + `（协议 v${s.peer.v}，副名 ${s.peer.subname || '无'}，能力 ${s.peer.capabilities.join(', ') || '无'}）`,
      );
    }
    if (s.lastError) lines.push(`  最近错误：${s.lastError}`);
    if (s.nextRetryAt) lines.push(`  下次重连：${formatDateTime(s.nextRetryAt)}`);
    return lines.join('\n');
  }
}

// =====================================================================
// 命令（模块顶层注册一次，与 profile 数量无关）
// =====================================================================

neonaicCommandServer.registerCommand(NS, 'mc', async function (profileArg) {
  const picked = joyous3Config.resolveProfileArg(profileArg);
  if (!picked.ok) return picked.message;
  const platform = joyous3Registry.get(picked.profile);
  if (!platform) return `Joyous Profile“${picked.profile}”尚未注册。`;
  return platform.describeServer();
}, {
  description: '查询 Joyous 服务器的在线状态（按 profile 选择服务器）',
  usage: 'mc [profile]',
  permissions: [`${NS}.command.mc`],
  permissionDefault: true,
});

neonaicCommandServer.registerCommand(NS, 'bridge', function (profileArg) {
  const wanted = parseString(profileArg ?? '').trim();
  if (wanted) {
    const platform = joyous3Registry.get(wanted);
    if (!platform) {
      const all = joyous3Registry.list();
      return all.length
        ? `没有名为“${wanted}”的 Joyous Profile。可用的有：${all.join('、')}`
        : '当前没有任何 Joyous Profile。';
    }
    return `Joyous 桥接状态：\n${platform.describeLink()}`;
  }

  const entries = joyous3Registry.entries();
  if (!entries.length) {
    return '当前没有任何 Joyous Profile（请在 secret.json 的 platforms[] 里配置 type 为 "joyous" 的项）。';
  }
  return [
    `Joyous 桥接状态（${entries.length} 个 profile）：`,
    ...entries.map(([, platform]) => platform.describeLink()),
  ].join('\n');
}, {
  description: '查看 Joyous v3 桥接通道状态（不指定 profile 时列出全部）',
  usage: 'bridge [profile]',
  permissions: [[
    neonaicCommandInterface.COMMAND_ENUMS.PERM_ADMIN,
    neonaicCommandInterface.COMMAND_ENUMS.PERM_SUPERADMIN,
  ]],
});

// =====================================================================
// AI 工具
// =====================================================================

neonaicAI.registerAITool(NS, 'serverStatus', {
  description: '查询 Minecraft 服务器在线状态（TPS、在线玩家数、玩家列表、下次更新时间等）。',
  inputSchema: z.object({
    profile: z.string().optional().describe('Joyous Profile 名；只有一个服务器时可省略。'),
  }),
  execute: async ({ profile }) => {
    const picked = joyous3Config.resolveProfileArg(profile);
    if (!picked.ok) return picked.message;
    const platform = joyous3Registry.get(picked.profile);
    return platform ? platform.describeServer() : `Joyous Profile“${picked.profile}”尚未注册。`;
  },
});

neonaicAI.registerAITool(NS, 'worldMeta', {
  description: '查询 Minecraft 世界的天气与时间。',
  inputSchema: z.object({
    profile: z.string().optional().describe('Joyous Profile 名；只有一个服务器时可省略。'),
  }),
  execute: async ({ profile }) => {
    const picked = joyous3Config.resolveProfileArg(profile);
    if (!picked.ok) return picked.message;
    const platform = joyous3Registry.get(picked.profile);
    return platform ? platform.describeWorld() : `Joyous Profile“${picked.profile}”尚未注册。`;
  },
});

// =====================================================================
// 拓展生命周期（平台实例的启停由 PlatformManager 负责）
// =====================================================================

/**
 * 拓展启用钩子：只记录版本号，供握手自述使用。
 * @this {import('#src/extension/extLoader.js').NeonaicExtItem}
 * @param {{ manifest?: Object }} [ctx]
 */
export function onEnable(ctx) {
  try {
    const manifest = ctx?.manifest;
    const meta = (typeof manifest?.getSection === 'function')
      ? manifest.getSection('meta')
      : manifest?.meta;
    const version = meta?.version;
    if (Array.isArray(version) && version.length > 1) extensionVersion = String(version[1]);
  } catch {
    // 仅用于自述，读不到就用兜底值
  }
}

/**
 * 拓展卸载钩子：停掉本拓展创建的所有链路（PlatformManager 的 closer 可能已失效）。
 */
export function onDisable() {
  for (const [, platform] of joyous3Registry.entries()) {
    try {
      platform.stop();
    } catch { /* 停止失败不阻断卸载 */ }
  }
}

/**
 * 解析 `jUSR#<id>@<profile>` / `jGRP#<id>@<profile>`。
 * @param {*} who
 * @returns {{ kind: 'user'|'channel', id: string, profile: string }|null}
 */
function parseTarget(who) {
  const raw = parseString(who).trim();
  if (!raw) return null;

  const at = raw.lastIndexOf('@');
  const idPart = at >= 0 ? raw.slice(0, at) : raw;
  const profile = at >= 0 ? raw.slice(at + 1) : '';

  const hash = idPart.indexOf('#');
  if (hash <= 0) return null;

  const prefix = idPart.slice(0, hash);
  const id = idPart.slice(hash + 1).trim();
  if (!id) return null;

  const kind = prefix.toUpperCase() === 'JUSR' ? 'user'
    : prefix.toUpperCase() === 'JGRP' ? 'channel'
      : null;
  if (!kind) return null;

  return { kind, id, profile };
}

// 注册即建实例：PlatformManager 会为每个 type 为 joyous 的 profile 各 new 一次
neonaicPlatformManager.registerPlatform(PlatformJoyous);
