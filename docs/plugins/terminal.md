# 跨节点持久终端（`builtin:terminal`）

`builtin:terminal` 为本地与远端 POSIX 计算节点（Linux / macOS / WSL2）提供零原生依赖的交互式持久化 Web 终端，基于按 Hub 实例隔离的 `tmux -L helmx-<ownerId> -f /dev/null -C`（Control Mode）承载真实内核 PTY 与进程保活，支持开箱运行 `shell`、`agy`、`claude`、`codex` 及自定义声明式 CLI Preset。

## 为什么好用 / 适用场景

- **零原生依赖、免 SSH 直连远端节点**：复用 EnvFabric 专用子进程双向管道通道（`openPipeProcess` / `/ws/node-pipe`），`@helmx/node` 维持零 C++ 编译（仅 `birpc` + `ws` 两个纯 JS 依赖），关闭浏览器、Hub 重启甚至 `@helmx/node` 自升级期间，节点上的 `tmux` pane 业务进程与 PTY 持续运行。
- **三轴正交状态模型与注意力角标**：将客观进程态（`processState`）、带来源与置信度的观测信号（`agentSignal`）与用户未读态（`unreadAttention`）彻底拆分，经极轻量全局 `summary` 文档驱动左侧 Activity Rail 角标；点开终端只清未读，不篡改等待人工确认的 `needs_attention` 态。
- **与 Helmx 编排和工作台深度融合**：既可在顶层标签与 Helmx 对话、`builtin:changes` 原生左右分屏，也可在对话右侧工作台一键就地拉起、通过 `@` 注入脱敏后的终端输出上下文、在 `Mod+K` 秒搜并跳转待确认终端，或交由主力助理与 `builtin:workflow` 经五端平权 `ctx.action` 编排与交接。

## 快速上手

### 1. Web 桌面与移动端使用

1. 点击左侧 Activity Rail 的「**终端**」（路由 `#/views/builtin:terminal/workspace`），或按 `Mod+K` 执行「**新建终端**」，也可在「节点管理」节点详情页或对话右侧工作台的「**终端**」面板一键新建。
2. 选择目标计算节点、工作目录（内置跨节点 `<DirectoryInput>` 浏览）与 Preset（自动探测节点 `tmux >= 3.0` 能力及 `agy` / `claude` / `codex` 等二进制可用性），创建后即进入实时终端视图。
3. 移动端自带底部人体工学快捷按键条（`Esc`、`Tab`、`Ctrl`、`Ctrl+C`、方向键、`Enter`）、可选内置自绘软键盘，以及一键呼出的纯文本自由选区层（支持系统划选、复制与「问 Helmx」）。

### 2. CLI 与受管技能

```bash
# 探测节点 tmux 能力与已安装 CLI Preset
helmx terminal probe --node-id local --json

# 在远端节点工作区创建一个 agy 持久终端（带 requestId 防重试重复创建）
helmx terminal create --node-id gpu-01 --cwd /workspace/app --preset-id agy --request-id term-app-1

# 查看全部终端与三轴运行状态
helmx terminal list --json

# 发送字面文本 + 回车（支持 generation CAS 防写错重启后的会话）
helmx terminal send --id <termId> --text "git status" --enter --expected-generation 1

# 等待终端进入 needs_attention / idle_hint / exited / offline（可取消）
helmx terminal wait --id <termId> --timeout-ms 60000

# 读取终端近期回滚（节点在线直读 live_tmux；离线明确返回 cached_tail；全量经 SecretStash 脱敏）
helmx terminal read --id <termId> --lines 120

# 关闭终端并销毁隔离 tmux 会话（节点离线则写入 closing 墓碑待重连补杀）
helmx terminal close --id <termId>
```

在对话回合中，助理按需加载受管技能 **`terminal`**，通过 `run_action` 编排外部 CLI Agent；当 `wait` 返回 `needs_attention` 时先调用 `read` 检查提示，再交由人类在 Web 终端直接接管 TUI。

## 核心能力与工作机制

### 1. 隔离 `tmux -C` 单例 Actor 与水合协议

- **实例级 Socket 隔离**：插件私有持久化文档 `identity` 生成 12 位 hex `ownerId`，所有 `tmux` 命令统一加 `-L helmx-<ownerId> -f /dev/null`，建会话即原子开启 `remain-on-exit on` 并打标 `@helmx_owner` 与 `@helmx_term_id`；`reconcile()` 严格校验归属后接管或清理离线 `closing` 墓碑，绝不触碰异主或未知会话。
- **Hub 单例扇出与诚实水合**：每活跃终端在 Hub 仅维持 1 条 `detachable: true` 的 `tmux -C` 控制管道，按原始字节 `0x0A` 切行解码 `%output` 八进制转义（跨块多字节 UTF-8 零撕裂），向在线浏览器按独立 `512 KiB` 背压扇出；连接/重连时以 `{ type: 'reset' }` + `capture-pane` 快照 + `256 KiB` 有界水合队列同步可见画面，序号失步自动重水合，顶栏亦提供「刷新画面」手动重绘入口。
- **节点升级协同**：`detachable: true` 管道不计入 EnvFabric 阻塞管道计数，节点 `draining` 排空时主动摘除控制管道放行升级（不杀独立进程组的 `tmux` pane 进程）；仅当存在最近 `30s` 内有真实人类交互的活跃查看终端或未结单 `wait` 时，`nodeBusyReason` 才会推迟自动升级。

### 2. 声明式 Preset 与命令/权限安全

- 内置 `shell`、`agy`、`claude`、`codex` 四个预设，支持零代码增删改或覆写（上限 `50` 条）。
- 严格纯 argv 传参（绝不拼 `sh -c`），禁用 `HELMX_TOKEN`、`HELMX_EXECUTION_SCOPE`、`HELMX_TERMINAL_ID`、`HELMX_TMUX_SOCKET`、`LD_PRELOAD`、`LD_LIBRARY_PATH`、`DYLD_INSERT_LIBRARIES` 等保留环境变量；创建时仅注入 `HELMX_TERMINAL_ID` 与 `HELMX_TMUX_SOCKET`。
- **资源绑定 WS Ticket + `Origin` 强校验**：浏览器通过 Bearer 鉴权的 `POST /api/plugins/builtin%3Aterminal/channels/attach/ticket` 换取绑定 `{ terminalId }` 的 `10s` 单次 Ticket，`/ws/plugins/builtin%3Aterminal/attach` 在 `upgrade` 阶段拒绝 `Origin: null` 与跨站第三方源（`403`），首帧纯 Ticket 认证严禁篡改授权目标。
- **`Profile.restrictToCwd` 与 Plan Mode**：受限会话调用 `create` / `list` / `read` / `send` / `wait` / `restart` / `rename` / `close` / `probe_node` 全链路校验同节点与词法/规范工作目录边界（越界报 `403 path_outside_workspace`）且禁止任意非预设命令覆写；Plan Mode 自动拦截全部非幂等写动作。
- **平台边界**：原生 `win32` 节点显式返回 `400 terminal_platform_unsupported`；Windows 浏览器或 Windows Hub 连接 POSIX 远端节点完全正常可用。

### 3. 三轴状态与数据面脱敏

- **`processState`**：`'starting' | 'running' | 'exited' | 'offline' | 'error'`。
- **`agentSignal`**：`{ kind: 'unknown' | 'working' | 'needs_attention' | 'idle_hint', source: 'none' | 'hook' | 'osc_bell' | 'tmux_meta' | 'output_heuristic', confidence: 'high' | 'medium' | 'low', summary?, updatedAt }`。支持本机 Hook `tmux -L "$HELMX_TMUX_SOCKET" set-option -p @helmx_state "<kind>[:<summary>]"`、OSC 9/777/99 + BEL 与 `3s` 静默启发式（诚实声明本机同 OS 用户 socket 信号为非安全隔离边界的协作提示）。
- **`SecretStash` 脱敏**：所有 `ctx.action` 出参、`@` 上下文解析（`HELMX_CONTEXT_RESOLVER_CAPABILITY_ID`）、`Mod+K` 搜索结果与 `ctx.doc` 强制脱敏；浏览器交互 WS 二进制流面向人类原样直通。

## 动作、通道与 CLI 速查

本插件不注册模型工具，共暴露 **13 个**公开 `ctx.action`（均设 `visibility: 'public'`、`exposeToPrompt: false`）与 **1 条**交互式 WS 通道 `attach`：

| 动作 | CLI 命令 | 幂等 | 说明 |
| :--- | :--- | :---: | :--- |
| `list` | `helmx terminal list` | 是 | 列出全部受管终端及三轴运行态、`nodeOnline` |
| `probe_node` | `helmx terminal probe --node-id <id>` | 是 | 探测目标节点平台支持、`tmux` 能力与已安装 Preset |
| `create` | `helmx terminal create --node-id <id> --cwd <dir>` | 否 | 创建持久终端；支持 `--preset-id`、`--title`、`--command`、`--args`、`--env`、`--request-id` 去重 |
| `read` | `helmx terminal read --id <id> [--lines <n>] [--ansi]` | 是 | 读取回滚（默认 `120`、上限 `500` 行；在线 `live_tmux`，离线 `cached_tail`；全量脱敏） |
| `send` | `helmx terminal send --id <id> [--text <s>] [--enter] [--keys <json>]` | 否 | 发送字面文本（`<= 64 KiB`）与白名单具名按键；支持 `requestId` 去重与 `expectedGeneration` CAS |
| `wait` | `helmx terminal wait --id <id> [--targets <json>] [--timeout-ms <n>]` | 是 | 等待 `needs_attention` / `idle_hint` / `exited` / `offline`（默认 `60s`、上限 `300s`，响应取消信号） |
| `restart` | `helmx terminal restart --id <id> [--expected-generation <n>]` | 否 | 重启已退出终端并递增 `generation`（支持 CAS） |
| `rename` | `helmx terminal rename --id <id> --title <str>` | 否 | 修改终端标题（`1..120` 可打印字符） |
| `close` | `helmx terminal close --id <id>` | 否 | 销毁远端 `tmux` 会话并移除记录（离线写 `closing` 墓碑） |
| `presets_list` | `helmx terminal presets` | 是 | 列出全部生效的内置与自定义 Preset |
| `preset_save` | `helmx terminal preset-save --id <id> --name <name>` | 否 | 新增或覆写声明式 CLI Preset |
| `preset_delete` | `helmx terminal preset-delete --id <id>` | 否 | 删除自定义 Preset 或重置内置 Preset 覆写 |
| `complete_terminals` | `helmx terminal complete` | 是 | 返回 `@` 补全器结构化 `ContextReference` 候选项 |

## 存储与停用语义

- **分层存储**：`identity`（私有持久化 `ownerId`）、`sessions`（公开持久化终端目录，上限 `100`）、`presets`（公开持久化预设覆写，上限 `50`）、`summary`（瞬态轻量公开文档，仅含角标 3 标量与每终端 5 项离散状态，零高频时间戳）。
- **两段式停用**：存在 `open` 终端、活跃浏览器 WS 连接或进行中的 `wait` 时，停用插件被 `inUse()` 拦下报 `409 plugin_in_use`；使用 `--force` 停用时，插件按确定性 5 步释放资源（中止 `wait` -> 撤销 Ticket 并以 `4009 plugin_stopped` 断开 WS -> 仅关闭 `tmux -C` 客户端管道，**绝不杀节点 `tmux` Server** -> 清理定时器与事件监听 -> 落盘文档）。停用后界面入口、动作、CLI 与受管技能 `terminal` 即时消失；重新启用后 `reconcile()` 无损接回存量 `tmux` 会话。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 插件入口、通道、动作、搜索与上下文解析 | `packages/plugins/src/terminal.ts` |
| 契约、常量与 13 动作 JSON Schema | `packages/plugins/src/terminal/contracts.ts` |
| 单例 Actor 与 Manager | `packages/plugins/src/terminal/actor.ts` |
| `tmux -C` 字节级协议解析与纯 argv 命令构建 | `packages/plugins/src/terminal/tmux-protocol.ts`、`tmux-commands.ts` |
| 三轴状态机、尾窗缓冲与 Preset/路径守卫 | `packages/plugins/src/terminal/state-machine.ts`、`ring-buffer.ts`、`presets.ts` |
| 受管技能资产 | `packages/plugins/src/terminal/skill/SKILL.md` |
| 桌面/移动端前端组件（`@xterm/*` 预编译隔离） | `packages/plugins/src/terminal/client/` |
| 测试 | `packages/plugins/test/terminal-core.test.ts`、`packages/plugins/test/terminal-client.test.tsx`、`packages/hub/test/terminal-e2e.integration.test.ts` |

## 相关文档

- [EnvFabric 节点执行与通道](../architecture/envfabric.md)：跨节点 `openPipeProcess`（`/ws/node-pipe`）与节点升级排空机制
- [插件系统设计与契约](overview.md)：`ctx.channel`、`prepare -> start -> reconcile` 与两段式停用
- [CLI 命令参考](../cli/reference.md)：`helmx terminal` 动态子命令参考
