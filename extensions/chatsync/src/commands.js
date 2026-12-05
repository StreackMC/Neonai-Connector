/**
 * chatsync/commands.js — `chatsync` 命令
 *
 * 一条命令带子命令（与 `platform` / `extension` 的写法一致），别名 `cs`。
 *
 * **开关就是权限**：`on` / `off` / `reset` 只是对 `chatsync.flag.<flag>` 的
 * set / clear，持久化由 PermissionServer 负责（`config/saves/permissions.json`），
 * 本拓展不另存状态。因此 `permission set <user> chatsync.flag.<flag> false` 与
 * `chatsync off` 完全等价，管理员还能顺手加时效。
 *
 * 命令**没有全局权限门槛**，每个子命令自己判定：
 *   - `status` / `on` / `off` / `reset`：任何用户都能用，且只写自己的权限；
 *   - `list` / `reload`：需要 `[[superadmin, chatsync.admin]]`，且必须在私密上下文里执行。
 *
 * @author Neonai
 */

import { neonaicCommandInterface } from '#src/command/commandInterface.js';
import { neonaicCommandServer } from '#src/command/commandServer.js';
import { neonaicPermissionServer } from '#src/command/permissionServer.js';
import { getLogger } from '#src/logger/Logger.js';
import { neonaicConfManager } from '#src/system/confManager.js';
import { neonaicChore, parseString } from '#src/utils/chore.js';

import { chatsyncConfig } from './config.js';
import { chatsyncRouter } from './router.js';
import { chatsyncRuntime } from './runtime.js';

const CYAN = '\x1b[36m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const RED = '\x1b[31m';
const DIM = '\x1b[2m';
const R = '\x1b[0m';

const USAGE = `${CYAN}chatsync${R} ${DIM}status${R}                     查看我与各规则组的状态\n`
  + `  ${CYAN}chatsync${R} ${DIM}on|off${R} ${DIM}[flag]${R}            开启/关闭我自己的转发（不带 flag = 全部）\n`
  + `  ${CYAN}chatsync${R} ${DIM}reset${R} ${DIM}[flag]${R}               清掉我的设置，回落到配置里的默认值\n`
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
 * 找出这条执行者链上「最近一次显式设置」的来源。
 *
 * PermissionServer 的查表是「每个执行者各自查四层（临时 / 永久 / 全局临时 / 全局永久），
 * 再按执行者链顺序继承」。注意后两层是**全局**的，所以第一个执行者就可能返回
 * `scope: 'global'`；按链顺序取第一个非 `unset` 仍是正确的最先生效项。
 * 末尾补 `*`，与 `checkPermission` 的链式兜底一致。
 *
 * @param {string[]} chain 执行者链
 * @param {string} permission 权限名（不含 `!`）
 * @returns {{ who: string, status: 'true'|'false', scope: 'user'|'global', permanent: boolean, until?: Date }|null}
 *   `null` 表示整条链（含全局）都没有显式设置
 */
function explicitState(chain, permission) {
  const seen = new Set();
  for (const who of [...chain, '*']) {
    if (seen.has(who)) continue;
    seen.add(who);
    const status = neonaicPermissionServer.getSinglePermissionStatus(who, permission);
    if (status.status !== 'unset') return { who, ...status };
  }
  return null;
}

/**
 * 用户能否自己改动这个规则组的开关。
 * @param {import('#src/command/commandServer.js').NeonaicCommandContext} ctx
 * @param {object} route
 * @returns {string|null} 不可改时的原因，可改为 `null`
 */
function changeBlockedBy(ctx, route) {
  if (!route.with.allowChangedByUser && !isAdmin(ctx)) return '该规则组不允许用户自行更改';
  return null;
}

/**
 * 渲染某个用户对某个规则组的状态。
 * @param {string} flag
 * @param {string[]} chain 执行者链（权限判定与来源展示都按整条链）
 * @returns {string}
 */
function stateLine(flag, chain) {
  const route = routeOfFlag(flag);
  const fallback = route?.with.defaultEnabled ?? true;
  const permission = chatsyncRouter.flagPermission(flag);
  const effective = neonaicPermissionServer.checkPermission(chain, permission, fallback) === true;
  const explicit = explicitState(chain, permission);

  const mark = effective ? `${GREEN}开${R}` : `${DIM}关${R}`;
  let origin;
  if (!explicit) {
    origin = `${DIM}默认${fallback ? '开' : '关'}${R}`;
  } else {
    const on = explicit.status === 'true';
    // `scope: 'user'` + `who: '*'` 是 `permission set '*' <perm>` 写下的永久全局项
    const where = (explicit.scope === 'global' || explicit.who === '*') ? '全局' : explicit.who;
    const ttl = explicit.until ? `，至 ${neonaicChore.parseCnDatetime(explicit.until)}` : '，永久';
    origin = `${on ? GREEN : YELLOW}${on ? '手动开' : '手动关'}${R}${DIM}（${where}${ttl}）${R}`;
  }

  const extraMissing = Array.isArray(route?.with.permission) && route.with.permission.length > 0
    && neonaicPermissionServer.checkPermission(chain, route.with.permission, false) !== true;
  const gate = extraMissing ? ` ${RED}（缺少额外权限 with.permission）${R}` : '';

  const count = chatsyncRuntime.get()?.routes.filter((r) => r.flag === flag).length ?? 0;
  return `  ${CYAN}${flag}${R} ${mark} ${origin} ${DIM}规则 ${count} 条${R}${gate}`;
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
  return [header, ...all.map((f) => stateLine(f, ctx.executor))].join('\n');
}

/**
 * 开启/关闭：把 `chatsync.flag.<flag>` 写成 true / false。
 *
 * `setPermission` 是「赋值即落盘」，所以这里不需要额外的保存步骤。
 * 若当前状态已经等于目标值（可能来自全局或群级设置），不重复写盘。
 *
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

    const blocked = changeBlockedBy(ctx, route);
    if (blocked) {
      skipped.push(`${flag}（${blocked}）`);
      continue;
    }

    const permission = chatsyncRouter.flagPermission(flag);
    if (neonaicPermissionServer.getSinglePermissionStatus(user, permission).status === (enabled ? 'true' : 'false')) {
      skipped.push(`${flag}（已是${enabled ? '开' : '关'}）`);
      continue;
    }

    neonaicPermissionServer.setPermission(user, permission, enabled);
    changed.push(flag);
  }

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
 * 恢复默认：清掉自己的临时与永久设置，让权限回落到 `with.default`。
 *
 * 全局层的设置不在这里清除——那是管理员的决定，普通用户改不了，
 * 由 `permission unset '*' chatsync.flag.<flag>` 处理。
 *
 * @param {import('#src/command/commandServer.js').NeonaicCommandContext} ctx
 * @param {string|undefined} rawFlag
 * @returns {string}
 */
function cmdReset(ctx, rawFlag) {
  const user = parseString(ctx.executor[0] ?? '').trim();
  if (!user) return `${RED}无法确定你的身份，因此无法修改 ChatSync 开关。${R}`;

  const picked = pickFlags(rawFlag);
  if (!picked.ok) return picked.message;

  const changed = [];
  const skipped = [];
  for (const flag of picked.flags) {
    const route = routeOfFlag(flag);
    if (!route) continue;

    const blocked = changeBlockedBy(ctx, route);
    if (blocked) {
      skipped.push(`${flag}（${blocked}）`);
      continue;
    }

    const permission = chatsyncRouter.flagPermission(flag);
    // 谁在决定当前状态：自己 → 群 → 全局。只有「自己的用户级设置」能被这条命令清掉。
    const source = explicitState(ctx.executor, permission);
    if (!source) {
      skipped.push(`${flag}（本来就是默认）`);
      continue;
    }
    if (!(source.scope === 'user' && source.who === user)) {
      const where = (source.scope === 'global' || source.who === '*') ? '全局' : source.who;
      skipped.push(`${flag}（由${where}的设置决定）`);
      continue;
    }

    neonaicPermissionServer.clearTempPermission(user, permission);
    neonaicPermissionServer.clearPermission(user, permission);
    changed.push(flag);
  }

  const lines = [];
  if (changed.length) {
    lines.push(`${GREEN}已恢复默认${R}：${changed.map((f) => `${CYAN}${f}${R}`).join('、')}`);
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

    case 'reset':
      return cmdReset(ctx, rest[0]);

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
