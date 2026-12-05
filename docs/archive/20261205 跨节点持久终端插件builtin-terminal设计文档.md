## 背景

### 现状与问题

`helmx` 已具备微内核持久会话引擎（`Pi Durable`）、跨节点执行环境（`@helmx/envfabric` + `@helmx/node` 反向 WS 隧道）、20 个可独立停用的内置插件（含 `workflow` / `swarm` / `worktree` / `changes` / `notes` / `port-forward`）以及统一 Quiet Surface Web 控制台。但在实际日常工程与多 Agent 协作中，仍缺少**长在计算节点上的交互式持久化 Web 终端**能力：

- **外部 CLI Agent 缺少节点原生入口**：开发者在本地及远端开发机/GPU 节点上高频运行 `agy`、`claude`（Claude Code）、`codex` 等原生 TUI CLI Agent。现有 `bash` 工具是一次性非交互命令，无法承接交互式 TUI、实时审批确认、斜杠命令与随时人工接管；独立网页终端（如借鉴对象 `tern`）强依赖 SSH 主机与凭证管理，无法复用 `helmx` 已打通的反向隧道节点。
- **多 CLI Agent 并行时缺乏状态可见性**：普通网页终端每个标签页都是黑盒，同时在多个节点运行 3~5 个 CLI Agent 时，用户无法第一时间分辨哪些进程仍在运行、哪些可能卡在等待人工确认、哪些有未读进展。
- **终端与 Helmx 生态割裂**：无法将运行中的终端与 `builtin:changes`（实时彩色 Git Diff）或 Helmx 对话原生左右分屏，也无法通过 `@` 引用终端近期输出，更无法让 Helmx 的主力助理或 `builtin:workflow` 以标准化动作拉起、等待并在需要时交接给人类接管 TUI。
- **底层机制与发版契约约束**：
  1. `@helmx/node` 发布制品在 CI 中存在精确依赖硬门禁（外部依赖必须且只能是精确版本的 `birpc` 与 `ws`，见 [releasing.md](../releasing.md)），**严禁引入 `node-pty` 等需要 C++ 编译或分平台原生二进制的依赖**；
  2. 现有 `ExecutionEnv.exec` 为单向一次性命令（无流式 `stdin`），而现有 `/ws/node-tunnel` 与 `TunnelTable` 是面向 TCP 套接字透传的专用通道（见 [env-rpc-tunnel.ts](../../packages/node/src/daemon/env-rpc-tunnel.ts) 与 [tunnel-table.ts](../../packages/envfabric/src/tunnel-table.ts)），不适合承载子进程多通道 stdio 与退出生命周期；
  3. 现有 `describeNodeBusy`（[runtime.ts](../../packages/kernel/src/runtime/runtime.ts#L705-L724)）把所有活跃隧道视为节点忙碌，Node 侧 `applyDraining`（[connection.ts](../../packages/node/src/daemon/connection.ts#L511-L520)）仅拒新不关旧，直接挂常驻通道会卡死节点自动升级；
  4. 浏览器原生 `WebSocket` 无法携带 `Authorization: Bearer` 请求头，而 `helmx` 全站坚持 **Bearer Token 绝不进入 URL Query** 的安全红线（见 [plugin-client.ts](../../packages/web/src/lib/plugin-client.ts) 与 [use-sse-events.ts](../../packages/web/src/lib/use-sse-events.ts)），且 `@helmx/kernel` 保持传输中立（不出现 HTTP/WS 对象）。

### 目标与边界

本次设计以**极简微内核机制 + 单一内置插件 `builtin:terminal`** 的方式，吸收 `tern` 的永生会话与桌面/移动端渲染工程精华，结合 `herdr` 的 Agent 状态心智模型，打造与 `helmx` 深度融合的跨节点持久终端：

1. **零原生依赖的跨节点持久终端**：在底层补齐两条零业务语义的通用机制（EnvFabric 专用子进程管道通道 `openPipeProcess` / `/ws/node-pipe` 与传输中立插件通道 `ctx.channel`），在 Linux / macOS / WSL2 节点上以按 Hub 实例隔离的 `tmux -L helmx-<ownerId> -C`（Control Mode）承载真实内核 PTY 与进程保活——关浏览器、手机断网、Hub 重启乃至 `@helmx/node` 重启升级，**节点上的 `tmux` pane 进程与 PTY 持续运行**（浏览器连接在节点重启窗口内短暂断流并自动重连补画面）。
2. **单插件 + 声明式 Preset（零代码扩展任意 CLI Agent）**：不为每个 CLI 拆独立插件，内置 `shell` / `agy` / `claude` / `codex` 开箱预设并支持节点能力与 `PATH` 自动探测，同时允许用户零代码自定义任意 CLI 预设。
3. **三轴正交状态模型**：将客观进程生命周期（`processState`）、带来源与置信度的观测信号（`agentSignal`）与用户关注/未读态（`unreadAttention`）彻底拆分，以极轻量的全局 `summary` 文档驱动 `SidebarItemBadge` 全局角标，绝不因用户点开页面而篡改底层 Agent 状态。
4. **复用 Helmx 既有编排与界面生态**：通过五端平权 `ctx.action` 让终端成为 `helmx` 主力助理与 `builtin:workflow` 的原子执行积木；前端接入顶层 `workspaceTabs`（与对话、`builtin:changes` 原生左右分屏）、对话伴随 `workbenchPanel`、节点详情插槽、`@` 上下文引用与 `Mod+K` 检索，并提供桌面/移动端完整体验。

**非目标与明确排除的设计**：

- **首期不支持在原生 Win32 节点上启动终端**：仅支持装有可用 `tmux` 的 Linux / macOS / WSL2 节点（原生 Win32 节点显式返回 `400 terminal_platform_unsupported`；Windows 桌面浏览器或 Windows Hub 连接 POSIX 远端节点 100% 正常可用，Windows CI 全绿）。
- **不引入 `node-pty`、SSH 连接池或外部 Rust `herdr` 守护进程**：不破坏 `@helmx/node` 的双纯 JS 依赖自升级契约，也不预留脱离现实的抽象后端接口（YAGNI）。
- **不在终端插件内重复建设多 Agent 编排器、网格监控大屏（Fleet Grid）或内置 Git Worktree 创建流**：编排继续归属 `builtin:workflow` / `builtin:swarm`，工作树隔离归属 `builtin:worktree`，多终端切换与并排复用宿主 `WorkspaceTabBar` 与原生分屏。
- **不对每个 CLI Agent 单独建插件**：所有常规 CLI 均以 `builtin:terminal` 内的声明式 Preset 承载。

建议分支：`feat/terminal-plugin`（建议名称，当前尚未创建）。

---

## 整体设计

包依赖严格保持既有 DAG 方向（`@helmx/hub` -> `@helmx/hub-http` / `@helmx/kernel` / `@helmx/plugins` -> `@helmx/envfabric` -> `@helmx/env-io` / `@helmx/protocol`；前端 `@helmx/plugins` 客户端经 `@helmx/plugin-build` 预编译为 `dist-client/`，浏览器专属依赖 `@xterm/*` 严格留在 `devDependencies`，绝不渗入服务端 `@helmx/hub` 制品）。

```mermaid
flowchart LR
  Web["Web Browser (xterm.js + 移动端工具条/选区层)"]
  HubHttp["@helmx/hub-http (/ws/plugins + Origin校验 + 资源绑定Ticket)"]
  Kernel["@helmx/kernel (PluginHost ctx.channel + Ticket 校验)"]
  Plugin["builtin:terminal (单例 TerminalActor + Presets + 三轴状态)"]
  EnvFabric["@helmx/envfabric (PipeTable + /ws/node-pipe + openPipeProcess)"]
  Node["@helmx/node (PipeHandler + spawn stdio pipe, 仅 birpc + ws)"]
  Tmux["Node tmux Server (-L helmx-&lt;ownerId&gt; -f /dev/null)"]

  Web -->|"1. Bearer POST 换资源绑定 10s 单次 Ticket"| HubHttp
  Web <-->|"2. WS (Origin校验) + 首帧 auth(ticket) + 二进制/控制帧"| HubHttp
  HubHttp <-->|"PluginChannelConnection (传输中立)"| Kernel
  Kernel <--> Plugin
  Plugin <-->|"每活跃终端唯一 1 条 tmux -C 控制管道"| EnvFabric
  EnvFabric <-->|"local 直连 / remote /ws/node-pipe 独立网关"| Node
  Node <-->|"5B 帧协议 + 背压流控 (detachable)"| Tmux
```

核心架构决策：

1. **独立 `/ws/node-pipe` 网关 + `tmux -C` Control Mode**：保留 `/ws/node-tunnel` 专供 TCP 透传，在 `@helmx/envfabric` 与 `@helmx/node` 旁增设结构同构的 `PipeTable` / `/ws/node-pipe` / `PipeHandler` 承担跨节点子进程双向 stdio 流（零新 npm 依赖，仍锁死 `birpc` + `ws`）。节点侧通过普通 `child_process.spawn` 驱动 `tmux -L helmx-<ownerId> -f /dev/null -C`，由 `tmux` 在内核侧托管子进程真实 PTY。
2. **明确分离“进程保活”与“浏览器连续输出”的升级语义**：节点重启升级保活的是独立于 `@helmx/node` 进程组的 `tmux` pane 进程；同步改造 `describeNodeBusy` 与 Node 侧 `applyDraining`，使 `detachable: true` 管道在升级排空时可被主动优雅断开，前端展示“节点重启/升级中（任务保持运行）”并暂锁输入，节点重连或排空取消后自动重附并补画面。
3. **持久化 `hubInstanceId` 隔离 Socket + 如实声明 OS 同用户边界**：通过插件持久化生成的 `ownerId` 隔离 `-L helmx-<ownerId>` 并在会话选项中打标 `@helmx_owner=<ownerId>`，杜绝多 Hub 或切换 `<dataDir>` 导致的跨实例会话串接；同时如实声明同一 OS 用户的本机进程均可操作该 socket，因此本机 Hook 与 OSC/BEL 仅是无网络依赖的协作信号（untrusted hint），绝非安全隔离边界。
4. **Hub 单例 `TerminalActor` + 诚实的“尽力恢复可见画面”水合协议**：每活跃终端在 Hub 维持唯一 1 条 `tmux -C` 控制管道（0 浏览器时仍保持后台观测与 `wait` 可用），在 Hub 内存按订阅者独立扇出与背压隔离。解析器直接在原始字节上按 `\n` 切行并解开 `%output` 八进制转义；水合明确收窄为“尽力恢复可见画面（重置 + 快照 + 有界水合缓冲 + 序号失步自愈 + 手动重绘入口）”，不虚称能完整克隆应用私有 TUI 状态机。
5. **Ticket 资源绑定 + WS `Origin` 校验 + 严格输入/命令边界**：Ticket 在 Bearer 鉴权签发时即通过插件 `authorizeTicket` 锁定目标 `terminalId` 与权限，首帧不得篡改授权对象；WS `upgrade` 强制校验 `Origin`；终端输入区分 literal 分片编码与白名单具名按键；自定义命令严格 argv 传参、禁覆写敏感环境变量并完整落实 `Profile.restrictToCwd` 守卫。
6. **三轴状态正交 + 轻量全局 `summary` 文档 + `wait` 可取消与 `inUse()` 停用治理**：全局 public doc 只承载角标聚合与离散状态变化，高频遥测走单终端专属 WS 控制帧；`read` 在线直读 `tmux` 权威历史、离线标注 `cached_tail`；`create` / `send` / `restart` 支持 `requestId` 与 `generation` CAS；浏览器 WS 归入 `inUse()`（可 `--force`），`wait` 短周期且响应中止信号，彻底杜绝停用死锁。

---

## 详细设计

### 1. 底层通用机制一：跨节点双向管道进程（`openPipeProcess` 与 `/ws/node-pipe`）

零业务语义（不感知 `tmux` 或终端），分布于 `@helmx/protocol`、`@helmx/envfabric`、`@helmx/node` 与 `@helmx/kernel` 的 `ExecutionTargetPort` / `HelmxHostEnvApi`。保留既有 `/ws/node-tunnel` 专职 TCP 透传，新增结构同构的 **`PipeTable` + `/ws/node-pipe` 网关**（经 [ws-upgrade-route.ts](../../packages/envfabric/src/ws-upgrade-route.ts) 共享同一 `http.Server` 的 `upgrade` 事件，零新 npm 依赖）。

#### 1.1 能力握手与端口契约

- `@helmx/protocol`：`NodeCapabilities` 新增可选字段 `pipeProcess?: boolean`；未声明该能力的旧版远端节点调用 `openPipeProcess` 时显式返回 `501 node_capability_unsupported`。
- `OpenPipeProcessInput` 与 `PipeProcessHandle`：
  ```ts
  export interface OpenPipeProcessInput {
    command: string
    args?: readonly string[]
    cwd: string
    env?: Record<string, string>
    /** true 时脱离守护进程组启动（防止节点重启波及后台 daemon）。 */
    detached?: boolean
    /**
     * true 表示该管道仅承载可重连观测/控制会话：
     * - 不计入 EnvFabric 默认阻塞型管道计数（由上层按需参与 describeNodeBusy）；
     * - Node 进入 draining 排空时主动向该管道直接子进程发 SIGTERM 并关闭流以放行升级。
     */
    detachable?: boolean
    /** 建连握手超时（毫秒，默认 15_000）。 */
    timeoutMs?: number
  }

  export interface PipeProcessHandle {
    readonly pipeId: string
    readonly stdin: Writable
    readonly stdout: Readable
    readonly stderr: Readable
    /** 正常/信号退出时 resolve；传输异常断链时 reject `HelmxError('node_pipe_closed')`。 */
    readonly exited: Promise<{ exitCode: number | null; signal: string | null }>
    kill(signal?: NodeJS.Signals): void
    /** 主动断开管道（detachable 管道发 SIGTERM 终止直接子进程并销毁流）。 */
    close(): void
  }
  ```

#### 1.2 远端建连握手、代次校验与帧协议

1. **登记与代次锁定（Hub `PipeTable.pending`）**：Hub 先做 `0ms` 在线与 `pipeProcess` 能力检查，捕获当前节点连接的 `epoch`（代次），生成唯一 `pipeId`，在 `PipeTable.pending` 登记 `{ pipeId, nodeId, epoch, detachable, timer, grant, reject }`。
2. **控制面发起（`/ws/node` birpc）**：Hub 调用 `nodePipeOpen({ pipeId, command, args, cwd, env?, detached?, detachable?, timeoutMs? })`；Node 侧校验入参（非法报 `invalid`），处于 `draining` 态直接拒 `503 node_draining`。
3. **数据面回连与原子鉴权（`/ws/node-pipe`）**：
   - Node 先拨号回连 Hub `/ws/node-pipe` 并发送首帧 JSON `NodePipeHello`（`<= 4096` 字节：`{ pipeId, nodeId, token }`，Hub 设 `10s` 首帧超时）；
   - Hub 网关执行原子校验 `acceptPipe(pipeId, nodeId, token)`：同时验证节点认证令牌、`pending` 存在且未结算、当前节点连接 `epoch` 与登记时一致且连接仍健康；全部通过且 socket 未在鉴权期间关闭，才回复 `{ type: 'ok' }` 并将流转入 `PipeTable.active`；任一失败发送 `{ type: 'error', code, message }` 后以 `4004` 关闭并清理 `pending`（绝不泄漏）。
4. **确认后再 Spawn（防孤儿进程）**：Node 收到 `{ type: 'ok' }` 后才执行 `child_process.spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached })`；若 `spawn` 失败，Node 发送 `0x06 exit`（携带 `spawnError`）并关闭流，同时 RPC 返回明确失败。
5. **二进制帧协议与背压流控**：
   - 握手完成后停用 JSON 首帧解析，双向字节流统一采用 5 字节包头：`[1-byte type][4-byte uint32BE length][payload]`；单帧负载硬上限 **`256 KiB`**（WS `maxPayload: 1 MiB`）；
   - 帧解码器按状态机缓冲支持任意拆包/粘包拼接；遇到未知 `type` 或 `length > 256 KiB` 立即以 `node_pipe_protocol_error` 销毁流；
   - 帧类型定义：
     - `0x01 stdin`（Hub → Node）：写入 `child.stdin`；
     - `0x02 stdin_eof`（Hub → Node，length = 0）：调用 `child.stdin.end()`；
     - `0x03 stdout`（Node → Hub）：来自 `child.stdout` 的原始字节块；
     - `0x04 stderr`（Node → Hub）：来自 `child.stderr` 的原始字节块；
     - `0x05 kill`（Hub → Node）：UTF-8 JSON `{ signal }`，转发给 `child.kill(signal)`；
     - `0x06 exit`（Node → Hub）：UTF-8 JSON `{ exitCode, signal, spawnError? }`，在子进程退出且 `stdout`/`stderr` 均 `end` 后发送。
   - **双向背压**：`createWebSocketStream`（`highWaterMark: 256 KiB`）两端严格尊重 `writable.write() === false`——Node 写满时暂停 `child.stdout` / `child.stderr`，待 `'drain'` 后恢复；Hub 写满时 `handle.stdin.write()` 返回 `false` 向上游传导背压。
6. **五种终止语义严格分离**：
   - **`stdin` EOF**：Hub 调 `stdin.end()` 仅发 `0x02 stdin_eof`，子进程继续执行直到自身退出；
   - **正常/信号 `exit`**：Node 排空 `stdout`/`stderr` 后发 `0x06 exit` 再正常关闭 WS，Hub 触发 `stdout`/`stderr` `'end'` 并 resolve `exited`；
   - **建连阶段 `abort` / 超时**：Hub 移除 `pending`、reject 调用方并异步发 `nodePipeAbort(pipeId)`，Node 中止回连或终止已起子进程；
   - **主动 `close()`**：Hub 发 `0x05 kill({ signal: 'SIGTERM' })` 后优雅关闭流（对 `tmux -C` 仅终结控制客户端，不触碰 `detached` 的 `tmux` Server）；
   - **传输异常断链（节点掉线/换代/重启）**：`PipeTable.finalize` 对匹配 `active` 调用 `duplex.destroy(HelmxError('node_pipe_closed'))`——绝不伪装成干净 EOF，`exited` 明确 reject `node_pipe_closed`。

#### 1.3 节点升级 busy / drain 协同改造（诚实保活边界）

- **明确边界**：节点自升级或重启时，**保活的是节点上脱离 `@helmx/node` 进程组的 `tmux` pane 业务进程（Claude Code / Agy / Shell）及其 PTY 状态，绝不承诺重启数秒内浏览器到 pane 的连续不断流**。
- **同步改造现有两处代码路径**：
  1. **Hub `describeNodeBusy`（[runtime.ts](../../packages/kernel/src/runtime/runtime.ts#L705-L724)）**：
     - `NodeControlPort` 暴露 `hasBlockingPipes(nodeId)`（仅统计 `detachable !== true` 的常规管道），与 `hasActiveTunnels(nodeId)` 一同阻断自动升级；
     - 为内核增加通用窄扩展点（如 `PluginHost.describeNodeBusy(nodeId)` 汇总插件服务可选 `nodeBusyReason?(nodeId)` 回调，零插件 ID 硬编码）：`builtin:terminal` 仅在该节点存在**近期有真实人类交互（如最近 30s 内有前端敲键）的活跃查看终端**或**未结单 `wait` 动作**时返回忙碌原因推迟自动升级；后台静默运行的终端（即便 Agent 正在工作）不阻断节点升级。
  2. **Node `applyDraining` 与 `getActiveWorkloadCount`（[connection.ts](../../packages/node/src/daemon/connection.ts#L511-L520)）**：
     - `PipeHandler` 区分 `blockingPipes` 与 `detachablePipes`；
     - `setDraining(true)` 在拒收一切新任务的同时，立即调用 `teardownDetachablePipes()`（向所有 `detachable` 子进程发 `SIGTERM` 并在 2s 宽限后销毁对应 `/ws/node-pipe` 流），且 `getActiveWorkloadCount()` 仅计入 `activeExec + activeTunnels + activeBlockingPipes`，确保排空迅速收敛而不被常驻终端观测管卡死；常规 TCP 隧道与非 `detachable` 管道保持“拒新保旧”不变。
- **断流提示、重连补画面与升级失败恢复**：
  - 管道因 `node_pipe_closed` 或节点排空断开时，Hub 保持浏览器 WS 存活，向前端推送控制帧 `{ type: 'status', phase: 'reconnecting', reason: 'node_restarting' }`，前端展示横幅“节点正在重启/升级，任务进程保持运行中…”并暂锁键盘防盲打；
  - **升级成功**：新节点上线触发 `node.changed (online)`，Actor 自动重跑 `reconcile` 重连 `tmux -C`，对所有在线浏览器执行重水合（重置 + 补发当前可见画面）并发送 `{ type: 'status', phase: 'ready' }` 恢复输入；
  - **升级失败/排空取消**：Node 恢复 `applyDraining(false)` 并立即发送心跳（同步通知 Hub 排空解除），同时 Hub 侧 `TerminalActor` 在节点在线且非排空时以指数退避（`1s -> 2s -> 5s -> 15s`）自动重附并补画面，前端亦提供「立即重连」按钮。

---

### 2. 底层通用机制二：传输中立的插件双向通道（`ctx.channel`）

严格遵循 `@helmx/kernel` 传输中立与 `@helmx/hub-http` 独占传输编码的架构边界（与 `EventStreamSink` / `sse.ts` 同构）：

- **内核层（`@helmx/protocol` + `@helmx/kernel`）**：
  - 插件经 `ctx.channel({ id, maxPayloadBytes?, authorizeTicket, onConnect })` 注册命名双向通道；
  - 内核仅暴露抽象 `PluginChannelConnection`（`send(data: string | Uint8Array)`、`onMessage(fn)`、`onClose(fn)`、`close(code?, reason?)`、`bufferedAmount()`），不出现任何 `ws` / HTTP 对象；
  - **资源绑定 Ticket（防首帧篡改授权对象）**：
    - `POST /api/plugins/:pluginId/channels/:channelId/ticket` 经标准 Bearer 鉴权门禁（仅放行 `authKind === 'user'`；插件停用报 `409 plugin_disabled`）接收 JSON body `scope`；
    - 宿主先调用插件注册的 `authorizeTicket(scope, authCtx)` 校验目标资源存在性与访问权限，返回不可篡改的规范化 `grantedScope`（对 `builtin:terminal` 即 `{ terminalId }`，越权或不存在直接返回 `403`/`404`）；
    - 内核 `ChannelRegistry` 签发随机 256-bit 一次性内存 Ticket，强绑定 **`(pluginId, channelId, epoch, authKind, grantedScope)`**，TTL `10s`，单次原子消费即销毁；插件停用/重载递增 `epoch` 时，未消费 Ticket 立即失效，活跃连接统一以 `4009 plugin_stopped` 关闭。
- **HTTP/WS 传输层（`@helmx/hub-http`）**：
  - 在 `startHub` 的 `http.Server` 上复用 [ws-upgrade-route.ts](../../packages/envfabric/src/ws-upgrade-route.ts) 模式挂载 `/ws/plugins/:pluginId/:channelId`（天然兼容 Vite 开发服务器既有 `/ws` 代理）；
  - **WS `Origin` 强校验（`upgrade` 阶段执行）**：对齐 [http-utils.ts](../../packages/hub-http/src/http-utils.ts#L112) 的同主机/回环判定语义：
    - 存在 `Origin` 时必须为合法 `http:` / `https:` URL，且满足以下之一：① `Origin` 主机名与请求 `Host` 主机名一致（涵盖同域及 Vite `3201 -> 3202`）；② 位于回环地址集合（`localhost` / `127.0.0.1` / `::1`）；③ 命中 Hub 显式配置的 `allowedWsOrigins` 白名单；
    - 严格拒绝 `Origin: null` 与任意第三方跨站域名，在 `upgrade` 阶段直接回写 `HTTP/1.1 403 Forbidden` 并销毁底层 socket，绝不进入 WS 握手；
  - **首帧纯 Ticket 握手**：建连后启动 `10s` 首帧超时，首帧必须为 `<= 4096` 字节的 JSON `{ type: 'auth', ticket }`（**严禁在首帧或 URL Query 中传入或覆写 `terminalId` 等授权目标**）；原子消费校验通过后回复 `{ type: 'ok' }` 并将签发期锁定的 `grantedScope` 原样传入插件 `onConnect(conn, grantedScope)`，后续再由插件在 `onConnect` 内二次复核终端仍处于打开态。

---

### 3. `builtin:terminal` 存储模型、`tmux -C` 会话隔离与水合协议

#### 3.1 分层存储与全局广播隔离

| 存储载体 | 作用域与持久化 | 字段、更新频率与容量边界 |
| :--- | :--- | :--- |
| `ctx.doc('identity', ..., { public: false, durable: true })` | 插件私有 Hub 实例标识 | 首次启用生成并持久化只读 `ownerId`（12 位随机 hex，与 `<dataDir>` 强绑定） |
| `ctx.doc('sessions', { items: [] }, { public: true, durable: true })` | 全局期望状态终端目录 | `id`, `nodeId`, `cwd`, `title`, `presetId`, `tmuxSessionName`, `ownerId`, `generation`, `requestId?`, `conversationId?`, `createdAt`, `desiredState: 'open' \| 'closing'`；硬上限 `MAX_TERMINALS = 100` |
| `ctx.doc('presets', { items: [] }, { public: true, durable: true })` | 自定义预设与覆写 | 自定义/覆写 `TerminalPreset` 列表及隐藏内置 ID；上限 `50` 条 |
| `ctx.doc('summary', ..., { public: true, durable: false })` | **极轻量全局低频聚合文档** | 仅含角标 3 标量（`attentionCount`, `attentionTone`, `hasWorking`）与每终端的 5 项离散状态（`id`, `processState`, `signalKind`, `unreadAttention`, `attachedClients`）；**严禁写入毫秒时间戳、输出速率或高频字节数**，仅离散状态真实跳变时推送，避免全局 SSE 风暴 |
| 单终端详细运行态 | 非全局文档（按需 + 单终端 WS） | `foregroundCommand`, `paneTitle`, `agentSignal` 完整对象（含 `source`/`confidence`/`summary`/`updatedAt`）、`cols`/`rows`、`exitCode`、`lastActivityAt`——仅通过该终端专属 WS 控制帧增量下发或 `terminal.list` 按需拉取 |
| Actor 内存尾窗缓冲 | 非持久化内存 | 单终端最近 `200` 行 / `128 KiB` 去 ANSI 文本，仅服务启发式观测与**节点离线后的降级只读快照（标注 `source: 'cached_tail'`）** |

#### 3.2 按 Hub 实例隔离的 `tmux` Server 与能力探针

- **跨 Hub / 多 `<dataDir>` 彻底隔离**：
  - 所有 `tmux` 命令统一使用 **`-L helmx-<ownerId> -f /dev/null`**；
  - 新建会话立即打标 `@helmx_owner=<ownerId>`、`@helmx_term_id=<termId>` 与 `remain-on-exit on`（自然退出保留画面标 `exited`，绝不静默重跑有副作用的 CLI Agent 命令）；
  - `reconcile()` 扫描 `-L helmx-<ownerId>` 会话时**强制校验 `@helmx_owner === ownerId` 且 `@helmx_term_id` 存在于本 Hub `sessions` 目录中**，任何异主或未知会话原样忽略，绝不误接管或误杀。
- **按特性探测而非单凭版本号**：
  - 目标节点 `platform === 'win32'` 直接 `0ms` 返回 `400 terminal_platform_unsupported`；
  - POSIX 节点按节点缓存探针结果 `NodeTmuxCapabilities`（节点重连或手动触发刷新）：
    1. 校验 `tmux` 存在且版本 `>= 3.0`、支持 `-C` 控制模式（缺失则显式报 `409 terminal_tmux_unavailable` 附安装指引）；
    2. 实测/探测可选特性并分别记录：`supportsExtendedKeys`、`supportsAllowPassthrough`、`supportsSubscription`（`refresh-client -B`）、`supportsPauseAfter`（`refresh-client -A`）、`supportsSendKeysHexUtf8`；
    3. 批量 `command -v` 探测所有 Preset 的 `probeBinary`。
  - 非必需增强选项按探针结果容错下发（如 `supportsPauseAfter === false` 时平滑交由 Hub 侧 WS 高水位背压兜底），绝不因某小版本不支持某个可选 option 而导致整个会话创建失败。

#### 3.3 `tmux -C` 行协议解析与诚实水合协议

- **字节安全行协议解析**：
  - `tmux -C` stdout 是 `\n` 分隔的文本控制流（关键字为 ASCII，`%output` 负载可能含原始 UTF-8 高字节）。解析器直接在原始 `Buffer`/`Uint8Array` 上按 `0x0A` 切行，**绝不先对整块 stdout 做 UTF-8 解码**；
  - 命中 `%output %<paneId> <payload>` 行时，仅将 ASCII `\ooo`（三位八进制 `0-7`）还原为单字节，其余字节原样保留产出 `Uint8Array`，直接作为 WS 二进制帧交给前端 `xterm.write(Uint8Array)`；
  - 非 `%output` 控制行（`%begin` / `%end` / `%error` / `%subscription-changed` / `%exit` 等）按 UTF-8 解析文本。
- **诚实水合保证（尽力恢复可见画面，而非完整终端状态机镜像）**：
  - 明确边界：`capture-pane -e -p` 仅能恢复文本内容、SGR 颜色与基本光标位置，**无法保证完整还原应用私有 DEC/TUI 模式**（如鼠标上报模式、bracketed paste 开关、Kitty 键盘栈等）。
  - 同步与失步自愈协议：
    1. 每个 `TerminalActor` 为每条有效 `%output` 分配单调递增序号 `seq`；
    2. 浏览器连入或重连后进入 `hydrating` 态：Actor 先开始在内存为该订阅者暂存增量 `%output`（有界队列上限 `256 KiB`），并往控制流发送快照查询序列（读 `#{alternate_on}`、`#{cursor_x}`、`#{cursor_y}`、`#{cursor_flag}`、`#{pane_width}`、`#{pane_height}` + `capture-pane -e -p`；主屏附 `-S -2000`，alt-screen 仅抓当前可见屏）；
    3. 收到响应后，Hub 先下发 `{ type: 'reset', seq, cols, rows, alternateOn, cursorX, cursorY, cursorVisible }`（前端调用 `xterm.reset()`、按 `alternateOn` 切屏并归位光标），再下发 `snapshot` 字节，最后按 `seq` 回放有界暂存队列并切入实时流；
    4. 若暂存队列溢出、前端检测到 `seq` 跳号、或慢客户端 WS `bufferedAmount() > 512 KiB` 被标为 `desynced`，该客户端自动防抖触发一次重新水合（不影响其他端）；
    5. 前端顶栏提供「刷新画面」按钮（触发一次无损尺寸重同步 / 重绘），全屏 TUI（Claude Code / Agy / vim）在收到 `SIGWINCH` 后会自行重画完整私有模式与界面。
- **输入编码分离（Literal 分片 + 白名单具名按键）**：
  - **交互式浏览器 `data` 帧**：转为 UTF-8 字节后按单块 `<= 256` 字节分片（避开 `tmux` 单行命令长度上限）；若节点探针确认 `supportsSendKeysHexUtf8 === true` 则使用 `send-keys -t <pane> -H <hex...>`，否则回退为严格转义的 `send-keys -t <pane> -l -- <chunk>`（多字节长粘贴 `> 1 KiB` 分片限速写入并保留 bracketed paste 边界）；
  - **`terminal.send` 动作**：严格区分 `text`（literal 分片路径，单次硬上限 `64 KiB`）与 `keys`（仅允许白名单具名按键：`Enter`、`Escape`、`Tab`、`BTab`、`BSpace`、`Up/Down/Left/Right`、`Home/End/PageUp/PageDown`、`C-a`..`C-z`、`M-a`..`M-z`、`F1`..`F12`），绝不把任意未校验字符串拼进 `tmux` 命令。
- **尺寸协同与离线墓碑**：
  - 尺寸变更经 `80ms` 防抖合并为 `refresh-client -C <cols>x<rows>`，由最后聚焦/输入的活跃端主导（`window-size latest`）；
  - 节点离线时执行 `close` 会将终端标记为 `desiredState: 'closing'` 写入墓碑，节点重连上线后由 `reconcile()` 校验 `@helmx_owner` 并补杀 `kill-session` 后清理记录。

### 4. 声明式 Preset 与三轴正交状态模型

#### 4.1 声明式 `TerminalPreset` 与命令安全

```ts
export interface TerminalPreset {
  id: string                  // 'shell' | 'agy' | 'claude' | 'codex' | 用户自定义
  name: string
  icon?: string               // HelmxIcon 名称（禁 Emoji）
  command?: string            // 缺省启动节点默认登录 shell
  args?: string[]             // 严格 argv 数组，绝不经 sh -c 拼接
  env?: Record<string, string>
  probeBinary?: string        // 节点 PATH 探测目标名
  statusStrategy?: 'shell' | 'agent-hook' | 'agent-heuristic'
  blockedPatterns?: string[]  // 仅启发式兜底用的高置信提示词
  builtin?: boolean
}
```

- 内置 4 个开箱预设：`shell`、`agy`、`claude`、`codex`；用户零代码可新增/覆写/删除自定义预设。
- **命令与环境变量硬校验**：
  - 严格采用 `tmux new-session -d -s <name> -c <cwd> -- <command> <args...>` argv 数组传参，绝不拼 shell 命令字符串；校验 `command` / `args` 非空、无 NUL 字节且长度受限；
  - `env` 键名必须匹配 `^[A-Za-z_][A-Za-z0-9_]{0,127}$`、值不含 NUL 字节，**禁止覆写保留键**（`HELMX_TOKEN`、`HELMX_EXECUTION_SCOPE`、`HELMX_TERMINAL_ID`、`HELMX_TMUX_SOCKET`、`LD_PRELOAD`、`LD_LIBRARY_PATH`、`DYLD_INSERT_LIBRARIES`）；
  - 创建终端时仅注入 `HELMX_TERMINAL_ID=<id>` 与 `HELMX_TMUX_SOCKET=helmx-<ownerId>`（绝不注入用户账户明文主 Token）。

#### 4.2 三轴正交状态模型（来源诚实、聚焦不篡改 Agent 态）

彻底拆分三个正交维度，杜绝“点开看一眼就把卡住的审批变成 `idle`”和“把不可信信号吹成零误报”：

1. **轴一：`processState`（客观物理事实）**：`'starting' | 'running' | 'exited' | 'offline' | 'error'`（含 `foregroundCommand`、`exitCode?`）。
2. **轴二：`agentSignal`（带来源与置信度的观测信号）**：
   ```ts
   export interface TerminalAgentSignal {
     kind: 'unknown' | 'working' | 'needs_attention' | 'idle_hint'
     source: 'none' | 'hook' | 'osc_bell' | 'tmux_meta' | 'output_heuristic'
     confidence: 'high' | 'medium' | 'low'
     summary?: string        // 清洗控制字符/ANSI 后截断 <= 160 字符
     updatedAt: number
   }
   ```
   - 信号优先级（状态跳变 `400ms` 防抖）：
     - **Hook 信号（`source: 'hook'`, `confidence: 'high'`）**：可选开启的官方 CLI Hook 在本机通过 argv 数组执行 `tmux -L "$HELMX_TMUX_SOCKET" set-option -p @helmx_state "$payload"`（绝不做 shell 字符串拼接），Hub 解析 `<kind>[:<summary>]` 仅放行白名单 `kind`（`working | needs_attention | idle_hint`）并清洗截断 `summary`（拒控制字符/ANSI、`<= 160` 字符）。**诚实声明**：同一 OS 用户的任意本地进程均可操作该 socket，因此 Hook 信号是高置信协作提示（untrusted hint），绝不触发任何自动特权动作；
     - **协议通知（`source: 'osc_bell'`, `confidence: 'medium'`）**：解析流内 OSC 9 / OSC 777 / OSC 99 与 BEL（`\a`），标为 `needs_attention` 并提取清洗后的通知摘要；
     - **`tmux` 元数据（`source: 'tmux_meta'`, `confidence: 'medium'`）**：通过 `refresh-client -B`（若探针不支持或需绕过 tmux 内部 ~1Hz 节流，则在输出静默/显式 `wait` 探测点补一次按需 `display-message -p`）读取 `#{pane_current_command}`、`#{pane_title}`、`#{pane_dead}` 与 `#{@helmx_state}`；
     - **输出静默启发式（`source: 'output_heuristic'`, `confidence: 'low' | 'medium'`）**：持续有输出 → `working`；静默超 `3s` 后仅扫尾窗最后 8 行去 ANSI 文本——命中高置信阻塞特征词（如 `Do you want to proceed?`、`permission`、`y/n` 或预设自定义词）→ `needs_attention`（`medium`）；否则仅产出 `idle_hint`（`low`，**绝不伪称任务已完成**）。
3. **轴三：`unreadAttention`（纯用户未读与关注态）**：
   - 当无聚焦查看者时出现新的 `needs_attention`、`exited` 或 `working -> idle_hint` 跃迁，`unreadAttention` 置 `true`；
   - **用户聚焦该终端时仅清除 `unreadAttention = false`**，绝不改写 `agentSignal.kind`（仍在等待审批的终端继续如实显示 `needs_attention`，直到用户输入或进程恢复 `working`）；
   - 全局 `summary` 文档角标规则：`attentionCount` = 全部 `agentSignal.kind === 'needs_attention'` 或 `unreadAttention === true` 的终端数；任一存在 `needs_attention` 时 `attentionTone = 'warn'`（琥珀色），仅未读完成/退出提示时 `attentionTone = 'ok'`（绿色）；无待处理但存在 `working` 时 `hasWorking = true` 展示活动圆点。

### 5. `ctx.action` 五端契约、幂等语义与生态咬合

#### 5.1 公开动作清单（13 个，`visibility: 'public'`，`exposeToPrompt: false`）

零模型直投工具税，统一经 HTTP、CLI（`helmx terminal <subcmd>`）、`run_action`、Workflow DSL 与 Web 调用：

| 动作 ID | CLI 路径 | 幂等 | 关键契约、去重与容错语义 |
| :--- | :--- | :--- | :--- |
| `list` | `helmx terminal list` | 是 | 返回全部终端期望状态、三轴详细运行态与 `nodeOnline` |
| `probe_node` | `helmx terminal probe --node-id <id>` | 是 | 返回节点平台支持、`NodeTmuxCapabilities` 与已安装 Preset 清单 |
| `create` | `helmx terminal create --node-id <id> --cwd <dir> [--preset <id>]` | 否 | 支持可选 `requestId`（持久化去重，超时重试不重复起第二个会话）；可选 `command/args/env`、`title`、`conversationId` |
| `read` | `helmx terminal read --id <id> [--lines <n>] [--ansi]` | 是 | 节点在线时**直连 Actor 调 `tmux capture-pane` 读取权威回滚**（默认 120、上限 500 行，附 `truncated` 与 `source: 'live_tmux'`）；节点离线时明确返回只读内存缓存并标注 `source: 'cached_tail'`；全量过 `SecretStash` 脱敏 |
| `send` | `helmx terminal send --id <id> [--text <str>] [--enter] [--keys <json>]` | 否 | 区分 literal `text`（<= 64 KiB）与白名单 `keys`；支持可选 `requestId`（内存 10 分钟 / 200 条 LRU 去重）与 `expectedGeneration`（CAS 冲突报 `409 terminal_generation_conflict`） |
| `wait` | `helmx terminal wait --id <id> [--targets <json>] [--timeout-ms <n>]` | 是 | 等待满足目标条件（`needs_attention` / `idle_hint` / `exited` / `offline`）；**默认超时 `60_000ms`、硬上限 `300_000ms`（5 分钟）**，强绑定请求 `AbortSignal` 与插件 `stopWindow` 中止信号（中止立即以 `{ status: 'cancelled' }` 返回，绝不卡死插件停用）；`idempotent: true` 允许 `builtin:workflow` 重启 `resume` 时安全重入 |
| `restart` | `helmx terminal restart --id <id>` | 否 | 重启已退出终端并递增 `generation`；支持可选 `expectedGeneration`（防并发双重启，报 `409 terminal_generation_conflict`） |
| `rename` | `helmx terminal rename --id <id> --title <str>` | 否 | 更新终端显示标题（`1..120` 字符，禁控制字符） |
| `close` | `helmx terminal close --id <id>` | 否 | 关闭终端并销毁远端 `tmux` 会话（节点离线则写入 `closing` 墓碑待重连清理） |
| `presets_list` | `helmx terminal presets` | 是 | 列出生效的全部内置与自定义 Preset |
| `preset_save` | `helmx terminal preset-save` | 否 | 新增或覆写自定义 CLI Preset（严格校验 argv 与保留环境变量） |
| `preset_delete` | `helmx terminal preset-delete --id <id>` | 否 | 删除自定义 Preset（或重置内置 Preset 覆写） |
| `complete_terminals` | `helmx terminal complete` | 是 | 供 `@` 补全器返回结构化 `ContextReference` 候选项 |

#### 5.2 7 处宿主与生态集成（零插件 ID 硬编码）

1. **Activity Rail 独立入口 + 注意力角标**：`ctx.ui.sidebarItem({ id: 'terminal', label: { en: 'Terminals', 'zh-CN': '终端' }, icon: 'terminal', target: 'screen:builtin:terminal/workspace', quickEntry: true, badge: { doc: 'summary', countField: 'attentionCount', toneField: 'attentionTone', dotField: 'hasWorking' } })`（有效指向注册屏幕）。
2. **全屏主视图 + 顶层标签平权**：`ctx.ui.screen({ id: 'workspace', workspaceTabs: { keyParams: ['id'], requiredKeyParams: ['id'], itemIcon: 'terminal', titleParam: 'id' }, ... })`，支持与 Helmx 对话、`builtin:changes` 原生左右分屏。
3. **对话伴随工作台面板**：`ctx.ui.workbenchPanel({ id: 'terminal', layout: 'full-bleed', preferredWidth: 'wide', ... })`，自动筛选当前对话 `(nodeId, cwd)` 关联终端或一键就地创建。
4. **节点详情抽屉扩展**：`ctx.ui.slot`（`NODE_DETAIL_SECTION_SLOT`），展示该节点 `tmux` 能力探针、活跃终端列表与「在此节点新建终端」。
5. **双向喂上下文**：`ctx.ui.composerCompleter`（`trigger: '@'`，数据源 `complete_terminals`）+ `ctx.provide(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID)`；对话输入框打 `@` 注入经 `SecretStash` 脱敏的终端近期屏显；终端自由选区层一键「问 Helmx」唤出待命页。
6. **全局秒搜与快捷指令**：提供 `helmx.search`（`meta.surfaces: ['nodes', 'conversation']`，空态置顶 `needs_attention` / `unreadAttention` 终端）与命令面板入口（「新建终端」「跳至下一个待确认终端」）。
7. **受管技能 `terminal`**：`service.start()` 自举 `managedByPlugin: 'builtin:terminal'` 技能，指导助理通过 `run_action` 编排外部 CLI Agent 并在 `needs_attention` 时交接人类，停用插件即同步下线。

### 6. 安全边界、数据面脱敏矩阵与两段式停用

#### 6.1 权限与工作区边界

- **受限角色（`Profile.restrictToCwd === true`）全链路适用范围**：
  - 对携带 `conversationId` 的会话级调用（`run_action`、Workflow 继承会话、受限会话的 `process` Token），只要其所属 Profile 显式开启 `restrictToCwd === true`：
    1. `create` 强制校验同 `nodeId` 且 `cwd` 词法与规范路径均位于 `conversation.cwd` 内（越界报 `403 path_outside_workspace`），且禁止覆写未在 Preset 白名单内的任意 `command`；
    2. `list / read / send / wait / restart / rename / close` 仅放行落在同一 `(nodeId, cwd)` 边界内的终端，操作越界终端一律报 `403 path_outside_workspace`。
  - 人类直接 HTTP / Web / CLI 与未启用 `restrictToCwd` 的普通角色保持跨节点全平权。
- **Plan Mode 只读守卫**：所有写动作声明 `idempotent: false`，处于 `builtin:plan` 只读规划态时由 `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` 自动拦截（`403 action_read_only_violation`）；`list / read / probe_node / wait` 只读放行。

#### 6.2 各数据面脱敏边界矩阵

| 数据面 | 是否经 `SecretStash` 脱敏 | 诚实说明 |
| :--- | :--- | :--- |
| `ctx.action` 出参（`read` / `wait` / `list` / `presets_list`） | **是（内核强制）** | 防止已登记凭据进入模型上下文、工作流账本或 HTTP JSON 响应 |
| `@` 终端上下文引用注入（`HELMX_CONTEXT_RESOLVER`） | **是（内核强制）** | 保证注入对话提示词的终端屏显不泄漏凭据 |
| `ctx.doc`（`sessions` / `presets` / `summary`） | **是（内核强制）** | 防止落盘与全局 SSE 广播泄漏凭据 |
| 浏览器交互 WS 二进制终端流（`/ws/plugins/builtin:terminal/attach`） | **否（原始直通）** | 面向人类终端交互，与 `AGENTS.md` §3「不对 shell 进程本身承诺零泄漏」边界一致 |
| 节点本机 `tmux -L helmx-<ownerId>` Socket 与 Hook 信号 | **OS 同用户边界** | 同 OS 用户本地进程可操作 socket，仅作低信任协作信号，不作为安全隔离墙 |

#### 6.3 两段式停用与 `stop()` 完整资源回收归属

- **`liveTasks()`（硬阻断，不可 `--force`）**：仅包含在途短周期变更新增/发键/关闭 Action（由宿主 `PluginTaskTracker` 自动计入）。`wait` 在收到停用取消信号时立即释放，不会形成 30 分钟停用死锁。
- **`inUse()`（软阻断，可 `--force`）**：存在处于 `open` 态的受管终端、活跃浏览器 WS 查看连接或进行中的 `wait` 时，返回 `409 plugin_in_use` 并逐项列出明细。
- **`stop()` 确定性清理顺序（严格不杀节点 `tmux` Server）**：
  1. 触发插件级 `AbortController` 立即中止全部进行中的 `wait` 动作（返回 `cancelled`）；
  2. 撤销全部未消费 Channel Ticket，并以 `4009 plugin_stopped` 关闭全部浏览器 WS 订阅连接；
  3. 遍历全部 `TerminalActor` 调用 `detach()`，经 `PipeProcessHandle.close()` 仅终结 `tmux -C` 客户端管道（**绝不向节点 `tmux` Server 发 `kill-session` 或 `kill-server`**）；
  4. 清理全部重连退避定时器、防抖定时器与 `node.changed` 事件订阅；
  5. `await sessionsDoc.flush()` / `await presetsDoc.flush()` 落盘最终状态后退出。重新启用插件或重启 Hub 后，`reconcile()` 自动无损接回存量 `tmux` 会话。

### 7. Web 桌面 / 移动端前端与构建隔离

- **构建与 CSS 隔离（遵守 [client-containment.ts](../../packages/plugin-build/src/client-containment.ts) 与 [plugin-css-scope.ts](../../packages/plugin-build/src/plugin-css-scope.ts)）**：
  - `@xterm/xterm` 与 `@xterm/addon-fit / search / web-links / webgl` 仅放在 `@helmx/plugins` 的 `devDependencies`（源码模式参照 [mermaid.ts](../../packages/plugins/src/mermaid.ts) 声明 `npmDependencies`），经 `@helmx/plugin-build` 预编译进 `dist-client/` 按需异步 chunk 加载，服务端 `@helmx/hub` 制品 0 字节增量；
  - `xterm.css` 内联放置于 `packages/plugins/src/terminal/client/xterm.css` 相对导入，编译期自动包进 `:where([data-plugin-id="builtin:terminal"])`。
- **Quiet Surface 交互与保活守卫**：
  - 严守 [helmx-ui HIG](../../.helmx/skills/helmx-ui/SKILL.md)：零 Emoji（全部 `<HelmxIcon>`）、`32/28/22px` 标尺、禁用原生 `<select>` 与裸 `localStorage`（字体大小、按键条配置均经 `usePersistedState` 持久化）、所有 `:hover` 置于 `@media (hover: hover)` 内；
  - 新建终端与 Preset 管理走右侧 `520~560px` `<DetailDrawer>`，目录选择直接复用 `@helmx/plugin-client` 的 `<DirectoryInput nodeId={...} />`，关闭销毁走 `<ConfirmDialog danger />`；
  - **禁止裸挂离屏 DOM 到 `document.body`**（防丢失 `data-plugin-id` 作用域与停用泄漏）：依托宿主 `ScreenWindowStage` 的 `<Activity>` 在插件根节点内保活，配合单租约 WebGL 调度（仅当前激活可见终端持有 WebGL，后台退回 DOM/Canvas）；
  - **`<Activity mode="hidden">` 防缩屏守卫**：`ResizeObserver` 回调硬性守卫 `active && width > 0 && height > 0` 后才调用 `FitAddon.fit()` 并上报 `resize`，防止切标签把远端 TUI 压碎；
  - 顶栏提供状态胶囊（区分 `processState` 与 `agentSignal` 及其来源）、「刷新画面」重绘按钮、自由选区按钮与一键右分屏打开 `builtin:changes`。
- **移动端一等公民工程（吸收 `tern` 核心能力）**：
  - 底部人体工学快捷按键条（`Esc`、`Tab`、`Ctrl`、`↑↓←→`、`Ctrl+C`、`Enter` 与自定义转义键）+ `visualViewport` 视口自适应 + 触控惯性滚屏；
  - 可选一键切换内置自绘软键盘（规避手机系统输入法自动大写、联想词截键问题）；
  - 一键呼出 **纯文本自由选区层（Text Selection Overlay）**，将当前可见屏与回滚历史映射为原生 HTML `<pre>`，支持系统手柄划选及顶置 **全选 / 复制 / 问 Helmx** 操作。

---

## 验证与测试策略

严格遵守 [AGENTS.md](../../AGENTS.md) 测试分层与 `pnpm check:hygiene` 六红线：

1. **单元测试（`test:unit`，无真实 `tmux` / 网络依赖）**：
   - `/ws/node-pipe` 5 字节帧编解码器（任意拆包/粘包、单帧 256 KiB 超限拒收、`stdin_eof` vs `exit` vs `node_pipe_closed` 分离）；
   - `tmux -C` 字节级行协议解析器（`%begin/%end/%error`、`%output` 八进制解码与跨帧多字节 UTF-8 字节保真、`%subscription-changed`）；
   - 输入编码器（`send-keys -H` / `-l` 分片、`keys` 白名单拒非法字符、Hook `summary` 控制字符清洗与 160 字截断）；
   - 三轴状态机（信号来源/置信度优先级、聚焦仅清 `unreadAttention` 不篡改 `needs_attention`、`summary` 全局文档无高频抖动）；
   - Preset 校验、保留环境变量拦截、`Profile.restrictToCwd` 全链路守卫、`ChannelRegistry` 资源绑定 Ticket 单次消费与 `epoch` 过期、WS `Origin` 校验。
2. **集成测试（`test:integration`）**：
   - EnvFabric `openPipeProcess`（`PipeTable` + `/ws/node-pipe`）本地与真实 `@helmx/node` 远端双向流、背压暂停/恢复、代次失配拒收、离线 `409` / 排空 `503` / 旧节点 `501`；
   - 节点升级与排空联动测试：`detachable: true` 在 `describeNodeBusy` 下的有交互/无交互判定、`setDraining(true)` 主动断开可摘除管道放行升级、升级成功重连补画面与升级失败 `applyDraining(false)` 恢复重附；
   - `@helmx/hub-http` `/ws/plugins` `Origin` 拦截（拒 `null` 与第三方源）、资源绑定 Ticket 校验（首帧篡改目标无效）、10s 首帧超时、停用 `inUse()` vs `liveTasks()`、`wait` 取消与 `stop()` 不杀 `tmux`；
   - POSIX 真实 `tmux -L helmx-test-<ownerId>` 端到端闭环（跨 `ownerId` 隔离防串接、创建 `requestId` 去重、水合重置/补帧/失步重水合、中文 UTF-8 literal 与具名按键输入、`read` 在线直读 `live_tmux` vs 离线 `cached_tail`、`restart` `generation` CAS、`wait` 唤醒与超时取消、Hub 重启对账与离线墓碑补杀）；Windows 平台验证诚实返回 `400 terminal_platform_unsupported`；
   - 前端 Happy-DOM 交互测试（新建抽屉、状态角标、`sidebarItem.target` 导航、`<Activity mode="hidden">` 0×0 忽略守卫、自由选区与「问 Helmx」、停用即净身）。
3. **构建与发版制品验收**：
   - `pnpm verify` 全量通过；
   - `packages/payload` 制品验收锁定 `@helmx/node` 外部依赖仍严格仅为 `birpc` + `ws` 且 `@xterm/*` 零渗入服务端 `@helmx/hub` 制品。

---

## 分阶段实施里程碑（供后续拆解执行计划）

1. **M1 — 底层通用机制**：`@helmx/protocol`、`@helmx/envfabric`、`@helmx/node` 实现 `PipeTable` + `/ws/node-pipe` + `PipeHandler`（含 5 字节帧、背压、代次校验及 `describeNodeBusy`/`applyDraining` 同步改造）；`@helmx/kernel` + `@helmx/hub-http` 实现 `ctx.channel`、资源绑定 Ticket 与 WS `Origin` 校验。
2. **M2 — `builtin:terminal` 后端引擎与动作**：`ownerId` 隔离 `tmux -C` 单例 Actor、能力探针、水合与输入编码、三轴状态模型、`summary` 轻量文档、13 个 `ctx.action`（含 `requestId`/`generation` CAS 与 `wait` 取消）、受管技能 `terminal`、权限守卫与两段式停用。
3. **M3 — Web 桌面端与 Helmx 生态融合**：`xterm.js` 预编译与主题融合、`<Screen>` + `workspaceTabs` + 分屏、对话伴随 `workbenchPanel`、节点详情插槽、`@` 上下文引用与 `Mod+K` 检索。
4. **M4 — 移动端交互工程与全量验收**：快捷按键条、`visualViewport` 与触控滚屏、自绘软键盘、纯文本自由选区层 + 「问 Helmx」闭环、`pnpm verify` 与制品契约验收。
