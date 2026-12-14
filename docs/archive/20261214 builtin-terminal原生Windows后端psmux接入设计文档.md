## 背景

### 现状与问题

`builtin:terminal` 目前仅支持装有 `tmux >= 3.0` 的 POSIX 计算节点（Linux、macOS、WSL2）。在现网实现中，原生 Windows（`win32`）节点被多处显式拦截或存在 POSIX 硬编码：

- **节点探测与创建拦截**：[actor-manager.ts](../../packages/plugins/src/terminal/actor-manager.ts) 在 `probeNode` 与 `#requireOnlineTmuxNode` 中直接将 `node.platform === 'win32'` 拒绝为 `400 terminal_platform_unsupported`，`reconcile` 直接跳过 `win32` 节点。
- **后端命令与进程参数硬编码**：[tmux-commands.ts](../../packages/plugins/src/terminal/tmux-commands.ts) 与 [actor-manager.ts](../../packages/plugins/src/terminal/actor-manager.ts) 直接调用 `'tmux'`、`-f /dev/null`、`-C` 尺寸格式 `${cols}x${rows}`；[terminal.ts](../../packages/plugins/src/terminal.ts) 中 `exec()` 默认 `cwd: '/'` 且仅在 `command === 'tmux' && args.includes('new-session')` 时启用 `detached: true`。
- **环境变量清理能力缺失**：EnvFabric 与 `@helmx/node` 的子进程管道接口（[pipe-framing.ts](../../packages/env-io/src/pipe-framing.ts)、[local-pipe.ts](../../packages/envfabric/src/local-pipe.ts)、[local-env.ts](../../packages/node/src/daemon/local-env.ts)）仅支持追加/覆盖 `env: Record<string, string>`，无法显式取消继承宿主机环境变量（例如 `PSMUX_*_DEBUG`、`TMUX`、`PSMUX`、`SHELL`）。
- **路径与运行时假设偏向 POSIX**：[terminal.ts](../../packages/plugins/src/terminal.ts) 的远端 `canonicalizePath` 通过 `sh -c` 执行；[presets.ts](../../packages/plugins/src/terminal/presets.ts) 与 [client/types.ts](../../packages/plugins/src/terminal/client/types.ts) 的目录名提取仅按 `'/'` 切分；[state-machine.ts](../../packages/plugins/src/terminal/state-machine.ts) 的 `normalizeCommandName` 未剥离 `.exe` 后缀且 `INTERACTIVE_SHELL_COMMANDS` 缺少 `powershell`/`cmd`；[tmux-protocol.ts](../../packages/plugins/src/terminal/tmux-protocol.ts) 的 `%output`/`%extended-output` 快速路径未剥离行尾 `\r`。

随着原生 Windows 开发机与构建节点接入 Helmx，需要让 Linux / macOS / Windows 任意平台上的 Hub 都能在原生 Windows 节点上创建、恢复和交互持久终端（支持 PowerShell、Codex、Claude Code 等 CLI），同时不破坏 `@helmx/node` 纯 JS 零 `node-pty` 编译依赖的架构边界。

### 目标与边界

本次设计将 `psmux` 接入为 `builtin:terminal` 的原生 Windows 后端，达成以下可观察目标：

1. **按目标节点平台动态路由**：Hub 所有命令构造、路径校验、节点探测与前端引导均以目标节点 `node.platform` 为准，支持 Linux / macOS / Windows Hub 无缝连接本地或远端原生 Windows 节点，复用现有浏览器 `xterm.js`、`/ws/plugins/builtin:terminal/attach` 协议与 EnvFabric `/ws/node-pipe` 管道。
2. **跨重启持久与隔离**：通过节点本地 `PSMUX_DATA_DIR` 隔离注册表与日志，禁用预热池，确保浏览器刷新、Hub 重启、Windows `@helmx/node` 守护进程重启后，目标 PowerShell / CLI 会话存活且可通过 `-L helmx-<ownerId>` 与 `@helmx_owner` / `@helmx_term_id` 准确找回与恢复画面。
3. **版本门禁与安全纵深**：在节点探测与创建前执行严格的 `psmux` 版本/提交白名单门禁，拦截存在控制模式故障与明文调试日志缺陷的构建；所有 `psmux.exe` 执行均以 `argv` 数组直启（`shell: false`），并显式剔除可能触发日志泄漏或嵌套冲突的宿主机环境变量。
4. **单真源路径与边界加固**：复用 EnvFabric 既有的跨节点 `scopedFs.canonicalRoot()` 完成真实路径解析（消除远端 `sh -c`），在现有跨 OS 路径边界基础上补齐 Windows NT 设备前缀、ADS 与 UNC 根防护。

**非目标与范围边界**：

- **不实现多窗格分屏控制模式**：保持 Helmx 单窗格 Web 终端语义，托管配置显式关闭 `psmux` 的 `claude-code-fix-tty` 与 `allow-passthrough`。
- **首期不在 Windows 节点实现 POSIX `ps` 等价的后代进程树后台作业探测**：沿用 [actor-session.ts](../../packages/plugins/src/terminal/actor-session.ts) 对 `win32` 跳过进程树探测的降级策略，Windows 终端状态判定依赖屏幕渲染启发式、OSC/BEL 与控制通道元数据刷新。
- **首期不开放远端 Windows 节点的非受限附件缓存**：[attachments.ts](../../packages/plugins/src/terminal/attachments.ts) 中 `Profile.restrictToCwd` 场景已通过 `scopedFs` 落盘到工作区 `.helmx/terminal-attachments/` 并可跨 OS 工作；非受限远端 Windows 附件缓存维持显式 `501 not_supported`，后续按需扩展至 `<nodeDataDir>\cache\terminal-attachments`。
- **不保留旧版仅针对 tmux 的兼容壳**：按开发期契约演进原则，同步更新 `probe_node` 契约、CLI、前端面板与测试。

建议分支：`feature/terminal-windows-psmux`（建议名称，当前尚未创建）。

---

## 整体设计

包依赖严格维持现有单向 DAG：`@helmx/hub` → `@helmx/plugins` / `@helmx/kernel` → `@helmx/envfabric` → `@helmx/env-io` / `@helmx/protocol`，`@helmx/node` 仅依赖 `@helmx/env-io` 与 `@helmx/protocol`，不引入任何原生 Node 插件。

```mermaid
flowchart LR
  Web["Browser (xterm.js + TerminalDrawers / NodeTerminalsSection)"]
  HubTerm["builtin:terminal (terminal.ts + actor-manager + actor-session)"]
  Adapter["MultiplexerAdapter ('tmux' | 'psmux', 纯函数无状态)"]
  EnvPipe["EnvFabric openPipeProcess (+ unsetEnv / detached)"]
  ScopedFs["EnvFabric scopedFs.canonicalRoot (原生 realpath RPC)"]
  Node["@helmx/node (Windows schtasks / 本地进程)"]
  PsmuxCtrl["psmux.exe -L helmx-&lt;ownerId&gt; -f NUL -C attach-session -t &lt;s&gt;"]
  PsmuxSrv["psmux server (per-session, 脱离守护进程生命周期)"]
  ConPty["ConPTY (conpty-host auto) -> pwsh.exe / powershell.exe / CLI"]

  Web <-->|"WS /ws/plugins/builtin:terminal/attach"| HubTerm
  HubTerm --> Adapter
  HubTerm -->|"cwd 边界校验"| ScopedFs
  HubTerm <-->|"argv 直启 (shell: false)"| EnvPipe
  EnvPipe <--> Node
  ScopedFs <--> Node
  Node -->|"控制模式 stdio pipe (detachable)"| PsmuxCtrl
  PsmuxCtrl <-->|"127.0.0.1:&lt;port&gt; (PSMUX_DATA_DIR 认证)"| PsmuxSrv
  PsmuxSrv --> ConPty
```

四条核心架构原则：

1. **按目标节点平台路由**：由 `node.platform === 'win32'` 决定选用 `psmux` 后端（`getAdapter(platform)`），Linux / macOS Hub 连接远程 Windows 节点与 Windows Hub 运行 `local` 节点走同一条代码路径。
2. **零 Shell 包装执行**：所有 `psmux.exe` 控制与运维命令一律经 `openPipeProcess` 以 `argv` 数组直启（`shell: false`），杜绝经 `cmd.exe` 或 shell 拼串导致的引号注入、代码页乱码和 `%`/`$`/`;` 展开。
3. **无状态 Adapter + 节点侧初始化解耦**：Hub 侧 `MultiplexerAdapter` 不推导远端磁盘路径；Windows 节点的二进制路径、`<nodeDataDir>\terminal\psmux-data`、托管 `psmux.conf` 与默认 Shell 均在 `probe` 阶段在目标节点完成初始化，并作为不可变 `NodeTerminalRuntimeContext` 返回并缓存在 `TerminalManager`。
4. **完全状态隔离与确定性**：通过 `PSMUX_DATA_DIR` 彻底隔离 `%USERPROFILE%\.psmux`（避免污染宿主机个人配置或被外部 `kill-server` 误伤），强制禁用预热池（`PSMUX_NO_WARM=1` + `set -g warm off`），每条命令显式指定 `-L` 与 `-t`。

---

## 详细设计

### `psmux` 基线、分发策略与白名单门禁

#### 必须满足的上游基线

官方 `v3.4.0`（`20aa1d7`）存在控制模式阻塞与明文日志安全缺陷，接入的 `psmux.exe` 构建必须包含以下上游修复：

| 上游提交 / Issue | 修复内容 | 对 Helmx 的必要性 |
|---|---|---|
| `642db5e` | 默认关闭 `cc_debug.log`，开启后仅记录事件类型与字节数 | 安全红线：防止密码与终端输入输出明文落盘 |
| `5f397605` (#799) | 修复控制模式 `send-keys -H`/`-l` 误报 `%error "command timed out"` | 保障控制通道输入可用 |
| `7da61c5d` (#810) | 修复控制模式 `capture-pane` 与 `#{cursor_flag}` 恒为 `0` | 保障重连画面与光标显隐恢复 |
| `014ad925` / `a1dd1a9a` (#793) | 修复控制模式/TCP 通道下 `send-keys C-c` 与 `respawn-pane -k` | 保障 `Ctrl+C` 中断与 `restart` 恢复 |
| `17345de0` (#845) | 修复 Win10 conhost 下命名键/方向键无法到达 Node raw-mode stdin | 保障 Codex / Claude Code 键盘交互 |

#### 二进制寻址策略与通用助理辅助安装

与 POSIX 节点不捆绑、不主动静默安装 `tmux` 完全对称，Helmx 运行时（Hub、`@helmx/node`、`builtin:terminal`）**不内置二进制下载器，也不改动 `@helmx/node` 严格锁定的双外部依赖发版契约**（[releasing.md](../releasing.md)），而是通过**节点受控目录寻址 + 通用待命会话一键引导 Agent 安装**闭环：

1. **二进制寻址与演进规则**：
   - **显式覆盖（fail-closed）**：若节点设置了环境变量 `HELMX_PSMUX_PATH`，严格仅校验该路径，缺失或未通过白名单门禁直接返回错误，绝不静默回退其他路径；
   - **自动择优（平滑演进）**：未设置 `HELMX_PSMUX_PATH` 时，同时探测系统 `PATH` 中的 `psmux.exe`（**禁止调用 `tmux.exe` 别名**，因该别名隐藏 commit hash）与插件专属受控目录 `<nodeDataDir>\terminal\bin\psmux-*.exe`，在**所有通过版本白名单门禁的候选**中优先选择更高版本（同版本优先系统 `PATH`）：
     - 在上游发布 `>= 3.4.1` 前，`winget` / `scoop` 中的 `3.4.0 (20aa1d7)` 被门禁拦截，自动命中受控目录下的合格构建；
     - 待上游发布 `>= 3.4.1` 且用户升级系统 `PATH` 后，高版本自动无感接管；因 `PSMUX_DATA_DIR` 固定不变，切换二进制不会丢失既有存活会话；
   - **规避目录冲突、免重启生效与防 Windows 文件锁**：
     - 受控二进制严格放在 `<nodeDataDir>\terminal\bin\`（不占用 Hub `installCliBinDir` 管理的 `<dataDir>/bin`），普通用户权限可写，且**无需重启正在运行的 `helmx-node` 守护进程刷新进程 `PATH`**，Agent 落盘后调用 `probe_node(refresh: true)` 即可立即生效；
     - 采用版本化不可变文件名 `psmux-<commitOrVer>-<arch>.exe`，规避 Windows 内核对运行中 `.exe` 映像的文件写锁（`EPERM` / `EBUSY`），升级新构建无需强杀存活终端；`probe` 时顺带 best-effort 清理未被占用的历史旧文件。
2. **托管构建信任链与通用助理一键安装**：
   - 在上游 `>= 3.4.1` 正式发布前，在 GitHub Release（保留上游开源许可证与版权声明）托管锁定白名单 commit 的 `psmux-win32-x64.exe`（及 `arm64`）与 `SHA256` 清单，在代码与受管 `terminal` Skill（[SKILL.md](../../packages/plugins/src/terminal/skill/SKILL.md)）中固化下载 URL、预期 `SHA256`、目标落盘路径（及无外网/自编译场景的 `cargo install --git ... --rev <commit>` 与后续 `winget`/`scoop` 指引）；
   - **通用宿主待命页环境绑定扩展**：现网宿主路由（[url-hash-model.ts](../../packages/web/src/lib/url-hash-model.ts)、[types.ts](../../packages/web/src/lib/types.ts)）已支持 `{ kind: 'agent', profileId, nodeId?, cwd? }`，而插件客户端 `ctx.openAgentStandby(profileId, options)`（[ui.ts](../../packages/protocol/src/ui.ts)、[plugin-client-host.ts](../../packages/web/src/lib/plugin-client-host.ts)）已支持分屏打开待命页、幂等预填草稿 `appendText`（`dedupeToken` 防重）并聚焦输入框（遵循“新建对话进待命页首发落库”铁律）。本次在 `OpenAgentStandbyOptions` 补齐可选的 `nodeId?: string` 与 `cwd?: string` 并透传至 `openTarget`，使其升级为**全站通用的“带节点环境与指引一键唤起助理”能力**（终端缺失 `tmux`/`psmux`/CLI 预设、节点排障、外部 ACP 工具安装等场景均可直接复用）。

#### 严格白名单门禁

`psmux` 在未切新版本 tag 前，`master` 构建的 `psmux.exe -V` 仍输出 `psmux 3.4.0 (<commit> <date>)`。`parseProbeOutput` 解析 `(semver, commit, buildDate)` 后执行严格白名单判定：

- `semver >= 3.4.1`（经验证的上游正式发版）：`status: 'ready'`；
- `semver === '3.4.0'`：仅当 `commit` 命中 `APPROVED_3_4_0_COMMITS` 静态白名单时判定 `status: 'ready'`（禁止使用“排除 `20aa1d7` 即放行”的黑名单或纯日期判定）；
- 其余情况一律返回 `status: 'incompatible'` 并阻止创建会话。

---

### 底层管道扩展（`unsetEnv` 与显式 `detached`）

#### 环境变量真正剔除（`unsetEnv`）

现网 `openPipeProcess` 总是继承宿主机 `process.env`，仅能覆盖键值而无法删除已存在的宿主机变量（[pipe-framing.ts](../../packages/env-io/src/pipe-framing.ts)、[local-env.ts](../../packages/node/src/daemon/local-env.ts)、[local-pipe.ts](../../packages/envfabric/src/local-pipe.ts)）。本次在底层管道契约新增可选字段 `unsetEnv?: readonly string[]`：

- **传输与校验**（`@helmx/protocol` + `@helmx/env-io` `normalizePipeProcessInput`）：校验每个元素为非空、无 NUL、无 `=` 的合法键名或末尾通配前缀（仅允许 `^[A-Za-z_][A-Za-z0-9_]*\*?$`），单次最多 64 项。
- **执行侧清理**（[local-pipe.ts](../../packages/envfabric/src/local-pipe.ts) `buildLocalPipeEnv` 与 [local-env.ts](../../packages/node/src/daemon/local-env.ts) `getShellEnv`）：在合并继承的 `process.env` 后、叠加显式 `input.env` 之前，按平台大小写规则（`win32` 不区分大小写）删除所有匹配 `unsetEnv` 的键。
- **`psmux` 默认剔除清单**：`['PSMUX_*_DEBUG', 'PSMUX_LATENCY_LOG', 'TMUX', 'PSMUX', 'SHELL']`，防止宿主机残留调试开关重新开启日志、防止嵌套复用器拒绝启动、防止 Git Bash / MSYS2 的 `SHELL` 劫持默认 Shell。
- **受管保留键**：在 [contracts.ts](../../packages/plugins/src/terminal/contracts.ts) 的 `RESERVED_ENV_KEYS` 中追加 `PSMUX_DATA_DIR` 与 `PSMUX_NO_WARM`，禁止调用方或自定义 Preset 覆写。

#### 显式 `detached` 与跨平台默认 `cwd`

在 [terminal.ts](../../packages/plugins/src/terminal.ts) 的 `TerminalPipeProvider.exec` 中：

- 移除 `command === 'tmux' && args.includes('new-session')` 的硬编码嗅探，改为在 `exec` options 中显式传入 `detached?: boolean`（`create` / `restart` 创建后台会话时置 `true`）；
- 移除 `cwd: options?.cwd ?? '/'` 的 POSIX 硬编码。调用方对无工作区上下文命令（`list-sessions`、`kill-session` 等）优先传入缓存的 `runtimeContext.dataDir`；对首次 `probe` 这类尚无上下文的命令，Windows 节点使用合法的本机目录（如 `%SystemRoot%` 或 `C:\`，或由节点侧在 `cwd` 缺省/为哨兵时回退 daemon 自身 `dataDir`），确保 `spawn` 永不因 `'/'` 报错。

---

### 核心抽象：`MultiplexerAdapter` 与节点运行时上下文

#### 节点运行时上下文与探测契约

`NodeTerminalRuntimeContext` 仅驻留在 Hub 进程内存（`TerminalManager` 的 `#probeCache`），**不写入公开文档或前端 DTO**：

```ts
// 设计级类型定义
export type TerminalBackendKind = 'tmux' | 'psmux'

export interface NodeTerminalRuntimeContext {
  platform: NodeJS.Platform
  arch?: 'x64' | 'arm64'
  backend: TerminalBackendKind
  binaryPath: string      // POSIX: 'tmux'; Windows: 解析后的 psmux.exe 绝对路径
  binDir?: string         // Windows: '<nodeDataDir>\\terminal\\bin'
  configPath?: string     // Windows: '<nodeDataDir>\\terminal\\psmux.conf'
  dataDir?: string        // Windows: '<nodeDataDir>\\terminal\\psmux-data'
  defaultShell?: string   // Windows: 解析后的 pwsh.exe 或 powershell.exe 绝对路径
  osBuild?: number        // Windows: OS Build 号，用于诊断 ConPTY 能力
}
```

[contracts.ts](../../packages/plugins/src/terminal/contracts.ts) 的 `NODE_TMUX_CAPABILITIES_SCHEMA` 同步演进为跨后端能力结构（保持 JSON Schema `description` 纯英文，满足 `plugin-display-metadata.test.ts`）：

- 新增 `backend: 'tmux' | 'psmux'`、`status: 'ready' | 'missing' | 'incompatible' | 'error'`、`arch?: string`、`version?: string`、`buildCommit?: string`、`buildDate?: string`、`defaultShell?: string`、`managedBinDir?: string`、`installHint?: string`；
- 统一后端可用性字段（可用 `available: boolean` 替代或与现有字段同步更新全部使用方），移除 `win32` 固定返回 `supported: false` 的特判。

#### 纯函数 `MultiplexerAdapter`

新建 `packages/plugins/src/terminal/multiplexer-adapter.ts`，仅负责命令参数、环境变量与控制指令构造，不触碰本地或远端文件系统：

```ts
// 设计级接口定义
export interface MultiplexerAdapter {
  readonly kind: TerminalBackendKind

  buildExecEnv(
    ctx: NodeTerminalRuntimeContext,
    extraEnv?: Record<string, string>,
  ): { env: Record<string, string>; unsetEnv: readonly string[] }

  buildNewSessionArgs(
    ctx: NodeTerminalRuntimeContext,
    params: {
      ownerId: string
      sessionName: string
      cwd: string
      cols: number
      rows: number
      env?: Record<string, string>
      command?: string
      args?: readonly string[]
    },
  ): string[]

  buildSetOptionArgs(
    ctx: NodeTerminalRuntimeContext,
    ownerId: string,
    target: string,
    option: string,
    value: string,
    scope?: 'session' | 'window' | 'pane',
  ): string[]

  buildRespawnPaneArgs(
    ctx: NodeTerminalRuntimeContext,
    params: {
      ownerId: string
      target: string
      cwd: string
      env?: Record<string, string>
      command?: string
      args?: readonly string[]
    },
  ): string[]

  buildListSessionsArgs(ctx: NodeTerminalRuntimeContext, ownerId: string): string[]
  buildKillSessionArgs(ctx: NodeTerminalRuntimeContext, ownerId: string, sessionName: string): string[]
  buildControlAttachArgs(
    ctx: NodeTerminalRuntimeContext,
    ownerId: string,
    sessionName: string,
    options?: { pauseAfterSec?: number },
  ): string[]

  buildControlResizeCommand(cols: number, rows: number): string
  buildControlCapturePaneCommand(
    target: string,
    opts: { ansi?: boolean; startLine?: number | '-'; endLine?: number | '-' },
  ): string
  buildControlHydrationQueryCommand(target: string): string
  buildControlSendLiteralCommands(
    target: string,
    input: Uint8Array | string,
    supportsHexUtf8: boolean,
    maxChunkBytes?: number,
  ): string[]
  buildControlSendNamedKeyCommand(target: string, key: string): string
  buildControlInterruptCommand(target: string): string
  buildControlClearHistoryCommand(target: string): string
}
```

#### 双后端命令与行为对照

| 操作 | `tmux` (POSIX) | `psmux` (Windows) | 约束说明 |
|---|---|---|---|
| 可执行文件 | `tmux` | `ctx.binaryPath` (`psmux.exe`) | 禁止使用 `tmux.exe` 别名 |
| 状态目录 | 默认 `/tmp/tmux-<uid>` | `PSMUX_DATA_DIR=<ctx.dataDir>` + `PSMUX_NO_WARM=1` | 彻底隔离 `%USERPROFILE%\.psmux` |
| 建会话配置 | `-f /dev/null` | `-f <ctx.configPath>` | 首窗格创建前加载托管配置 |
| 控制模式附着 | `-L <ns> -f /dev/null -C attach-session -t <s>` | `-L <ns> -f NUL -C attach-session -t <s>`（按 Spike 决定 `-C` 或 `-CC`） | `attach` 不依赖磁盘配置 |
| 尺寸调整 | `refresh-client -C ${cols}x${rows}` | `refresh-client -C ${cols},${rows}` | `psmux` 控制模式使用逗号分隔 |
| 短参数书写 | 支持合并 | **所有短参数必须拆开**（如 `-p -e -S - -t <target>`） | `psmux` 仅对少数命令展开合并短参数 |
| `-t` 目标 | 部分命令可省 | **每条命令必须显式传 `-t <target>`** | `psmux` 为 per-session server 模型 |
| 退出保留 | `set-option -gw remain-on-exit on` | 托管配置 `set -g remain-on-exit on` + 建会话校验 | 保障 `#{pane_dead}` / `exitCode` / `restart` |

---

### Windows 节点初始化（`probe`）与托管配置

#### 节点探测执行机制

Windows 节点 `probeNode` 通过一次 `argv` 直启的 PowerShell 脚本完成全部探测与托管配置初始化（`exec(nodeId, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', base64Utf16LeScript], { cwd: ..., timeoutMs: 10_000 })`，不经 `cmd.exe` 拼串），以单行 JSON 返回全部结果：

1. **解析节点本地目录与真实架构**：优先读取节点进程环境 `HELMX_DATA_DIR`，未设时回退 `%USERPROFILE%\.helmx`，派生 `terminalDir = <nodeDataDir>\terminal`、`binDir = <terminalDir>\bin`、`dataDir = <terminalDir>\psmux-data`、`configPath = <terminalDir>\psmux.conf`；同时读取 `PROCESSOR_ARCHITEW6432 ?? PROCESSOR_ARCHITECTURE` 识别真实系统架构（`x64` / `arm64`，避免 WOW64 进程误报）；
2. **探测候选 `psmux.exe`**：若设置了 `HELMX_PSMUX_PATH` 仅探测该路径；否则同时探测 `Get-Command psmux.exe` 与 `<binDir>\psmux-*.exe` 的 `-V` 输出，并 best-effort 清理未被进程锁占用的旧版受控文件；
3. **探测默认 Shell**：优先 `pwsh.exe`（PowerShell 7+），缺失时回退 `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`；
4. **探测 Preset 二进制可用性**：对所有声明了 `probeBinary` 的预设调用 `Get-Command <bin> -ErrorAction SilentlyContinue`（天然覆盖 `.exe` / `.cmd` / `.ps1`，解决 npm 全局安装的 `claude.cmd` / `codex.cmd` 识别问题）；
5. **幂等初始化托管配置**：当存在可用 `psmux.exe` 时创建 `psmux-data` 目录，并按内容 SHA256 比对后原子写入 `psmux.conf`；
6. **返回诊断元数据**：返回候选二进制与 `versionOutput`、`arch`、`binDir`、`dataDir`、`configPath`、`defaultShell`、`osBuild`、`installedBinaries` 与错误诊断。

Hub 侧收到 JSON 后执行 `APPROVED_3_4_0_COMMITS` / `>= 3.4.1` 严格白名单判定，仅在 `status === 'ready'` 时缓存 `NodeTerminalRuntimeContext` 与 `capabilities`；节点重连（`onNodeChanged(nodeId, true)`）时自动清空 `#probeCache` 并在 `reconcile` 阶段刷新一次。

#### 托管配置文件 `psmux.conf`

```tmux
# 确定性冷启动，禁用预热池
set -g warm off

# 显式锁定 probe 探测到的 PowerShell 绝对路径（优先 pwsh.exe，降级 powershell.exe）
set -g default-shell "C:\\Program Files\\PowerShell\\7\\pwsh.exe"

# Windows ConPTY 终端类型、历史与退出保留策略
set -g default-terminal "xterm-256color"
set -s escape-time 10
set -g history-limit 10000
set -g status off
set -g remain-on-exit on
set -g focus-events on

# 与 Helmx 单窗格 Web 终端策略对齐
set -g mouse off
set -g allow-passthrough off
set -g claude-code-fix-tty off

# 优先使用机器已有的 OpenConsole，缺失时自动回退系统 inbox conhost
set -s conpty-host auto
```

关键项说明：

- **`set -g remain-on-exit on`**：与 POSIX 侧 [tmux-commands.ts](../../packages/plugins/src/terminal/tmux-commands.ts) 保持同一生命周期不变量，子进程退出后保留窗格供读取末段输出、提取 `#{pane_dead_status}` 退出码并支持 `restart`（`respawn-pane -k`）与 `pruneExited`。
- **`set -g claude-code-fix-tty off`**：`psmux` 默认开启该项，会自动注入 `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1` 并包装 `claude` 强行追加 `--teammate-mode tmux` 触发后台 `split-window`，会破坏单窗格 `xterm.js` 视图。
- **`set -g allow-passthrough off`**：最小权限原则，阻止窗格内程序经 DCS 透传 `OSC 52` 等序列直达浏览器。
- **`set -g default-shell`**：走 `default-shell` 启动默认 Shell 保留 `psmux` 内置的 PSReadLine 启动防崩补丁（#109）与 CWD 同步。

---

### `actor-manager.ts`：会话创建、标签归属与重启存活

1. **命名空间与标识符规则**：
   - 继续使用 `-L helmx-<ownerId>` 与现有会话名 `term_<12hex>`（[actor-manager.ts](../../packages/plugins/src/terminal/actor-manager.ts)）；
   - 强化 `assertValidOwnerId` / `assertValidSessionName`：允许 `[a-zA-Z0-9_-]`，但**严禁包含连续双下划线 `__`** 及任何 Windows 非法文件名字符，避免与 `psmux` 的 `<namespace>__<session>.port` 文件名规则冲突。
2. **建会话与归属打标**：
   - 标签名统一沿用现网的 `@helmx_owner` 与 `@helmx_term_id`（与 [tmux-commands.ts](../../packages/plugins/src/terminal/tmux-commands.ts) `LIST_SESSIONS_FORMAT` 完全一致）；
   - 因自定义 Preset（`claude`、`codex`、`agy` 等）会在 `new-session` 末尾追加 `-- command arg1 ...`，若在 `--` 后再拼 `; set-option ...` 会与目标命令参数冲突。因此保持建会话与打标清晰分离（或在无自定义命令时合并）：
     1. 以 `detached: true` 执行 `new-session -d -s <sessionName> -c <canonicalCwd> -x <cols> -y <rows> [-e KEY=VAL ...] -P -F "#{pane_id}" [-- command args...]`；
     2. 通过单次 `psmux.exe -L <ns> set-option -t <sessionName> @helmx_owner <ownerId> ; set-option -t <sessionName> @helmx_term_id <id>`（不含 `--` 透传参数，安全链式执行）完成原子打标；若打标失败，catch 分支立即 `kill-session -t <sessionName>` 回滚，不留无标签孤儿会话。
   - **建会话失败诊断增强**：`new-session` 或控制连接启动失败时，自动 best-effort 读取 `<PSMUX_DATA_DIR>\server-startup.log` 尾部内容附入诊断错误信息（经 `ctx.host.redact` 脱敏），便于定位 ConPTY / Job Object / 环境变量块超限（>32KB）等 Win32 底层错误。
3. **`list-sessions` 空列表区分与 `close` 墓碑语义**：
   - 现网 [actor-manager.ts](../../packages/plugins/src/terminal/actor-manager.ts) `#killOwnedRemoteSession` 与 `reconcile` 在 `list-sessions` 返回非零退出码时将其视为 `'unconfirmed'` 并保留 `closing` 墓碑。
   - 针对 `tmux` 与 `psmux` 在“无任何存活会话 / server 未运行”时的退出码与 stderr 特征，由 `MultiplexerAdapter.parseListSessionsResult(stdout, stderr, exitCode)` 统一区分“明确为空（`'empty'`）”与“查询失败（`'error'`）”，防止关闭最后一个会话后产生永久不消的 `closing` 墓碑。
4. **Windows Node 重启后的会话存活保障**：
   - **不杀后台会话**：浏览器断开、Hub `stop()`、Node 断开重连均只断开控制客户端，绝不发送 `kill-session`。
   - **Windows 任务计划程序与 Job Object**：现网 `@helmx/node` 在 Windows 上通过 `schtasks` 注册登录任务运行（[os-service.ts](../../packages/env-io/src/os-service.ts) `InteractiveToken` / `LeastPrivilege`）。`psmux` 拉起后台会话 server 时使用 `CREATE_BREAKAWAY_FROM_JOB | DETACHED_PROCESS`；EnvFabric 在 Windows 侧启动 `detached: true` 子进程时不得将其纳入随 daemon 销毁的 Job Object，且需确保重启前后运行于同一用户账号与完整性级别（避免 `PSMUX_DATA_DIR` 权限变化或 `AttachConsole` 因 Integrity Level 不一致报 `err=5` 导致 `Ctrl+C` 失效）。
   - **控制客户端断开策略**：现网 `TerminalActor.detach()` 直接 `pipe.close()`，Node 侧 [env-rpc-pipe.ts](../../packages/node/src/daemon/env-rpc-pipe.ts) `teardownDetachablePipes()` 与 [pipe-client.ts](../../packages/node/src/daemon/pipe-client.ts) `onTransportLost` 会向直连子进程发 `kill('SIGTERM')`（Windows 底层为 `TerminateProcess`）。待验证（见上线前 Spike）：确认直接终止 `psmux.exe -C attach-session` 控制客户端进程是否完全不影响 `psmux server`；若发现异常，则在 `detach()` 先写入 `detach-client\n` + `stdin.end()` 并等待最多 1s 再强制结束控制客户端，Node 侧 `teardownDetachablePipes()` 对可分离管道亦先关闭 `stdin` 再走 grace 超时清理。

---

### 控制模式协议、输入分片与三轴状态机适配

1. **`TmuxControlParser` 加固**（[tmux-protocol.ts](../../packages/plugins/src/terminal/tmux-protocol.ts)）：
   - **修复 `%output` / `%extended-output` 行尾 `\r` 泄漏**：在 `#handleOutputLine` 与 `#handleExtendedOutputLine` 解析 payload 前统一调用 `stripTrailingCr(rawLine)`，避免 Windows 侧控制行以 `\r\n` 结束时在每帧输出末尾多出一个裸 `\r`（原始终端输出里的回车已由八进制 `\015` 转义，不受影响）。
   - **保留既有字节安全链路**：继续在 `Uint8Array` 层面完成 `0x0A` 分帧与八进制解转义，直接以二进制帧下发浏览器 `xterm.js`；`TerminalRingBuffer` 与 `OscBellParser` 已使用持久化 `{ stream: true }` 的 `TextDecoder`。
   - **兼容 `-CC`（按 Spike 结果切换）**：若 Spike 发现非 TTY 管道下 `-C` 存在命令回显而需切用 `-CC`，解析器在首尾剥离 `\x1bP1000p` 与 `\x1b\\`。
2. **控制命令超时熔断与多客户端 Hydration**（[actor-session.ts](../../packages/plugins/src/terminal/actor-session.ts)）：
   - 沿用现有基于单调 `seq` + `onSettledSync` 回调的多客户端 hydration 栅栏（[actor-session.ts](../../packages/plugins/src/terminal/actor-session.ts) `#beginClientHydration`）与 `80ms` resize 防抖，将所有硬编码指令（`resize`、`capture-pane`、`display-message`、`send-keys`、`clear-history`）切换为经 `MultiplexerAdapter` 生成；
   - **新增单条控制命令 5s 超时熔断**：`#sendControlCommand` 为每条入队命令附加 5s 定时器；超时后立即 reject 该命令、调用 `detach()` 并触发 `#scheduleReconnect()`，防止 `psmux` 异常静默导致 `#inputTail` 与待响应队列永久死锁。
   - **无订阅能力时的降级路径**：当 `capabilities.supportsSubscription === false`（或 `psmux` 不支持 `refresh-client -B`）时，现有 `#scheduleThrottledScreenInspect` 的 `inspectSettle` 定时器已自动在输出静默后调用 `refreshMetadata()` 更新前景命令、标题与退出态。
3. **UTF-8 码点与 VT 序列感知分片**（`multiplexer-adapter.ts`）：
   - 替换现网 [tmux-commands.ts](../../packages/plugins/src/terminal/tmux-commands.ts) `send-keys -H` 的固定步长切片（`offset += chunkLimit`）：单批上限保持 `LITERAL_CHUNK_MAX_BYTES`（256 字节），但切分边界**绝不落在多字节 UTF-8 续字节（`(b & 0xc0) === 0x80`）或完整 ANSI/VT 序列（CSI `ESC [ ... [@-~]`、SS3 `ESC O <ch>`、OSC `ESC ] ... (BEL|ST)`）中间**，避免中文字符损坏或方向键被劈开误触发 `Esc`。
   - 独立封装 `buildControlInterruptCommand(target)`：单字节 `\x03` 与命名键 `C-c` 在 `PsmuxAdapter` 中统一走 Spike 验证通过的中断指令，不影响 POSIX `tmux`。
4. **Windows 进程名与路径显示适配**：
   - [state-machine.ts](../../packages/plugins/src/terminal/state-machine.ts)：在 `INTERACTIVE_SHELL_COMMANDS` 补充 `'powershell'` 与 `'cmd'`；`normalizeCommandName` 统一剥离末尾 `.exe`（及 `.cmd` / `.bat`），使 `pwsh.exe`、`powershell.exe`、`claude.exe`、`codex.exe`、`agy.exe` 正常参与交互 Shell 判定、Agent 自动识别与快捷键 `processes` 作用域匹配。
   - [presets.ts](../../packages/plugins/src/terminal/presets.ts) 与 [client/types.ts](../../packages/plugins/src/terminal/client/types.ts)：`normalizeWorkspaceCwd`、`extractTerminalFolderName`、`normalizeClientWorkspaceCwd`、`extractClientFolderName`、`extractClientParentAndFolder` 兼容 `/` 与 `\` 分隔符并保留盘符根（如 `C:\`），修正 Windows 终端自动标题与最近工作区去重展示。

---

### 跨平台远端路径解析与 Windows 工作区边界保护

#### 复用 EnvFabric 原生 `canonicalRoot`

替换 [terminal.ts](../../packages/plugins/src/terminal.ts) 中基于 `sh -c` 的 `canonicalizePath`，统一改为经 `ctx.host.scopedFs({ nodeId, rootPath: targetPath }).canonicalRoot()` 执行（底层在本地与远端 `@helmx/node` 均直接调用 Node.js `fs.realpath` + `fileInfo` 校验为目录，零子进程开销，一次性穿透 Windows Symlink、Directory Junction `mklink /J`、挂载点、`SUBST` 盘符与 8.3 短路径）。

若叶节点尚未存在（如 `canonicalizeLocalPath` 的祖先回溯场景），对于创建终端的 `cwd`，要求目标目录必须已存在且为目录，不存在直接拒绝（与 `scopedFs.canonicalRoot()` 一致）。

#### Windows 路径安全预检与边界归一化

在现有单真源 [presets.ts](../../packages/plugins/src/terminal/presets.ts) `assertLexicalDirectoryContainment` / `isEqualOrInsideDirectory`（消费 `@helmx/protocol` `normalizeTargetPath`）基础上补齐 Windows 特有安全边界，**严禁在 Linux Hub 上对 Windows 路径调用依赖宿主机 `process.cwd()` 的 `path.win32.resolve`**：

1. **入参预检（进入远端解析前即拒，返回 `400 validation_error` 或 `403 path_outside_workspace`）**：
   - 拒绝包含 `\0` 或控制字符的路径；
   - 拒绝 NT 设备/扩展前缀路径（`\\.\...`、`\\?\...`）；
   - 拒绝盘符相对路径（`/^[a-zA-Z]:(?![\\/])/`，如 `C:foo`）；
   - 拒绝 Alternate Data Streams（去掉合法盘符 `^[a-zA-Z]:` 后其余部分含 `:` 一律拒绝）；
   - 拒绝各路径段包含 Windows 保留设备名（`CON`、`PRN`、`AUX`、`NUL`、`COM1`–`COM9`、`LPT1`–`LPT9`，含带扩展名形式如 `NUL.txt`，大小写不敏感）。
2. **远端返回真实路径归一化与包含判定**：
   - 剥离 Win32 `GetFinalPathNameByHandleW` 可能带回的 `\\?\UNC\`（还原为 `\\`）与 `\\?\` 前缀；
   - 校验剥离后必须为完整盘符绝对路径（`^[a-zA-Z]:\\`）或标准 UNC 绝对路径（`^\\\\[^\\/?]+\\[^\\/?]+(?:\\|$)`），否则拒绝；
   - `isEqualOrInsideDirectory` 对盘符根（`C:\`）与 UNC 共享根（`\\server\share\`）均正确保留根尾斜杠、其余路径去尾斜杠，再按大小写不敏感做段边界前缀匹配（防止 `C:\work2` 绕过 `C:\work`，且不误杀合法目录 `C:\work\..cache`）；
   - 最终传给 `psmux new-session -c` 的路径使用剥离 `\\?\` 后的规范路径。

---

### 前端、通用待命会话引导与契约联动

以下模块随 `probe_node` 契约与通用待命能力同步更新：

- **通用能力 `@helmx/protocol` / `@helmx/plugin-client` / `@helmx/web`**：在 [ui.ts](../../packages/protocol/src/ui.ts) 的 `OpenAgentStandbyOptions` 增加 `nodeId?: string` 与 `cwd?: string`，并在 [plugin-client-host.ts](../../packages/web/src/lib/plugin-client-host.ts) 透传至 `store.actions.openTarget({ kind: 'agent', profileId, nodeId, cwd })`，使插件一键唤起的待命会话原生绑定目标节点执行环境。
- **[contracts.ts](../../packages/plugins/src/terminal/contracts.ts)、[SKILL.md](../../packages/plugins/src/terminal/skill/SKILL.md) 与 [client/types.ts](../../packages/plugins/src/terminal/client/types.ts)**：更新 `PROBE_NODE_OUTPUT_SCHEMA`、`parseProbeNodeResult`、`TERMINAL_COPY` 中英文文案与受管终端技能文档（写入 Windows `psmux` / POSIX `tmux` 的精确安装、SHA256 校验落盘 `<managedBinDir>\psmux-<commit>-<arch>.exe` 与 `helmx terminal probe --node-id <id> --refresh` 验收步骤）。
- **[TerminalDrawers.tsx](../../packages/plugins/src/terminal/client/TerminalDrawers.tsx) 与 [slots.tsx](../../packages/plugins/src/terminal/client/slots.tsx)**：
  - 按 `probe.capabilities.backend` 展示实际后端（`tmux` / `psmux`）、版本号、Commit 与默认 Shell；
  - 当 `status === 'missing'` 或 `'incompatible'`（涵盖 Windows `psmux` 与 POSIX `tmux`）时，展示明确阻断原因、禁用创建按钮，并在提示区提供两个快捷动作：
    1. **「让助理安装」主快捷按钮**：调用 `ctx.openAgentStandby(defaultProfileId, { split: true, nodeId, appendText: installPrompt, dedupeToken })`，一键打开绑定了该 `nodeId` 的待命对话并预填含目标目录、锁定下载源 + SHA256 与探测复核命令的结构化指引，用户按回车即可由助理自动完成安装与校验；
    2. **「复制安装指引」辅助按钮**：将同一份结构化提示词复制到剪贴板，方便粘贴到任意既有会话；
  - 工作目录输入框 placeholder 与提示随选中节点的 `node.platform` 切换（POSIX 提示 `/path/to/workspace`，Windows 提示 `C:\workspace\...`）。

---

## 影响分析

| 受影响模块 | 变化内容 | 对现有 POSIX 路径的影响 |
|---|---|---|
| `@helmx/protocol`、`@helmx/plugin-client`、`@helmx/web` | `OpenAgentStandbyOptions` 新增可选 `nodeId?: string`、`cwd?: string` 并透传至待命页路由 | 成为全站通用能力，未传时与现有一致 |
| `@helmx/protocol`、`@helmx/env-io`、`@helmx/envfabric`、`@helmx/node` | `OpenPipeProcessInput` 新增可选字段 `unsetEnv?: string[]` | 未传 `unsetEnv` 时行为完全不变 |
| `packages/plugins/src/terminal/tmux-protocol.ts` | `%output` / `%extended-output` 剥离行尾 `\r` | POSIX 行尾本无 `\r`，零回归 |
| `packages/plugins/src/terminal/multiplexer-adapter.ts`（新增） | 双后端命令构造、版本白名单门禁、UTF-8/VT 感知分片器 | `TmuxAdapter` 保留现有参数语义，输入分片更安全 |
| `packages/plugins/src/terminal/actor-session.ts` | 控制命令切换为 Adapter 驱动 + 新增 5s 超时熔断 | POSIX 控制通道同步获得超时防死锁保护 |
| `packages/plugins/src/terminal/actor-manager.ts`、`terminal.ts` | 按 `node.platform` 路由、复用 `scopedFs.canonicalRoot`、显式 `detached` 与合法 `cwd` | 远端 POSIX 路径校验消除一次 `sh -c` 子进程开销 |
| `packages/plugins/src/terminal/presets.ts`、`state-machine.ts` | Windows 安全路径校验、跨分隔符目录名提取、`.exe` 与 PowerShell/cmd 识别 | POSIX 路径与进程名行为不变 |
| `packages/plugins/src/terminal/contracts.ts`、客户端 `TerminalDrawers.tsx` / `slots.tsx` / `types.ts`、`docs/plugins/terminal.md`、`docs/cli/reference.md` | 探测返回结构、UI 文案与文档同步升级 | 需同步更新终端客户端与 CLI 契约测试 |

---

## 发布

### 上线前检查（编码前 Spike 验证）

在合入实现代码前，需在原生 Windows 节点使用受控 `psmux.exe` 构建完成以下 7 项实测，并将结论固化至 `PsmuxAdapter`：

1. **`%begin` 协议 `flags` 位与行尾格式**：使用 `spawn(psmux, ['-L', ns, '-f', 'NUL', '-C', 'attach-session', '-t', s], { stdio: 'pipe' })` 发送控制命令，核实回包 `%begin <ts> <cmdNo> <flags>` 的 `flags` 是否为非零（现网 [tmux-protocol.ts](../../packages/plugins/src/terminal/tmux-protocol.ts) 将 `flags === 0` 视为 unsolicited 而不消费等待队列），并确认控制行是否带 `\r\n`。
2. **`-C` vs `-CC` 非 TTY 管道回显**：确认 `stdio: 'pipe'` 下 `-C` 是否存在软件命令回显；若存在回显，切换为 `-CC` 并在解析器首尾剥离 `\x1bP1000p` 与 `\x1b\\`。
3. **现网全量格式变量与控制命令兼容性**：逐项验证 `#{pane_id}`、`#{pane_pid}`、`#{pane_dead}`、`#{pane_dead_status}`、`#{pane_current_command}`、`#{pane_title}`、`#{alternate_on}`、`#{cursor_x}`、`#{cursor_y}`、`#{cursor_flag}`、`#{pane_width}`、`#{pane_height}`、`#{@helmx_owner}`、`#{@helmx_term_id}`、`#{@helmx_state}`，以及 `remain-on-exit on` + `respawn-pane -k`、`clear-history`、`refresh-client -B`（确认是否支持订阅）、无会话时 `list-sessions` 的精确退出码与 stderr。
4. **中文 Windows + PowerShell 5.1 UTF-8 编码**：在 `PSMUX_DATA_DIR` + `default-shell` 指向 `powershell.exe` 5.1 下执行 `Write-Output "中文验收"`，验证 `%output` 解码无乱码；若仍输出 GBK，再确定受控 UTF-8 初始化方式。
5. **`Ctrl+C` 发送方式**：在 `pwsh` 与运行中的 Node TUI 中分别对比 `send-keys -t <s> -H 03` 与 `send-keys -t <s> C-c`，确定 `buildControlInterruptCommand` 实现。
6. **非 Shell Preset 启动 `.cmd` / `.ps1` shim**：验证 `psmux new-session -d ... -- claude` / `codex`（Windows npm 全局安装常为 `.cmd` shim）能否直接启动，或是否需由 `PsmuxAdapter` 做可执行路径解析/包装。
7. **`schtasks` 重启与硬杀控制客户端存活**：验证以 `schtasks` 运行的 `helmx-node` 停止/重启，以及直接 `TerminateProcess` 结束 `psmux.exe -C attach-session` 后，后台 `psmux server` 与 PowerShell `$PID` 是否 100% 存活且可重连；若直接终止控制客户端会导致会话异常，则启用 `detach-client\n` + 1s grace 优雅断开方案。

### 分阶段交付与恢复

按以下顺序拆分为 4 个独立 PR 渐进交付，每步保持 POSIX 回归面最小：

1. **PR 1（基础设施与纯函数层）**：`OpenPipeProcessInput.unsetEnv` 全链路支持、`multiplexer-adapter.ts`、`psmux` 白名单版本门禁、UTF-8/VT 感知分片器、`tmux-protocol.ts` CRLF 修复及全套单测。
2. **PR 2（路径边界与状态机适配）**：`terminal.ts` 复用 `scopedFs.canonicalRoot()`、Windows 安全路径边界校验（NT 前缀/ADS/保留名/UNC 根）、`presets.ts` / `state-machine.ts` Windows 分隔符与 `.exe` 适配及单测。
3. **PR 3（会话运行时、通用待命唤起与前端联动）**：`OpenAgentStandbyOptions` 支持 `nodeId`/`cwd`、`actor-manager.ts` / `actor-session.ts` 接入双后端路由、Windows `probe` 初始化 `PSMUX_DATA_DIR` 与 `psmux.conf`、控制命令 5s 超时熔断、失败附带 `server-startup.log` 诊断，以及 `contracts.ts` / `SKILL.md` / `TerminalDrawers.tsx` / `slots.tsx` / `client/types.ts`（含一键「让助理安装」+ 复制指引）更新。
4. **PR 4（端到端集成测试与运维文档）**：开放 `terminal-e2e.integration.test.ts` 的 Windows `psmux` 验收路径，同步更新 `docs/plugins/terminal.md`、`docs/cli/reference.md` 与 Windows 节点排障手册。

**升级顺序与失败恢复**：

- `unsetEnv` 属于协议扩展字段，需先升级或同步升级 `@helmx/node` 再在 Hub 侧向该节点下发带 `unsetEnv` 的请求（旧版 `@helmx/node` 的 `normalizePipeProcessInput` 会拒绝未知字段返回 `invalid`）。
- 本次改动不引入不可逆的数据库或持久化格式迁移（`sessionsDoc`、`launchDoc` 结构不变）；若 Windows 后端出现严重异常，直接回退 Hub 版本即可恢复“拒绝 `win32` 节点”的既有行为，已存在的 POSIX 终端与持久化文档不受影响，目标 Windows 节点上残留的 `psmux` 会话可通过 `PSMUX_DATA_DIR=<nodeDataDir>\terminal\psmux-data psmux.exe -L helmx-<ownerId> kill-server` 独立清理。

### 运维风险与排查兜底

| 风险场景 | 现象 | 排查与兜底方式 |
|---|---|---|
| 任务计划程序或外部服务包装器重启连杀进程树 | 重启 Node 守护进程后终端 `$PID` 消失 | 核查 `schtasks` / 服务包装器 Job Object 配置与 `<PSMUX_DATA_DIR>\server-startup.log` |
| 端点防火墙或代理拦截 `127.0.0.1` 回环 | `psmux` 命令间歇触发 5s 超时或重连 | 在端点安全软件放行 `psmux.exe` 本地回环通信 |
| 节点进程账号或完整性级别变更 | `Ctrl+C` 静默无反应或目录权限失败 | 保持 Node 守护进程重启前后账号与 Integrity Level 一致，排查 `server-startup.log` 中 `AttachConsole err=5` |
| Win10 / Server 缺少 OpenConsole | 部分全屏 TUI 折行异常或 `alternate_on` 恒为 `0` | 保持 `conpty-host auto`，建议节点安装 Windows Terminal / OpenConsole 或升级 Windows 11 22H2+ |
| 节点未安装 PowerShell 7 | 默认进入 PowerShell 5.1 | `probe` 自动降级 `powershell.exe` 并在前端显式展示实际 `defaultShell` |

---

## 测试

所有测试遵循仓库分层与卫生规范（Vitest 跳测统一使用 `t.skip('非空原因')`，禁止无理由 `skip`/`skipIf`）。

### 单元测试（全平台 CI 运行，不依赖 Windows 环境）

| 类别 | 输入 / 前置条件 | 验证路径 | 预期结果 |
|---|---|---|---|
| `unsetEnv` 管道校验与清理 | `unsetEnv: ['PSMUX_*_DEBUG', 'TMUX', 'SHELL']`，宿主机存在 `PSMUX_CC_DEBUG=1`、`tmux=foo` | `normalizePipeProcessInput`、`getShellEnv`、`buildLocalPipeEnv` | 非法键（含 `=` / NUL）被拒绝；`win32` 大小写不敏感剔除全部匹配项且保留显式 `env` 覆盖项 |
| `MultiplexerAdapter` 命令快照 | 分别传入 `tmux` 与 `psmux` 上下文及建会话/resize/capture/attach 参数 | `multiplexer-adapter.test.ts` | `psmux` 尺寸为 `120,30`、短参数全部拆开、显式携带 `-t`、`-f NUL` attach、注入 `PSMUX_DATA_DIR` 与 `PSMUX_NO_WARM=1` |
| `psmux` 版本白名单门禁 | `3.4.0 (20aa1d7 ...)`、未认证 `3.4.0` commit、白名单 `3.4.0` commit、`3.4.1`、缺失二进制 | `parseProbeOutput` | 仅白名单 commit 与 `>= 3.4.1` 返回 `status: 'ready'`；其余返回 `incompatible` 或 `missing` |
| `TmuxControlParser` CRLF 与 UTF-8 | 含 `\r\n` 结尾的 `%output` / `%extended-output` / `%begin`..`%end`；3 字节中文 UTF-8 跨两帧拆分 | `tmux-protocol.ts` | 行尾 `\r` 被干净剥离不进入终端字节流；跨帧中文在流式解码后完整无乱码 |
| UTF-8 / VT 感知输入分片 | 超过 256 字节的中英混排文本 + `ESC [ A` / `ESC [ 200~` 序列落在 256 字节边界 | `buildControlSendLiteralCommands` | 任何分片边界都不劈开 UTF-8 多字节码点或完整 VT 控制序列 |
| 控制命令超时熔断 | 模拟控制管道挂起不返回 `%end` | `TerminalActor.#sendControlCommand` | 5s 后命令 reject、触发 `detach()` 与重连，后续输入队列不死锁 |
| Windows 路径边界矩阵 | 盘符大小写（`C:\Work` vs `c:\work\sub`）、前缀欺骗（`C:\work2`）、跨盘符（`D:\work`）、合法 `..cache`、UNC 根/子目录（`\\srv\share\sub` vs `\\srv\other`）、`\\.\`、`\\?\`、ADS（`C:\work:ads`）、`C:rel`、保留设备名（`C:\work\CON` / `NUL.txt`） | `presets.ts` 路径校验单测 | 合法子目录与 `..cache` 放行；所有逃逸与非法形态一律拒绝 |
| Windows 状态机与标题提取 | `foregroundCommand: 'pwsh.exe'` / `'powershell.exe'` / `'claude.exe'`；`cwd: 'C:\\Users\\dev\\repo'` | `state-machine.ts`、`presets.ts`、`client/types.ts` | 正确识别交互 Shell 与 `claude` Agent；自动标题提取文件夹名 `repo` |

### 端到端集成测试（[terminal-e2e.integration.test.ts](../../packages/hub/test/terminal-e2e.integration.test.ts)）

移除顶部对 `process.platform === 'win32'` 的无条件拦截，改为按目标节点实际能力门控：POSIX 节点测 `tmux`，Windows 节点在受控 `psmux` 满足白名单门禁时执行以下验收套件（不满足门禁时调用 `t.skip('理由')` 并输出探测诊断）；同步适配测试清理 helper，确保用例结束后按隔离 `PSMUX_DATA_DIR` 彻底清理测试会话。

#### 阶段 1：核心持久性与生命周期验收（P0）

1. **Junction 逃逸拦截**：在 Windows 工作区内创建指向工作区外的 Directory Junction（`mklink /J`），在 `Profile.restrictToCwd` 约束下以该 Junction 为 `cwd` 调用 `terminal.create`，断言返回 `403 path_outside_workspace`。
2. **创建、中文输出与 `$PID` 采集**：在合法 Windows 工作区创建 PowerShell 终端，通过控制链路发送 `Write-Output "HELMX_PID=$PID 中文验收测试"`，断言前端 WS 与 `terminal.read` 均收到无乱码 UTF-8，记录 `initialPid`。
3. **浏览器刷新恢复**：断开并重新建立浏览器 WS 连接，断言 hydration 快照包含 `"中文验收测试"`，继续输入 `Write-Output "PID2=$PID"` 验证 `PID2 === initialPid`。
4. **Hub 重启恢复**：重启 Hub 进程并执行 `reconcile`，断言通过 `-L helmx-<ownerId>` 与 `@helmx_owner` / `@helmx_term_id` 找回终端，重新 attach 后历史输出可恢复且 `$PID === initialPid`。
5. **Windows Node 重启恢复**：停止并重启独立的 Windows `@helmx/node` 守护进程，节点重连后重新 attach，断言 `$PID === initialPid` 且输入输出持续可用。
6. **退出保留、重启与彻底关闭**：触发进程退出断言 `processState === 'exited'` 且 `exitCode` 可读，执行 `terminal.restart` 验证 `generation` 递增且会话恢复运行；最后调用 `terminal.close`，断言 `list-sessions` 不再包含该会话且 Windows 上对应进程已终止无孤儿残留。

#### 阶段 2：全屏 TUI 交互验收（P1，阶段 1 通过后执行）

1. **禁止隐式分屏**：启动 Codex 或 Claude Code，断言未触发后台 `split-window`（验证 `claude-code-fix-tty off` 生效）。
2. **TUI 刷新恢复**：在全屏 TUI 运行中重连浏览器 WS，断言屏幕内容完整、光标显隐与位置准确、无花屏残影。
3. **连续动态缩放**：连续触发 `100x30` → `140x42` → `80x24`，断言重排正常无错行。
4. **`Ctrl+C` 中断**：在 TUI 运行任务或输入态发送 `Ctrl+C`，断言立即中断而不误杀终端会话。
5. **中文与大段粘贴**：发送含中文与超过 512 字节的多行文本，断言无截断、无乱码、无误触 `Esc`。
