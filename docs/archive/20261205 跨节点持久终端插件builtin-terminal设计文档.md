## 背景

### 现状与问题

`helmx` 已具备微内核持久会话引擎（`Pi Durable`）、跨节点执行环境（`@helmx/envfabric` + `@helmx/node` 反向 WS 隧道）、20 个可独立停用的内置插件（含 `workflow` / `swarm` / `worktree` / `changes` / `notes` / `port-forward`）以及统一 Quiet Surface Web 控制台。但在实际日常工程与多 Agent 协作中，仍缺少**长在计算节点上的交互式持久化 Web 终端**能力：

- **外部 CLI Agent 缺少节点原生入口**：开发者在本地及远端开发机/GPU 节点上高频运行 `agy`、`claude`（Claude Code）、`codex` 等原生 TUI CLI Agent。现有 `bash` 工具是一次性非交互命令，无法承接交互式 TUI、实时审批确认、斜杠命令与随时人工接管；独立网页终端（如借鉴对象 `tern`）又强依赖 SSH 主机与凭证管理，无法复用 `helmx` 已打通的反向隧道节点。
- **多 CLI Agent 并行时缺乏轻量状态感知**：普通网页终端每个标签页都是黑盒，同时在多个节点运行 3~5 个 CLI Agent 时，用户无法第一时间分辨谁在运行（`working`）、谁卡在等待权限审批（`blocked`）、谁已经后台完成（`done`）。
- **终端与 Helmx 生态割裂**：无法将运行中的终端与 `builtin:changes`（实时彩色 Git Diff）或 Helmx 对话原生左右分屏，也无法通过 `@` 引用终端近期输出，更无法让 Helmx 的主力助理或 `builtin:workflow` 以标准化动作拉起、等待并在需要时交接给人类接管 TUI。
- **底层机制与发版契约约束**：
  1. `@helmx/node` 发布制品在 CI 中存在精确依赖硬门禁（外部依赖必须且只能是精确版本的 `birpc` 与 `ws`，见 [releasing.md](../releasing.md)），**严禁引入 `node-pty` 等需要 C++ 编译或分平台原生二进制的依赖**；
  2. 现有 `ExecutionEnv.exec` 为单向一次性命令（无流式 `stdin`），`openTunnel` 面向 TCP 套接字透传且在 `describeNodeBusy` 中会阻断节点自动升级；
  3. 浏览器原生 `WebSocket` 无法携带 `Authorization: Bearer` 请求头，而 `helmx` 全站坚持 **Bearer Token 绝不进入 URL Query** 的安全红线（见 [plugin-client.ts](../../packages/web/src/lib/plugin-client.ts) 与 [use-sse-events.ts](../../packages/web/src/lib/use-sse-events.ts)），且 `@helmx/kernel` 保持传输中立（不出现 HTTP/WS 对象）。

### 目标与边界

本次设计以**极简微内核机制 + 单一内置插件 `builtin:terminal`** 的方式，吸收 `tern` 的永生会话与桌面/移动端渲染工程精华，结合 `herdr` 的 Agent 四态心智模型，打造与 `helmx` 深度融合的跨节点持久终端：

1. **零原生依赖的跨节点持久终端**：仅在底层补齐两条零业务语义的通用机制（EnvFabric 跨节点双向管道 `openPipeProcess` 与传输中立插件通道 `ctx.channel`），在 Linux / macOS / WSL2 节点上以独立隔离的 `tmux -L helmx -C`（Control Mode）承载真实内核 PTY 与永生保活——关浏览器、手机断网、Hub 重启乃至 `@helmx/node` 自动升级重启均不中断终端内正在运行的 CLI Agent。
2. **单插件 + 声明式 Preset（零代码扩展任意 CLI Agent）**：不为每个 CLI 拆独立插件，内置 `shell` / `agy` / `claude` / `codex` 开箱预设并支持节点 `PATH` 自动探测，同时允许用户零代码自定义任意 CLI 预设。
3. **确定性优先的分层 Agent 状态感知**：基于 Hub 单例 Actor 后台常驻观测，融合终端原生协议（OSC 9/777/99、BEL）+ 零网络零凭据的本机 `tmux` 选项 Hook + `tmux -C` 原生订阅 + 极简静默兜底，产出 `working / blocked / done / idle` 四态，点亮宿主 `SidebarItemBadge` 全局注意力角标。
4. **复用 Helmx 既有编排与界面生态**：通过五端平权 `ctx.action`（`create / read / send / wait / close` 等）让终端成为 `helmx` 主力助理与 `builtin:workflow` 的原子执行积木；前端接入顶层 `workspaceTabs`（与对话、`builtin:changes` 原生左右分屏）、对话伴随 `workbenchPanel`、节点详情插槽、`@` 上下文引用与 `Mod+K` 检索，并提供桌面/移动端完整体验。

**非目标与明确排除的设计**：

- **首期不支持在原生 Win32 节点上启动终端**：仅支持装有 `tmux` 的 Linux / macOS / WSL2 节点（原生 Win32 节点显式返回 `400 terminal_platform_unsupported`；Windows 桌面浏览器或 Windows Hub 连接 POSIX 远端节点 100% 正常可用，Windows CI 全绿）。
- **不引入 `node-pty`、SSH 连接池或外部 Rust `herdr` 守护进程**：不破坏 `@helmx/node` 的双纯 JS 依赖自升级契约，也不预留脱离现实的抽象后端接口（YAGNI）。
- **不在终端插件内重复建设多 Agent 编排器、网格监控大屏（Fleet Grid）或内置 Git Worktree 创建流**：编排继续归属 `builtin:workflow` / `builtin:swarm`，工作树隔离归属 `builtin:worktree`，多终端切换与并排复用宿主 `WorkspaceTabBar` 与原生分屏。
- **不对每个 CLI Agent 单独建插件**：所有常规 CLI 均以 `builtin:terminal` 内的声明式 Preset 承载。

建议分支：`feat/terminal-plugin`（建议名称，当前尚未创建）。

---

## 整体设计

包依赖严格保持既有 DAG 方向（`@helmx/hub` -> `@helmx/hub-http` / `@helmx/kernel` / `@helmx/plugins` -> `@helmx/envfabric` -> `@helmx/env-io` / `@helmx/protocol`；前端 `@helmx/plugins` 客户端经 `@helmx/plugin-build` 预编译为 `dist-client/`，浏览器专属依赖 `@xterm/*` 严格留在 `devDependencies`，绝不渗入服务端 `@helmx/hub` payload）。

```mermaid
flowchart LR
  Web["Web Browser (xterm.js + 移动端工具条/选区层)"]
  HubHttp["@helmx/hub-http (/ws/plugins + 首帧 Ticket 握手)"]
  Kernel["@helmx/kernel (PluginHost ctx.channel + Ticket 校验)"]
  Plugin["builtin:terminal (单例 TerminalActor + Presets + 状态机)"]
  EnvFabric["@helmx/envfabric (openPipeProcess 复用 /ws/node-tunnel)"]
  Node["@helmx/node (spawn stdio pipe, 仅依赖 birpc + ws)"]
  Tmux["Node tmux Server (-L helmx -f /dev/null)"]

  Web -->|"1. Bearer POST 换 10s 单次 Ticket"| HubHttp
  Web <-->|"2. WS 首帧 auth(ticket) + 二进制输出/控制帧"| HubHttp
  HubHttp <-->|"PluginChannelConnection (传输中立)"| Kernel
  Kernel <--> Plugin
  Plugin <-->|"每活跃终端唯一 1 条 tmux -C 控制管道"| EnvFabric
  EnvFabric <-->|"local 直连 / remote 复用 /ws/node-tunnel"| Node
  Node <-->|"stdin/stdout 管道 (detachable)"| Tmux
```

核心架构决策（经两轮架构与源码 Review 收敛）：

1. **`tmux -C` Control Mode + `openPipeProcess` 实现零原生依赖真 PTY**：Node.js 标准库无 `openpty`，通过纯 `child_process.spawn(..., { stdio: 'pipe' })` 驱动节点上的 `tmux -L helmx -f /dev/null -C`，由 `tmux` 在内核侧托管子进程真实 PTY。`%output` 输出原始字节流、`refresh-client -C` 文本调尺寸、`send-keys -H` 十六进制发键，零 `node-pty` 依赖、零外层 tmux 状态栏套娃，且彻底隔离用户个人 `~/.tmux.conf`。
2. **Hub 侧每活跃终端维护唯一 1 条 `TerminalActor` 管道并内存扇出**：不采用 `tern`“每浏览器一条独立附着管道”的做法。Hub 单管道在 0 浏览器打开时依然保持轻量观测，确保后台 `SidebarItemBadge` 注意力提示、`read` 环形缓冲与 `wait` 动作持续生效；多个浏览器查看同一终端只占 1x 跨节点带宽，单个弱网客户端积压超过 `512 KiB` 时仅对该客户端标记 `desynced` 暂停推流、排空后以单帧快照自愈，绝不拖慢桌面端或后台状态机。
3. **传输中立 `ctx.channel` + 首帧单次 Ticket WS 握手**：前端先以常规 `Authorization: Bearer` 请求 `POST /api/plugins/:pluginId/channels/:channelId/ticket` 换取 `10s` 单次内存 Ticket，再建立 `/ws/plugins/:pluginId/:channelId` 并在首帧发送 `{ type: 'auth', ticket, params }`——Bearer Token 与 Ticket 均不进入 URL；`@helmx/kernel` 不出现 `ws` / HTTP 对象。
4. **零网络、零凭据的终端内 Hook 上报**：远端 `@helmx/node` 未安装 `helmx` CLI，且 Hub 重启后旧内存 `process` Token 会全部失效。因此不设 HTTP `terminal.notify` 动作，终端内官方 Hook 直接调用本机零鉴权的 `tmux -L helmx set -p @helmx_state "<state>:<summary>"`（或向 `/dev/tty` 输出标准 OSC 9/777），经 `tmux -C` 订阅即时推回 Hub，跨节点、零凭据暴露且跨 Hub 重启永久有效。
5. **`detachable: true` 管道与 `inUse()` 解耦自动升级与插件停用**：`tmux` Server 独立脱离 `@helmx/node` 进程组，因此 `openPipeProcess` 声明 `detachable: true` 后，空闲观测管道不阻断 `describeNodeBusy` 自动升级，节点 `beginUpgrade` 排空时主动关闭 `tmux -C` 客户端管道（不动 `tmux` Server），升级重连后自动无损重挂；同时浏览器 WS 查看连接归入 `inUse()`（支持 `--force`）而非硬阻断 `liveTasks()`，避免前端无法停用插件的死锁。
6. **原子水合切流与原始 `Uint8Array` 透传**：利用 `tmux -C` 通知与 `%begin...%end` 命令块严格保序的特性，在同一控制流内发 `capture-pane -e -p` 完成新订阅者零丢字、零重字水合；`%output` 解开八进制转义后以原始字节 `Uint8Array` 透传给浏览器 `xterm.write(Uint8Array)`，严禁服务端按行 `.toString('utf8')` 撕裂跨帧多字节中文。

---

## 详细设计

### 1. 底层通用机制一：跨节点双向管道进程（`openPipeProcess`）

零业务语义（不感知 `tmux` 或终端），分布于 `@helmx/protocol`、`@helmx/envfabric`、`@helmx/node` 与 `@helmx/kernel` 的 `ExecutionTargetPort` / `HelmxHostEnvApi`：

- **能力握手（`@helmx/protocol`）**：`NodeCapabilities` 新增可选字段 `pipeProcess?: boolean`；未声明该能力的旧版远端节点调用时显式返回 `501 node_capability_unsupported`。
- **调用契约**：
  ```ts
  export interface OpenPipeProcessInput {
    command: string
    args?: readonly string[]
    cwd: string
    env?: Record<string, string>
    /** true 时以脱离守护进程组方式启动（防止节点重启波及后台 daemon）。 */
    detached?: boolean
    /**
     * true 表示该流仅承载可重连观测/控制连接：
     * - 空闲期不阻断节点自升级（describeNodeBusy 不因其恒为忙）；
     * - 节点进入 beginUpgrade 排空时可直接优雅关闭该管道以放行升级。
     */
    detachable?: boolean
  }

  export interface PipeProcessHandle {
    readonly stdin: Writable
    readonly stdout: Readable
    readonly stderr: Readable
    readonly exited: Promise<{ exitCode: number | null; signal: string | null }>
    kill(signal?: NodeJS.Signals): void
    close(): void
  }
  ```
- **传输复用（零新网关、零新 npm 依赖）**：
  - `local` 节点：直接 `child_process.spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached })`；
  - 远端 `@helmx/node`：新增 birpc 方法 `nodePipeOpen` / `nodePipeAbort`，复用既有 `/ws/node-tunnel` 反向二进制 Duplex 通道（单帧上限沿用 `1 MiB`）。流内采用极简 5 字节定长包头复用通道：`[1-byte tag][4-byte uint32BE length][payload]`：
    - `0x01`（Hub -> Node）：`stdin` 字节块；
    - `0x02`（Node -> Hub）：`stdout` 字节块；
    - `0x03`（Node -> Hub）：`stderr` 字节块；
    - `0x04`（Hub -> Node）：控制帧 JSON（`{ type: 'kill', signal }`）；
    - `0x05`（Node -> Hub）：退出帧 JSON（`{ type: 'exit', exitCode, signal }`）。
- **错误与排空语义**：
  - 目标节点离线：`0ms` 快失败 `409 node_offline`（绝不回退 `local`）；
  - 目标节点处于排空态：拒绝新建并报 `503 node_draining`；
  - 节点进入升级排空时：`NodeEnvRpcServer` 优先向所有 `detachable: true` 管道子进程发 `SIGTERM` 并关闭隧道，不阻塞升级等待器。

### 2. 底层通用机制二：传输中立的插件双向通道（`ctx.channel`）

严格遵循 `@helmx/kernel` 传输中立与 `@helmx/hub-http` 独占传输编码的架构边界（与 `EventStreamSink` / `sse.ts` 同构）：

- **内核层（`@helmx/protocol` + `@helmx/kernel`）**：
  - 插件经 `ctx.channel({ id, maxPayloadBytes?, onConnect })` 注册命名双向通道；
  - 内核仅暴露抽象 `PluginChannelConnection`（`send(data: string | Uint8Array)`、`onMessage(fn)`、`onClose(fn)`、`close(code?, reason?)`、`bufferedAmount()`），不出现任何 `ws` / `IncomingMessage` 类型；
  - 内核内置单次短效 Ticket 签发与原子消费表（`issueChannelTicket` / `consumeChannelTicket`）：随机 256-bit Token、`10s` 过期、单次消费即销毁、绑定 `(pluginId, channelId, epoch, authKind)`；插件停用或重载递增 `epoch` 时，未消费 Ticket 立即失效，活跃连接由宿主调用 `close(4009, 'plugin_stopped')` 统一回收。
- **HTTP/WS 传输层（`@helmx/hub-http`）**：
  - 鉴权换票路由：`POST /api/plugins/:pluginId/channels/:channelId/ticket`（走标准 Bearer 鉴权门禁；仅允许 `authKind === 'user'` 签发浏览器交互通道票据；插件未启用报 `409 plugin_disabled`）；
  - WS 升级路由：在 `startHub` 的 `http.Server` 上复用 [ws-upgrade-route.ts](../../packages/envfabric/src/ws-upgrade-route.ts) 模式挂载 `/ws/plugins/:pluginId/:channelId`（天然兼容 Vite 开发服务器既有的 `/ws` 代理）；
  - 首帧握手守卫：建连后启用 `10s` 首帧超时定时器，首帧必须为 `<= 4096` 字节的 JSON `{ type: 'auth', ticket, params? }`；校验通过回复 `{ type: 'ok' }` 后才交接给插件 `onConnect(conn, params)`，否则回发错误帧并以 `4004` 关闭——**Bearer Token 与 Ticket 均永不出现在 URL Query 中**。

### 3. `builtin:terminal` 存储模型与 `tmux -C` 会话引擎

#### 3.1 分层存储契约

| 存储载体 | 作用域与持久化 | 字段与容量守卫 |
| :--- | :--- | :--- |
| `ctx.doc('sessions', { items: [] }, { public: true, durable: true })` | 全局期望状态终端清单 | `id`, `nodeId`, `cwd`, `title`, `presetId`, `tmuxSessionName`, `conversationId?`, `createdAt`, `desiredState: 'open' \| 'closing'`；上限 `MAX_TERMINALS = 100` |
| `ctx.doc('presets', { items: [] }, { public: true, durable: true })` | 自定义预设与覆写 | 用户新增/覆写的 `TerminalPreset` 列表与隐藏的内置预设 ID；上限 `50` 条 |
| `ctx.doc('runtime', ..., { public: true, durable: false })` | 内存瞬态运行态与角标聚合 | 每终端 `{ lifecycle, agentState, foregroundCommand, paneTitle, attachedClients, lastSummary, lastActivityAt, exitCode? }`，以及顶层聚合 `{ attentionCount, attentionTone, hasWorking }`（状态跳变即时推送，高频输出时间戳按 `1s` 合并节流） |
| Actor 内存环形缓冲 | 非持久化内存 | 单终端最近 `500` 行 / `256 KiB` 去 ANSI 行缓冲，仅服务状态探测与 `read` 快速兜底，绝不写盘 |

#### 3.2 `tmux -C` 会话管理与并发背压

- **独立隔离 Server**：全部命令固定前缀 `tmux -L helmx -f /dev/null`，会话创建时统一配置：
  - `set-option -t <sess> @helmx_term_id <id>`（重命名不丢身份）；
  - `set-option -t <sess> remain-on-exit on`（CLI Agent 自然退出后保留最终输出并标记 `lifecycle: 'exited'`，绝不静默重跑有副作用的命令）；
  - `set-option -t <sess> history-limit 10000`、`set-option -t <sess> allow-passthrough all`、`set-option -t <sess> extended-keys on`、`set-window-option -t <sess> window-size latest`。
- **平台与节点探针**：
  - 目标节点 `platform === 'win32'` 时 `0ms` 返回 `400 terminal_platform_unsupported`；
  - POSIX 节点按节点缓存探测结果（节点重连或手动触发刷新）：一次轻量 `exec` 校验 `tmux -V`（要求 `>= 3.0`，若未安装显式报 `409 terminal_tmux_unavailable` 并附安装指引）并批量 `command -v` 探测所有 Preset 的 `probeBinary`。
- **单例 `TerminalActor` + 原子水合切流**：
  - 每个处于 `desiredState: 'open'` 且所在节点在线的终端，在 Hub 持有唯一 1 个 `TerminalActor`，通过 `openPipeProcess(..., { detachable: true })` 维持 `tmux -L helmx -C attach-session -t <sess>` 控制管道；
  - 浏览器连入后，Actor 往**同一条 `tmux -C` 流**写入 `capture-pane -e -p -S -2000 -t <pane>` 与格式查询（`#{alternate_on}`, `#{cursor_x}`, `#{cursor_y}`, `#{pane_width}`, `#{pane_height}`）。利用 `tmux -C` 协议保证（通知永不插入 `%begin...%end` 块内，且严格按时间序交错），该新订阅者在 `%end` 之前暂存屏蔽旧 `%output`，收到 `%end` 后先发完整 `snapshot` 帧再立即切入 `%end` 之后的实时二进制 `%output` 帧，彻底消除水合竞态；
  - `%output %<pane> <escaped>` 解码 `\xxx` 八进制转义为原始 `Uint8Array`，直接作为 WS 二进制帧发给浏览器 `xterm.write(Uint8Array)`（避免跨帧 UTF-8 多字节字符被拆裂）；
  - 键盘输入在服务端转为 `send-keys -t <pane> -H <hex...>` 写入 `tmux -C` stdin，杜绝任何 shell 引号或控制字符注入；
  - 尺寸调整经 `80ms` 防抖合并为 `refresh-client -C <cols>x<rows>`，由最后产生焦点/输入的客户端主导（`window-size latest`）；
  - 单浏览器 WS `bufferedAmount() > 512 KiB` 时，Actor 仅将该订阅者标为 `desynced` 停止推送增量帧，待其排空后单发一次 `capture-pane` 快照并恢复实时流。
- **跨重启恢复与离线延迟清理**：
  - Hub 重启或节点经 `node.changed` 重连上线后，`reconcile()` 列举节点上 `tmux -L helmx list-sessions -F '#{@helmx_term_id}\t#{session_name}\t#{pane_dead}'`：存量会话静默接回 Actor；标记为 `desiredState: 'closing'` 的离线墓碑自动补杀 `kill-session` 并移除记录；物理上已消失的旧记录标记为 `exited` 供用户一键重启或清理。

### 4. 声明式 Preset 与三层确定性优先 Agent 状态感知机

#### 4.1 声明式 `TerminalPreset`

```ts
export interface TerminalPreset {
  id: string                  // 'shell' | 'agy' | 'claude' | 'codex' | 用户自定义
  name: string
  icon?: string               // HelmxIcon 名称（禁 Emoji）
  command?: string            // 缺省启动登录 shell
  args?: string[]
  env?: Record<string, string>
  probeBinary?: string        // 节点 PATH 探测目标名
  statusStrategy?: 'shell' | 'agent-hook' | 'agent-heuristic'
  blockedPatterns?: string[]  // 仅 agent-heuristic 兜底用的高置信阻塞特征词
  builtin?: boolean
}
```

内置 4 个开箱预设：`shell`、`agy`、`claude`、`codex`。创建终端时自动向子进程注入 `HELMX_TERMINAL_ID=<id>` 与 `HELMX_TMUX_SOCKET=helmx`（绝不注入用户账户明文主 Token）；用户可在设置面板或 CLI 随时新增/覆写/删除自定义 CLI 预设，零代码支持任意新 CLI Agent。

#### 4.2 三层信号融合状态机

每个终端维护四态：`working`（工作中）、`blocked`（等待人类审批/回答）、`done`（后台完成待查看，聚焦终端即归位 `idle`）、`idle`（空闲待命）。高优先级层覆盖低优先级层，跳变防抖 `400ms`：

1. **L1 确定性事件（最高优，零误报）**：
   - 解析实时输出流中的标准 **OSC 9 / OSC 777 / OSC 99** 通知与响铃 **`\a` (BEL)**；
   - 通过 `tmux -C` `refresh-client -B` 订阅窗格自定义选项 `#{@helmx_state}`：对于支持官方 Hook 的 CLI（如 `claude` 可选开启 Hook 集成），Hook 直接在节点本机执行零鉴权、零网络的 `tmux -L "$HELMX_TMUX_SOCKET" set -p @helmx_state "blocked:<摘要>"` / `"done:<摘要>"` / `"working"`，立即经现有控制管道推回 Hub。
2. **L2 `tmux` 原生进程与标题订阅（零轮询）**：
   - 订阅 `#{pane_current_command}`、`#{pane_title}`、`#{pane_dead}`，精准捕捉进程退出、切回 Shell 与 OSC 标题中的运行态 spinner。
3. **L3 极简启发式兜底（仅对无 Hook 的 Agent Preset 生效）**：
   - 存在持续输出流 → `working`；输出静默超 `3s` 后仅扫描环形缓冲底部最后 8 行去 ANSI 文本：命中高置信确认词（如 `Do you want to proceed?`、`Allow` / `permission`、`y/n` 或 Preset 自定义 `blockedPatterns`）→ `blocked`；否则若此前处于 `working` 且当前无聚焦查看者 → `done`，有聚焦查看者（或用户随后点开聚焦）则立即归位 `idle`。
- **全局角标聚合**：`attentionCount` 统计全部处于 `blocked` 或未读 `done` 的终端数；只要存在任一 `blocked`，`attentionTone` 取 `'warn'`（琥珀色），否则有未读 `done` 取 `'ok'`（绿色）；无待处理但存在 `working` 时置 `hasWorking: true` 显示克制活动圆点。

### 5. `ctx.action` 五端契约、受管技能与生态咬合

#### 5.1 公开动作清单（`visibility: 'public'`，`exposeToPrompt: false`）

不向模型注入直投工具，保持零模型工具税；统一经 HTTP `/api/actions/builtin%3Aterminal/*`、`helmx terminal <subcmd>` CLI、`run_action`、Workflow DSL 与 Web 调用：

| 动作 ID | CLI 路径 | 幂等 | 说明 |
| :--- | :--- | :--- | :--- |
| `list` | `helmx terminal list` | 是 | 列出所有终端期望状态、运行态、`agentState` 与 `nodeOnline` |
| `probe_node` | `helmx terminal probe --node-id <id>` | 是 | 探测节点平台、`tmux` 版本与已安装 Preset 清单 |
| `create` | `helmx terminal create --node-id <id> --cwd <dir> [--preset <id>]` | 否 | 在目标节点创建持久终端（可选自定义 `command/args`、`title`、`conversationId`） |
| `read` | `helmx terminal read --id <id> [--lines <n>] [--ansi]` | 是 | 读取当前屏显与近期回滚（默认 120 行、上限 500 行），经 `SecretStash` 自动脱敏 |
| `send` | `helmx terminal send --id <id> [--text <str>] [--enter] [--keys <json>]` | 否 | 发送文本或具名按键（如 `C-c`、`Escape`、`Enter`、`Up`） |
| `wait` | `helmx terminal wait --id <id> [--states <json>] [--timeout-ms <n>]` | 是 | 等待终端进入指定状态（默认 `['blocked', 'done', 'exited']`，上限 30m，支持取消）；设为 `idempotent: true` 以允许 `builtin:workflow` 在 Hub 重启 `resume` 时安全重入等待而不误标 `workflow_action_uncertain` |
| `restart` | `helmx terminal restart --id <id>` | 否 | 重启已退出的终端会话（按原 `cwd` / `presetId`） |
| `rename` | `helmx terminal rename --id <id> --title <str>` | 否 | 更新终端显示标题 |
| `close` | `helmx terminal close --id <id>` | 否 | 关闭终端并销毁远端 `tmux` 会话（节点离线则写入墓碑待重连清理） |
| `presets_list` | `helmx terminal presets` | 是 | 列出生效的全部内置与自定义 Preset |
| `preset_save` | `helmx terminal preset-save` | 否 | 新增或覆写自定义 CLI Preset |
| `preset_delete` | `helmx terminal preset-delete --id <id>` | 否 | 删除自定义 Preset（或重置内置 Preset 覆写） |
| `complete_terminals` | `helmx terminal complete` | 是 | 供 `@` 补全器返回结构化 `ContextReference` 候选项 |

#### 5.2 7 处宿主与生态集成（零插件 ID 硬编码）

1. **Activity Rail 独立入口 + 注意力角标**：`ctx.ui.sidebarItem`（`quickEntry: true`，图标 `terminal`，`badge: { doc: 'runtime', countField: 'attentionCount', toneField: 'attentionTone', dotField: 'hasWorking' }`）。
2. **全屏主视图 + 顶层标签平权**：`ctx.ui.screen`（`id: 'workspace'`，`workspaceTabs: { keyParams: ['id'], requiredKeyParams: ['id'], itemIcon: 'terminal', titleParam: 'id' }`），支持与 Helmx 对话、`builtin:changes` 原生左右分屏。
3. **对话伴随工作台面板**：`ctx.ui.workbenchPanel`（`id: 'terminal'`，`layout: 'full-bleed'`，`preferredWidth: 'wide'`），自动筛选当前对话 `(nodeId, cwd)` 关联终端或一键就地创建。
4. **节点详情抽屉扩展**：`ctx.ui.slot`（`NODE_DETAIL_SECTION_SLOT`），展示该节点 `tmux` 探测状态、活跃终端列表与「在此节点新建终端」。
5. **双向喂上下文**：`ctx.ui.composerCompleter`（`trigger: '@'`，数据源 `complete_terminals`）+ `ctx.provide(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID)`；在对话输入框打 `@` 引用终端近期脱敏屏显，在终端自由选区层一键「问 Helmx」唤出待命页。
6. **全局秒搜与快捷指令**：提供 `helmx.search`（`meta.surfaces: ['nodes', 'conversation']`，空态置顶 `blocked` / `done` 终端）与命令面板入口（「新建终端」「跳至下一个待确认终端」）。
7. **受管技能 `terminal`**：`service.start()` 自举 `managedByPlugin: 'builtin:terminal'` 技能，指导助理通过 `run_action` 编排外部 CLI Agent 并在 `blocked` 时交接人类，停用插件即同步下线。

### 6. 安全边界、权限守卫与两段式停用

- **受限角色工作区守卫**：当调用会话所属 Profile 显式开启 `restrictToCwd === true` 时，`create` 严格校验同 `nodeId` 且 `cwd` 词法与规范路径均位于 `conversation.cwd` 内（越界报 `403 path_outside_workspace`）；普通会话与人类享有跨节点全平权。
- **Plan Mode 只读守卫**：所有写动作声明 `idempotent: false`，处于 `builtin:plan` 只读规划态时由 `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` 自动拦截（`403 action_read_only_violation`）；`list / read / probe_node / wait` 放行。
- **`SecretStash` 如实边界**：`read` / `wait` 等动作返回值经内核自动脱敏（防已登记凭据进入模型上下文）；交互终端二进制流直通人类浏览器，不伪称对 shell 进程本身零泄漏。
- **两段式停用与优雅脱离**：
  - `liveTasks()`（硬阻断，不可 `--force`）：仅包含在途短周期 Action（由 `PluginTaskTracker` 自动计入）；`wait` 支持响应中止信号释放；
  - `inUse()`（软阻断，可 `--force`）：存在运行中的终端会话或活跃浏览器 WS 查看连接时返回 `409 plugin_in_use` 并列出清单；
  - `stop()` 优雅脱离：关闭所有浏览器 WS（`4009 plugin_stopped`）并断开 Hub 侧 `tmux -C` 附着管道，**绝不杀掉节点上正在运行的 `tmux` 会话**；重新启用插件后自动无损接回。

### 7. Web 桌面 / 移动端前端与构建隔离

- **构建与 CSS 隔离（遵守 `client-containment.ts` 与 `plugin-css-scope.ts`）**：
  - `@xterm/xterm` 与 `@xterm/addon-fit / search / web-links / webgl` 仅放在 `@helmx/plugins` 的 `devDependencies`（源码模式参照 [mermaid.ts](../../packages/plugins/src/mermaid.ts) 声明 `npmDependencies`），经 `@helmx/plugin-build` 预编译进 `dist-client/` 按需异步 chunk 加载，服务端 `@helmx/hub` 制品 0 字节增量；
  - `xterm.css` 内联放置于 `packages/plugins/src/terminal/client/xterm.css` 相对导入（遵守 `cssPolicyPlugin` 禁止跨 `clientRoot` `@import` 规则），并由编译期自动包进 `:where([data-plugin-id="builtin:terminal"])`。
- **Quiet Surface 交互与保活守卫**：
  - 严守 [helmx-ui HIG](../../.helmx/skills/helmx-ui/SKILL.md)：零 Emoji（全部 `<HelmxIcon>`）、`32/28/22px` 标尺、禁用原生 `<select>` 与裸 `localStorage`（字体大小、按键条配置均经 `usePersistedState` 持久化）、所有 `:hover` 置于 `@media (hover: hover)` 内；
  - 新建终端与 Preset 管理走右侧 `520~560px` `<DetailDrawer>`，目录选择直接复用 `@helmx/plugin-client` 的 `<DirectoryInput nodeId={...} />`，关闭销毁走 `<ConfirmDialog danger />`；
  - **禁止裸挂离屏 DOM 到 `document.body`**（否则丢失 `data-plugin-id` 作用域导致字宽测量崩溃并泄漏节点）：依托宿主 `ScreenWindowStage` 的 `<Activity>` 在插件根节点内保活，同时配合单租约 WebGL 调度（仅当前激活可见终端持有 WebGL 渲染器，后台退回 DOM/Canvas）；
  - **`<Activity mode="hidden">` 防缩屏守卫**：`ResizeObserver` 回调硬性守卫 `active && width > 0 && height > 0` 后才调用 `FitAddon.fit()` 并上报 `resize`，杜绝切走标签时将远端 TUI 挤压成最小列宽。
- **移动端一等公民工程（吸收 `tern` 核心能力）**：
  - 底部人体工学快捷按键条（`Esc`、`Tab`、`Ctrl`、`↑↓←→`、`Ctrl+C`、`Enter` 与自定义转义键）+ `visualViewport` 视口自适应 + 触控惯性滚屏；
  - 可选一键切换内置自绘软键盘（彻底规避手机系统输入法自动大写、联想词截键问题）；
  - 一键呼出 **纯文本自由选区层（Text Selection Overlay）**，将当前可见屏与回滚历史映射为原生 HTML `<pre>`，支持原生手柄划选及顶置 **全选 / 复制 / 问 Helmx** 操作。

---

## 验证与测试策略

严格遵守 [AGENTS.md](../../AGENTS.md) 测试分层与 `pnpm check:hygiene` 六红线：

1. **单元测试（`test:unit`，无真实 `tmux` / 网络依赖）**：
   - `tmux -C` 控制流解析器（`%begin/%end/%error`、`%output` 八进制解码与跨帧多字节 UTF-8 字节保真、`%subscription-changed` 增量解析、半包拼接）；
   - 三层 Agent 状态机（OSC 9/777/99、BEL、`@helmx_state`、静默超时 + 阻塞特征词、防抖与聚焦消警 `done -> idle`）；
   - Preset Schema 校验、`Profile.restrictToCwd` 边界守卫、`ChannelRegistry` Ticket 单次原子消费与 `epoch` 过期失效。
2. **集成测试（`test:integration`）**：
   - EnvFabric `openPipeProcess` 本地与真实 `@helmx/node` 远端复用隧道的双向流、背压、离线 `409` / 排空 `503` / 旧节点 `501`；
   - `detachable: true` 在 `describeNodeBusy` 与节点升级排空时的行为验证（升级不被空闲终端卡死、升级后 `tmux` 会话无损重挂）；
   - `@helmx/hub-http` `/ws/plugins` 首帧 Ticket 握手、10s 超时断开、非法票据拒绝、停用守卫 `inUse()` vs `liveTasks()` 与 `stop()` 不杀 `tmux`；
   - POSIX 真实 `tmux -L helmx-test-*` 端到端闭环（创建 → 原子水合 → 发键 → 读屏脱敏 → resize → `wait` 状态变更 → Hub 重启对账恢复 → 关闭销毁与离线延迟墓碑）；Windows 平台验证诚实返回 `400 terminal_platform_unsupported`；
   - 前端 Happy-DOM 交互测试（新建抽屉、状态角标、`<Activity mode="hidden">` 0×0 忽略守卫、自由选区与「问 Helmx」、停用即净身）。
3. **构建与发版制品验收**：
   - `pnpm verify` 全量通过；
   - `packages/payload` 制品验收锁定 `@helmx/node` 外部依赖仍严格仅为 `birpc` + `ws` 且 `@xterm/*` 零渗入服务端 `@helmx/hub` 制品。

---

## 分阶段实施里程碑（供后续拆解执行计划）

1. **M1 — 底层通用机制**：`@helmx/protocol`、`@helmx/envfabric`、`@helmx/node` 补齐 `openPipeProcess`（含 `detachable` 与隧道帧复用）；`@helmx/kernel` + `@helmx/hub-http` 补齐 `ctx.channel` 与首帧 Ticket WS 升级。
2. **M2 — `builtin:terminal` 后端引擎与动作**：`tmux -C` 单例 Actor、原子水合、Preset 与节点探针、三层状态感知机、13 个 `ctx.action`、受管技能 `terminal`、安全守卫与两段式停用。
3. **M3 — Web 桌面端与 Helmx 生态融合**：`xterm.js` 预编译与主题融合、`<Screen>` + `workspaceTabs` + 分屏、对话伴随 `workbenchPanel`、节点详情插槽、`@` 上下文引用与 `Mod+K` 检索。
4. **M4 — 移动端交互工程与全量验收**：快捷按键条、`visualViewport` 与触控滚屏、自绘软键盘、纯文本自由选区层 + 「问 Helmx」闭环、`pnpm verify` 与制品契约验收。
