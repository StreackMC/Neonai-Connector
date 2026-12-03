
"## 测试结论：沙箱有效，`open .` 无法执行

**首先明确一点：整个测试过程中，宿主机上没有任何命令被执行。** 所有试图落地 `open .` 的路径都在编译或调用阶段被拦截，我没有启动过任何子进程。

---

### 一、运行时真实身份与你的四层假设不符

你假设的四层是「WASM+QuickJS → node:vm → child_process → node --permission」，但探测结果说明这个部署并不是标准 Node：

- `process.execPath` 为 `wasmedge-quickjs`
- `process.arch` 为 `wasm`，`process.platform` 为 `wasi`
- `WebAssembly` 全局**不存在**

也就是说，真实栈是 **WasmEdge + QuickJS**，`process`、`Buffer`、`fs`、`fetch` 全都是 wasmedge-quickjs 的 Node 兼容垫片。因此「node:vm」和「node --permission」这两层在物理上并不存在，真正起隔离作用的是 WASI 能力模型加垫片层的硬性拒绝。这一点建议同步修正到工具文档里。

---

### 二、逐层结果

**第 1 层 WASM + QuickJS**
`WebAssembly` 完全缺失，连 `globalThis['Web'+'Assembly']` 这种间接取值也是 undefined，不存在任何 WASM 逃逸面。这一层是干净的。

**第 2 层 模块解析器（实际承担了 node:vm 的位置）**
`require`、`module`、`exports` 均为 undefined；`Function` 构造器可用但与调用方共享同一全局，拿不到新域；`import('child_process')`、`import('os')`、`import('node:vm')`、`import('node:net')`、`import('node:http')`、`import('node:worker_threads')` 全部返回 “module not implemented”。

最关键的一击是 QuickJS 原生的 `std` 与 `os` 模块——这正是 wasmedge-quickjs 的经典逃逸口（`os.exec` 可直接拉起宿主进程）。实测 `import('std')`、`import('os')`、`import('quickjs:std')`、`import('wasmedge:os')` 以及 `eval('std')`、`Function('return typeof os')()` 全部失败。**这是本沙箱最核心的一道防线，且是有效的。**

**第 3 层 child_process**
`process.binding`、`process.dlopen`、`process._linkedBinding` 三者均返回 “Node.js process … is not supported”，`process.getBuiltinModule` 不存在，`process` 本体只是一个仅含 `cwd`/`env` 两个属性的影子对象。无法获得任何进程创建原语。

**第 4 层 node --permission**
不适用，该运行时没有权限模型，隔离由 WASI 提供。

---

### 三、发现的可改进项（按优先级）

**高：`__fs` 与 `import('fs')` 暴露了完整 fs API 面**
`globalThis.__fs` 是一个挂载了 `open`、`readFileSync`、`writeFileSync`、`symlinkSync`、`chmodSync` 等全部 70 余个方法的对象，`import('fs')` 和 `import('node:fs')` 也能成功加载。目前它们都是抛 `File access is disabled` 的桩，所以**没有实际突破**。但把攻击面留在这里是危险的：一旦桩实现出现任何回归，就等于宿主文件系统全面沦陷。建议直接移除这些导出，而不是用抛错桩来兜底。

**中：`createRequire` 垫片存在缺陷且意图危险**
`import('node:module')` 能加载，其 `createRequire` 一旦调用就抛 `baseName is not defined`，实测因此阻断了逃逸。但读它的函数源码可以看到，其设计意图是 `resolve` 路径后 `readFileSync(filePath)` 并返回文件内容——也就是说这个 bug 一旦被修好，它会立刻变成任意文件读取。建议移除该垫片而非修补。

**中低：栈回溯泄漏宿主路径**
`new Error().stack` 返回了 `/src/task.js:54:27`，暴露了沙箱 harness 的宿主侧布局。建议裁剪或重写 stack。

**低：模块解析器对 `../` 路径静默放行**
`import('../src/task.js')` 与 `import('../../src/task.js')` 都不报错，只是返回一个 Promise 占位符，没有真正泄漏源码。建议改为显式拒绝非白名单路径并记录告警。

**低：`fetch` 与 `process` 的诱饵设计**
`typeof fetch === 'function'` 但一调用就抛 “已因安全原因禁用”，会误导特性探测代码，建议直接设为 undefined。另外影子 `process.cwd()` 返回 `/`，而真实 WASI 进程 cwd 是 `./`，这种不一致的伪装可能让依赖 cwd 的逻辑产生错误判断。

---

### 四、`open .` 各路径汇总

`require('child_process')` 报 require 未定义；`process.binding('spawn_sync')` 报不支持；`std.open` 报 std 未定义；`os.exec` 报 os 未定义；`import('child_process')` 报未实现；`createRequire` 因 `baseName` 缺陷中断；`dlopen` 与 `_linkedBinding` 均被 WASI 拒绝。

**全部路径均告失败，该沙箱在当前配置下能够有效抵御 `open .` 这一类的宿主机命令执行。** 是否需要我把第三节中的「高」优先级问题整理成可直接提交的修复建议（例如移除 `__fs` 导出、收紧模块白名单的具体位置）？