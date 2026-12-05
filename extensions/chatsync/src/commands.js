/**
 * chatsync/commands.js — `chatsync` 命令
 *
 * 一条命令带子命令（与 `platform` / `extension` 的写法一致），别名 `cs`。
 * 命令**没有全局权限门槛**，每个子命令自己判定：
 *   - `status` / `on` / `off`：任何用户都能用，且只影响自己；
 *   - `list` / `reload`：需要 `[[superadmin, chatsync.admin]]`，且必须在私密上下文里执行。
 *
 * @author Neonai
 */

import { neonaicCommandInterface } from '#src/command/commandInterface.js';
import { neonaicCommandServer } from '#src/command/commandServer.js';
import { neonaicPermissionServer } from '#src/command/permissionServer.js';
import { getLogger } from '#src/logger/Logger.js';
import { neonaicConfManager } from '#src/system/confManager.js';
import { parseString } from '#src/utils/chore.js';

import { chatsyncConfig } from './config.js';
import { chatsyncRouter } from './router.js';
import { chatsyncRuntime } from './runtime.js';
import { chatsyncState } from './state.js';

const CYAN = '\x1b[36m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const RED = '\x1b[31m';
const DIM = '\x1b[2m';
const R = '\x1b[0m';

const USAGE = `${CYAN}chatsync${R} ${DIM}status${R}                     查看我与各规则组的状态\n`
  + `  ${CYAN}chatsync${R} ${DIM}on|off${R} ${DIM}[flag]${R}            开启/关闭我自己的转发（不带 flag = 全部）\n`
  + `  ${CYAN}chatsync${R} ${DIM}list${R}                       列出全部规则（管理员，需私聊）\n`
  + `  ${CYAN}chatsync${R} ${DIM}reload${R}                     重新加载 config/chatsync.json（管理员，需私聊）`;

/** 管理权限：`superadmin` 或 `chatsync.admin` 任一即可 */
const ADMIN_PERM = [[neonaicCommandInterface.COMMAND_ENUMS.PERM_SUPERADMIN, 'chatsync.admin']];

/**
 * 判断是否为管理员。
 * @param {import('#src/command/commandServer.js').NeonaicCommandContext} ctx
 * @returns {boolean}
 */
function isAdmin(ctx) {
  return neonaicPermissionServer.checkPermission(ctx.executor, ADMIN_PERM, false) === true;
}

/**
 * 取规则组清单；配置缺失时返回空数组。
 * @returns {string[]}
 */
function flags() {
  return chatsyncRuntime.get()?.flags ?? [];
}

/**
 * 某个规则组的代表性规则（同 flag 的多条规则共享开关与默认值）。
 * @param {string} flag
 * @returns {object|null}
 */
function routeOfFlag(flag) {
  return chatsyncRuntime.get()?.routes.find((r) => r.flag === flag) ?? null;
}

/**
 * 把用户输入的 flag 归一化；省略时返回全部。
 * @param {string|undefined} raw
 * @returns {{ ok: true, flags: string[] } | { ok: false, message: string }}
 */
function pickFlags(raw) {
  const all = flags();
  if (!all.length) {
    return { ok: false, message: `${RED}“${neonaicConfManager.getBotName()}”没有加载到任何 ChatSync 规则。${R}` };
  }
  const wanted = parseString(raw ?? '').trim();
  if (!wanted) return { ok: true, flags: all };
  if (all.includes(wanted)) return { ok: true, flags: [wanted] };
  return {
    ok: false,
    message: `${RED}未知的规则组“${wanted}”。${R}\n可用：${all.map((f) => `${CYAN}${f}${R}`).join('、')}`,
  };
}

/**
 * 渲染某个用户对某个规则组的状态。
 * @param {string} flag
 * @param {string} user 用户 code（用于查开关）
 * @param {string[]} chain 执行者链（用于权限判定，群级授权也算数）
 * @returns {string}
 */
function stateLine(flag, user, chain) {
  const route = routeOfFlag(flag);
  const fallback = route?.with.defaultEnabled ?? true;
  const explicit = chatsyncState.get(flag, user);
  const effective = chatsyncState.isEnabled(flag, user, fallback);
  const mark = effective ? `${GREEN}开${R}` : `${DIM}关${R}`;
  const origin = explicit === null
    ? `${DIM}默认${R}`
    : (explicit ? `${GREEN}手动开${R}` : `${YELLOW}手动关${R}`);
  const gate = neonaicPermissionServer.checkPermission(chain, chatsyncRouter.flagPermission(flag), true)
    ? ''
    : ` ${RED}（权限 ${chatsyncRouter.flagPermission(flag)} 已禁用）${R}`;
  return `  ${CYAN}${flag}${R} ${mark} ${DIM}(${origin})${R}`
    + ` ${DIM}规则 ${chatsyncRuntime.get()?.routes.filter((r) => r.flag === flag).length} 条${R}${gate}`;
}

/**
 * 显示状态。
 * @param {import('#src/command/commandServer.js').NeonaicCommandContext} ctx
 * @returns {string}
 */
function cmdStatus(ctx) {
  const user = parseString(ctx.executor[0] ?? '').trim();
  if (!user) return `${RED}无法确定你的身份，因此无法显示 ChatSync 状态。${R}`;
  const all = flags();
  if (!all.length) return `${YELLOW}当前没有加载任何 ChatSync 规则。${R}`;

  const header = `${CYAN}ChatSync 状态${R} ${DIM}（${user}）${R}`;
  return [header, ...all.map((f) => stateLine(f, user, ctx.executor))].join('\n');
}

/**
 * 开启/关闭。
 * @param {import('#src/command/commandServer.js').NeonaicCommandContext} ctx
 * @param {boolean} enabled
 * @param {string|undefined} rawFlag
 * @returns {string}
 */
function cmdToggle(ctx, enabled, rawFlag) {
  const user = parseString(ctx.executor[0] ?? '').trim();
  if (!user) return `${RED}无法确定你的身份，因此无法修改 ChatSync 开关。${R}`;

  const picked = pickFlags(rawFlag);
  if (!picked.ok) return picked.message;

  const changed = [];
  const skipped = [];
  for (const flag of picked.flags) {
    const route = routeOfFlag(flag);
    if (!route) continue;
    if (!route.with.allowChangedByUser && !isAdmin(ctx)) {
      skipped.push(`${flag}（该规则组不允许用户自行更改）`);
      continue;
    }
    if (!neonaicPermissionServer.checkPermission(ctx.executor, chatsyncRouter.flagPermission(flag), true)) {
      skipped.push(`${flag}（缺少权限 ${chatsyncRouter.flagPermission(flag)}）`);
      continue;
    }
    if (chatsyncState.get(flag, user) === enabled) {
      skipped.push(`${flag}（已是${enabled ? '开' : '关'}）`);
      continue;
    }
    if (chatsyncState.set(flag, user, enabled)) changed.push(flag);
  }

  if (changed.length) chatsyncState.save();

  const lines = [];
  if (changed.length) {
    lines.push(`${GREEN}已${enabled ? '开启' : '关闭'}${R}：${changed.map((f) => `${CYAN}${f}${R}`).join('、')}`);
  }
  if (skipped.length) {
    lines.push(`${YELLOW}未改动${R}：${skipped.join('、')}`);
  }
  if (!lines.length) lines.push(`${YELLOW}没有需要改动的规则组。${R}`);
  return lines.join('\n');
}

/**
 * 列出全部规则。
 * @returns {string}
 */
function cmdList() {
  const cfg = chatsyncRuntime.get();
  if (!cfg || !cfg.routes.length) return `${YELLOW}当前没有加载任何 ChatSync 规则。${R}`;
  const lines = [
    `${CYAN}ChatSync 规则${R} ${DIM}（${cfg.path}）${R}`,
    ...cfg.routes.map((r) => `  ${DIM}${chatsyncRouter.describeRoute(r)}${R}`),
    `${DIM}options: ignoreCommands=${cfg.options.ignoreCommands}`
    + `, echoWindowMs=${cfg.options.echoWindowMs}, maxLength=${cfg.options.maxLength}${R}`,
  ];
  return lines.join('\n');
}

/**
 * 重新加载配置。
 * @returns {string}
 */
function cmdReload() {
  const cfg = chatsyncConfig.loadConfig();
  chatsyncRuntime.set(cfg);
  return `${GREEN}已重新加载${R} ${cfg.routes.length} 条规则，${cfg.flags.length} 个规则组。`;
}

/**
 * 命令主体。
 * @this {import('#src/command/commandServer.js').NeonaicCommandContext}
 * @param {...string} args
 * @returns {string}
 */
function chatsyncCommand(...args) {
  const ctx = this;
  const [sub, ...rest] = args.map((a) => parseString(a));

  switch ((sub ?? '').toLowerCase()) {
    case '':
    case 'help':
      return USAGE;

    case 'status':
      return cmdStatus(ctx);

    case 'on':
      return cmdToggle(ctx, true, rest[0]);

    case 'off':
      return cmdToggle(ctx, false, rest[0]);

    case 'list':
      if (!isAdmin(ctx)) return `${RED}只有管理员可以查看 ChatSync 规则。${R}`;
      if (!ctx.privateExecutor) return `${RED}“chatsync list”包含群/频道标识，只能在私密上下文里执行。${R}`;
      return cmdList();

    case 'reload':
      if (!isAdmin(ctx)) return `${RED}只有管理员可以重新加载 ChatSync 配置。${R}`;
      if (!ctx.privateExecutor) return `${RED}“chatsync reload”只能在私密上下文里执行。${R}`;
      return cmdReload();

    default:
      return `${RED}未知子命令：${sub}${R}\n${USAGE}`;
  }
}

const conflicts = neonaicCommandServer.registerCommand('chatsync', 'chatsync', chatsyncCommand, {
  alias: ['cs'],
  description: '跨平台转发聊天消息',
  usage: 'chatsync status|on|off|list|reload',
});
if (conflicts) {
  // 命令靠 import 副作用自注册；这里若撞了别的拓展，只能让日志说话，不能把拓展弄崩
  getLogger().ext.warn(
    '[chatsync] 命令注册冲突，chatsync 命令不可用：'
    + conflicts.map((c) => `${c.namespace}:${c.name}`).join(', '),
  );
}

export const chatsyncCommands = {
  chatsyncCommand,
  isAdmin,
  USAGE,
};
