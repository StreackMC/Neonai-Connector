import { neonaicCommandInterface } from "#src/command/commandInterface.js";
import { neonaicCommandServer } from "#src/command/commandServer.js";
import { neonaicPermissionServer } from "#src/command/permissionServer.js";
import { neonaicAI } from "#src/message/ai.js";
import * as frag from "#src/message/messageFragment.js";
import { neonaicConfManager } from "#src/system/confManager.js";
import { neonaicLifeCycleManager } from "#src/system/lifeCycleManager.js";
import { neonaicChore, parseString } from "#src/utils/chore.js";
import { neonaicNetwork } from "#src/utils/io.js";
import { neonaicMath, NeonaicMatrix } from '#src/utils/math.js';
import { NeonaicIllegalStateError, NeonaicNetworkError } from "#src/utils/NeonaicNewableError.js";
import { NeonaicUriMeta } from "#src/utils/NeonaicUriMeta.js";
import z from "zod";
import { platform, release, tmpdir } from 'node:os';
const [registerAITool, registerCommand] = [neonaicAI.registerAITool, neonaicCommandServer.registerCommand];

// --- 常量枚举

const NS = 'neonaic';
const CMD_PERM = {
  /** 仅包含命令名的权限 */
  only_name: (name) => ['neonaic.command.' + name],
  /** 包含命令名的权限+管理员+超级管理员 */
  op_only: (name) => [['neonaic.command.' + name, neonaicCommandInterface.COMMAND_ENUMS.PERM_ADMIN, neonaicCommandInterface.COMMAND_ENUMS.PERM_SUPERADMIN]],
  /** 包含命令名的权限+超级管理员 */
  superop_only: (name) => [['neonaic.command.' + name, neonaicCommandInterface.COMMAND_ENUMS.PERM_SUPERADMIN]],
};

// --- 一些工具

// 带有缓存地获取外网可达性

/**
 * @typedef {Object} NeonaicTInternetReachableStatus
 * @property {number} timestamp - 缓存时间戳
 * @property {Readonly<{name: string, ok: boolean}[]>} result - 请求结果
*/

const internetReachable = {
  /** @type {Readonly<NeonaicTInternetReachableStatus>} */
  _cache: Object.freeze({
    timestamp: 0,
    result: Object.freeze([]),
  }),

  async updateAndGet() {
    if (Date.now() - this._cache.timestamp < 60e3/* 60秒 */) { return this._cache; };

    const fetches = [
      ["Streack", neonaicNetwork.fetch("https://streack.top/assets/search-suggestion.json", 5000, { mode: 'blacklist', list: [] })],
      ["Github", neonaicNetwork.fetch("https://github.com/StreackMC/Neonai-Connector/blob/main/README.md", 5000, { mode: 'blacklist', list: [] })],
      ["Bilibili", neonaicNetwork.fetch("https://space.bilibili.com/1987247870", 5000, { mode: 'blacklist', list: [] })],
    ];

    const results = await Promise.all(
      fetches.map(([name, promise]) => {
        return promise.then((res) => ({ name, ok: res.ok })).catch(() => ({ name, ok: false }));
      })
    );

    this._cache = Object.freeze({
      timestamp: Date.now(),
      result: Object.freeze(results),
    });

    return this._cache;
  }
};

// --- 注册命令与工具

const ai = () => {
  registerAITool(NS, 'webfetch', {
    description: "从指定地址获取Web内容",
    inputSchema: z.object({
      address: z.string().describe("目标 URI，协议头缺失时视作http。"),
      timeout: z.int().describe("可接受的超时时间，不得超过5000ms，默认5000ms。"),
    }),
    execute: async ({ address, timeout }, ctx) => {
      try {
        // 封禁
        if (neonaicPermissionServer.checkPermissionFromContext(ctx.neonaic, 'neonaic.toolcall.webfetch', true) === false) {
          throw new NeonaicIllegalStateError("与你对话的用户没有权限使用此工具", ctx.neonaic.executor);
        }

        // 请求
        const result = await neonaicNetwork.fetch(
          await NeonaicUriMeta.resolve(address, {}),
          neonaicMath.clamp(neonaicMath.assertNoNaNOrElse(neonaicMath.toNumber(timeout), 5000), 1, 5000),
          { allow_lan: false }
        );

        // 判断内置阻止
        const neonaicTag = result.headers.get("x-neonaic-status");
        if (neonaicTag == 'aborted:intranet') throw new NeonaicNetworkError("试图访问内网", result);
        if (neonaicTag == 'aborted:filter') throw new NeonaicNetworkError("安全原因不得访问该地址", result);

        // 处理结果
        if (result.ok) {
          return `<${result.type.toString()}>${await result.text()}</>`;
        } else {
          throw new NeonaicNetworkError(`远程返回HTTP代码${result.status}`, result);
        }
      } catch (error) {
        return `未能获取目标地址内容：${error?.message || "未知原因"}`;
      }
    },
  });

  registerAITool(NS, 'time', {
    description: "获取指定时区的时间信息",
    inputSchema: z.object({
      country: z.string().describe("目标时区的ISO国家代码，用于文本格式化；传空值为默认，可以假定与用户时区相同"),
      tz: z.string().describe("目标时区的偏移量，如\"+8\"和\"-4\"；传空值为默认，可以假定与用户时区相同；无偏移需传\"UTC\""),
    }),
    execute: async ({ country, tz }, ctx) => {
      const d = new Date();
      return d.toLocaleString([parseString(country), "zh-CN"], { timeZone: (tz || "+8") });
    },
  });

  registerAITool(NS, 'stringlength', {
    description: "获取输入文本的长度",
    inputSchema: z.object({
      text: z.string().describe("待判断文本"),
    }),
    execute: async ({ text }, ctx) => parseString(text).length,
  });

  registerAITool(NS, 'calc', {
    description: '计算指定的算式。支持四则运算、幂、根号、取模、对数、阶乘、括号，以及常用科学常量与隐式乘法（如 2π、3(1+2)）',
    inputSchema: z.object({
      expression: z.string().describe(
        '一个算式，例如 "1+2*3-4"。'
        + '运算符：+ - * / ^ % ! ( )；√/∛ 表示平方根/立方根（^n√ 或 ³√ 表示 n 次方根）；'
        + 'ln/lg 表示自然对数/常用对数（如 ln2；换底写 lg8/lg2）；! 是后缀阶乘（如 5!、2^3! = 64）。'
        + '常量区分大小写：π/pi、e、φ/phi、c（光速）、R、F、α、mppme 等，完整列表见 neonaicMath.constants 与 neonaicMath.highPrecisionConstants；'
        + '高精常量（NA、h、ε0…）只有在传了 precision 时才可用，且 precision 要足够大（例如 h 至少要 34 位小数）。'
      ),
      precision: z.int().optional().describe(
        '可选：高精模式的小数位数（1..200）。传了就用 BigInt 定点运算并返回十进制字符串，'
        + '可解析 NA、h、ε0 等常量（CODATA 2022 值），但只支持整数指数与整数阶乘，且会降低运算速度；'
        + '不传则用浮点（约 15 位有效数字）。precision 过小、无法表示极小的常量时会报错并提示所需位数'
      ),
    }).describe('要计算的算式'),
    execute: ({ expression, precision }, ctx) => {
      try {
        const result = neonaicMath.calc(expression, {
          mod: true,
          power: true,
          root: true,
          log: true,
          factorial: true,
          science: precision,
        });
        // 高精模式返回整指存储，转成十进制文本；浮点模式直接用 number
        return typeof result === 'number' ? result : neonaicMath.decimalToString(result);
      } catch (error) {
        // 把具体原因回给模型，它才有机会自己改正（"未知的常量 xyz" 比笼统的"无法计算"有用）
        return `无法计算：${error?.message || '未知原因'}`;
      }
    },
  });

  registerAITool(NS, 'matrix', {
    description: '评估指定的矩阵，返回矩阵的秩、行列式结果等信息',
    inputSchema: z.object({
      data: z.string().describe('以 CSV 格式表达的矩阵：同一行元素用英文逗号分隔，行之间用换行分隔'),
      cols: z.int().describe('矩阵列数'),
      rows: z.int().describe('矩阵行数'),
    }).describe('矩阵参数与数据来源'),
    outputSchema: z.object({
      rank: z.number().optional().describe('矩阵的秩'),
      fullrank: z.boolean().optional().describe('是否为满秩矩阵'),
      squared: z.boolean().optional().describe('是否为方阵'),
      determinant: z.number().optional().describe('矩阵的行列式值（仅方阵有）'),
      inverse: z.string().optional().describe('矩阵的逆矩阵（仅方阵且可逆时有，CSV 格式）'),
      singular: z.boolean().optional().describe('是否奇异（仅方阵有；奇异矩阵没有逆）'),
      info: z.string().optional().describe('评估失败时的提示信息'),
    }).describe('矩阵评估结果'),
    execute: ({ data, cols, rows }, ctx) => {
      try {
        // 行分隔符容忍换行与分号（表格软件常导出分号作行分隔）
        const text = parseString(data).replace(/[;；]/g, '\n');
        const rowCount = neonaicMath.toNumber(rows, false);
        const colCount = neonaicMath.toNumber(cols, false);

        // 先核对形状。NeonaicTable 对不齐的数据是「截断 / 补空」，不核对的话
        // 缺列会被补成 0 后照常算出一个看起来正常的错答案。
        const lines = text.split('\n').filter((line) => line.trim() !== '');
        const widths = lines.map((line) => line.split(',').length);
        if (lines.length !== rowCount || widths.some((w) => w !== colCount)) {
          return {
            info: `数据形状与声明不符：声明 ${rowCount} 行 ${colCount} 列，实际 ${lines.length} 行`
              + `（各行列数：${widths.join(' / ') || '空'}）。请用英文逗号分隔同一行的元素、换行分隔各行。`,
          };
        }

        // 单元格必须是数字。toNumber 会把无法解析的内容静默变成 0，
        // 那样会算出一个「看起来正常」的错答案，宁可在这里明确拒绝。
        const cells = lines.flatMap((line) => line.split(','));
        const badCell = cells.find((cell) => cell.trim() === '' || Number.isNaN(Number(cell)));
        if (badCell !== undefined) {
          return { info: `存在无法解析为数字的单元格：${JSON.stringify(badCell)}` };
        }

        const matrix = new NeonaicMatrix(lines.map((line) => line.split(',').map(Number)), 'array[]');
        const result = {
          squared: matrix.squared,
          rank: matrix.rank,
          fullrank: matrix.fullrank,
        };
        // 非方阵没有行列式与逆
        if (!matrix.squared) return result;

        const determinant = matrix.det();
        const inverse = matrix.inverse();
        return {
          ...result,
          determinant,
          singular: determinant === 0,
          // 奇异矩阵没有逆。inverse() 此时返回 NaN，塞进输出会污染结果，直接省掉该字段
          ...(Number.isNaN(inverse) ? {} : { inverse: inverse.toCsv() }),
        };
      } catch (error) {
        return {
          info: `无法评估矩阵：${error?.message || "未知原因"}`,
        };
      }
    },
  });
};

const cmd = () => {
  const FONT_TEST = [
    "中国智造，慧及全球",
    "A quick fox jumps over a lazy dog",
  ];
  registerCommand(NS, 'markdown', () => {
    return new frag.NeonaicMessage([
      new frag.NeonaicHeadingMsgFrag("一级标题", 1),
      new frag.NeonaicHeadingMsgFrag("二级标题", 2),
      new frag.NeonaicHeadingMsgFrag("三级标题", 3),
      new frag.NeonaicHeadingMsgFrag("四级标题", 4),
      new frag.NeonaicHeadingMsgFrag("五级标题", 5),
      new frag.NeonaicHeadingMsgFrag("六级标题", 6),
      new frag.NeonaicTextMsgFrag("普通 " + FONT_TEST.join(''), {}),
      new frag.NeonaicBrMsgFrag(),
      new frag.NeonaicTextMsgFrag("粗体" + FONT_TEST.join(''), { bold: true }),
      new frag.NeonaicBrMsgFrag(),
      new frag.NeonaicTextMsgFrag("斜体" + FONT_TEST.join(''), { italic: true }),
      new frag.NeonaicBrMsgFrag(),
      new frag.NeonaicTextMsgFrag("删除线" + FONT_TEST.join(''), { strikethrough: true }),
      new frag.NeonaicBrMsgFrag(),
      new frag.NeonaicInlineCodeMsgFrag("行内代码 " + FONT_TEST.join('')),
      new frag.NeonaicBrMsgFrag(),
      new frag.NeonaicTextMsgFrag("非标下划线 文本" + FONT_TEST.join(''), { underline: true }),
      new frag.NeonaicDividerMsgFrag(),
      new frag.NeonaicLinkMsgFrag("https://github.com/StreackMC/Neonai-Connector", "链接"),
      new frag.NeonaicOrderedListMsgFrag(["有序列表项 1", "Ordered List Item 2", ...FONT_TEST]),
      new frag.NeonaicUnorderedListMsgFrag(["无序列表项 1", "Unordered List Item 2", ...FONT_TEST]),
      new frag.NeonaicCheckboxMsgFrag([{ checked: false, content: "未选中复选框" }, { checked: true, content: "选中复选框" }]),
      new frag.NeonaicCodeMsgFrag(`for (var i = 0; i < 3; i++) {\n  setTimeout(() => console.log(i), 0);\n}`, 'javascript'),
      new frag.NeonaicBlockquoteMsgFrag("引用内容"),
    ]);
  }, {
    permissions: CMD_PERM.op_only('markdown'),
    alias: ['md'],
    description: "返回一串 Markdown 消息，用于测试 Markdown 消息是否正常"
  });

  registerCommand(NS, 'zanwo', () => {
    return `“${neonaicConfManager.getBotName()}”经历了*那次事情*以后就不会这么干啦……真的很抱歉说是……`;
  }, {
    description: "…… @deprecated",
    permissionDefault: true
  });

  registerCommand(NS, 'muteme', () => {
    return `“${neonaicConfManager.getBotName()}”现在并没有「世界之外的力量」来逗你……`;
  }, {
    description: "…… @deprecated",
    permissionDefault: true
  });

  registerCommand('neonaic', 'ping', async function () {
    const internet = internetReachable.updateAndGet();
    const isDetailVisible = neonaicPermissionServer.checkPermissionFromContext(this, [[neonaicCommandInterface.COMMAND_ENUMS.PERM_SUPERADMIN, "neonaic.commmand.version.detailed"]]);

    // ---- 格式化字符 ----
    const B = neonaicLifeCycleManager.ANSI.bold;
    const C = neonaicLifeCycleManager.ANSI.cyan;
    const D = neonaicLifeCycleManager.ANSI.dim;
    const R = neonaicLifeCycleManager.ANSI.reset;

    // ---- 运行时读取 ----
    const nodeVer = process.version;
    const osVer = platform() + ' ' + release();
    const cwd = process.cwd();
    const tmp = tmpdir();

    // ---- 管理员可见附加信息 ----
    const AdditionalSysLine = isDetailVisible ? ([
      `${B}Node.js版本：${R}${nodeVer}`,
      `${B}操作系统：${R}${osVer}`,
      `${B}工作目录：${R}${cwd}`,
      `${B}PID：${R}${process.pid}`,
      `${B}父进程PID：${R}${process.ppid}`,
      `${B}内存：${R}已用${neonaicChore.parseStorageText(process.memoryUsage().rss)}`,
      `${B}临时目录：${R}${tmp}`,
      `${B}调试模式：${R}${neonaicLifeCycleManager.DEBUGING ? '✓ 已启用' : '× 未启用'}`,
    ].join('\n')) : '';

    // ---- 构造外网可达性结果 ----
    let internetStatus = ['网络可达性：'];
    let scores = 0;
    (await internet).result.forEach(({ name, ok }) => {
      if (isDetailVisible) internetStatus.push(`- ${B}${name}：${R}${ok ? '✓ 可达' : '× 不可达'}`);
      if (ok) scores++;
    });
    if (scores === 0) {
      internetStatus[0] += (`${D}× 均无法访问${R}`);
    } else if (scores < (await internet).result.length) {
      internetStatus[0] += (`${D}⚠ 部分不可达${R}`);
    } else {
      internetStatus[0] += (`${D}✓ 全部可用${R}`);
    }

    return [
      "Pong!",
      `${B}Neonaic版本：${R}${neonaicLifeCycleManager.APP_VERSION}`,
      `${B}已运行：${R}${neonaicChore.parseDuration2Text(neonaicLifeCycleManager.KEEP_ALIVE_INTERVAL_MS)}`,
      AdditionalSysLine,
      '',
      ...internetStatus,
    ].join('\n');
  }, {
    description: '获取 Neonai Connector 的运行状态',
    permissions: ['neonaic.command.ping'],
    permissionDefault: true,
  });
};

export const neonaicUtilsSupport = {
  register: () => {
    ai();
    cmd();
  },
};