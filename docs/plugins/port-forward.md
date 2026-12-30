# 端口映射（`builtin:port-forward`）

`builtin:port-forward` 把 Hub 主机上的本地 TCP 端口持久化转发到任意在线计算节点可达的 `targetHost:targetPort` 服务，并通过图形管理页、节点详情插槽、CLI 与受管技能 `port-forward` 提供统一的全生命周期管理。

## 为什么好用 / 适用场景

- **不靠 SSH 隧道长期访问远端内网服务**：当远端节点上跑着开发服务器、监控面板或数据库且不暴露公网端口时，一条映射规则即可让 Hub 本机直接通过 `127.0.0.1:<listenPort>` 访问。
- **Hub 重启后自动拉起、断连不丢端口**：已启用的规则会在 Hub 启动时自动恢复监听；即使远端节点短暂掉线，Hub 侧也会继续占住本地监听端口，防止端口被其他进程抢占。
- **Web、CLI、搜索与 Agent 协同四端打通**：可在网页端按节点查看连接数，在 `Mod+K` 里一键搜到并编辑映射规则，也能让助理加载受管技能 `port-forward` 帮你创建、排查和启停规则。

## 快速上手

### 1. Web 界面新建与管理

1. 点击左侧栏「**端口映射**」（路由 `#/views/builtin:port-forward/main`），或按 `Mod+K` 执行「**新建端口映射**」，也可以在「节点管理」某个节点的详情页直接展开端口映射区块。
2. 填写目标节点 ID（如 `gpu-01` 或 `local`）、Hub 监听端口（默认监听 `127.0.0.1`）以及节点视角的目标主机和端口（默认 `127.0.0.1`），保存后立即开始监听。
3. 通过 `Mod+K` 输入规则名、节点 ID 或端口号，即可直接跳转到对应规则编辑抽屉。

### 2. CLI 与受管技能

```bash
# 创建一条持久化规则：把远端节点 gpu-01 上的 127.0.0.1:8080 映射到 Hub 本机 18080
helmx port-forward create --name "gpu-dashboard" --node-id gpu-01 --listen-port 18080 --target-port 8080

# 查看可读规则及实时监听状态、活跃连接数与节点在线状态
helmx port-forward list --json

# 单独启停某条规则（会持久化 enabled 状态）
helmx port-forward stop --id <ruleId>
helmx port-forward start --id <ruleId>
```

在对话中让助理代为排查或创建持久化映射时，助理会自动按需加载受管技能 **`port-forward`**（与负责一次性前台 `helmx nodes forward` 的 `nodes` 技能明确分工），通过 `run_action` 调用对应动作而非在 `bash` 里拼装命令。

### 3. 与 `helmx nodes forward` 的分工

两套入口共用 Hub 主机监听端口空间（`listenPort` 不可撞车），但生命周期与适用场景不同：

| 对比维度 | `builtin:port-forward` 规则（技能 `port-forward`） | `helmx nodes forward`（技能 `nodes`） |
| :--- | :--- | :--- |
| 生命周期 | 持久化；Hub 启动经 `reconcile()` 自动恢复 `enabled` 规则 | 一次性前台进程；绑定当前终端，Ctrl-C 或断开即退出 |
| 管理入口 | Web「端口映射」页 / 节点中心详情插槽 / `helmx port-forward <action>` | `helmx nodes forward` / `forwards` / `forward-inspect` / `forward-stop` |
| 适用场景 | 长期访问远端节点的 Web 应用、API、数据库或后台面板 | 临时调试一次，用完即撤 |

## 核心能力与工作机制

### 1. EnvFabric 隧道转发与并发安全

- Hub 侧使用 `node:net` 监听指定 `listenHost:listenPort`，每当收到 TCP 入站连接，立即调用 `ctx.host.openTunnel(rule.nodeId, { host: rule.targetHost, port: rule.targetPort })` 经 EnvFabric 建立端到端双工流并双向透传字节。
- **按规则串行锁（`createKeyedQueue`）**：单条规则的 `start` / `update` / `stop` / `delete` / `reconcile` 均在同一把按规则键控的队列内串行执行，杜绝并发操作遗留孤儿监听或未关闭套接字；`create` 若首次绑定端口失败会自动回滚规则不留幽灵条目，`update` 重新绑定失败会自动尝试恢复原监听。

### 2. 规则边界与安全策略

在[资源授权策略](../guides/resource-access.md)中，单条映射的范围为 `builtin:port-forward / rule / <规则 ID>`，上级为 `builtin:port-forward / rules / all`。目标节点 `core:nodes / node / <节点 ID>` 独立授权。

- 清单、搜索、空态建议、界面规则、实时状态和活动列表都只展示同时具备规则与节点 `read` 的映射。活动计数只统计可见故障。端口冲突仍会拒绝保存，隐藏规则的名称和 ID 不进入错误详情。
- 创建需要集合 `manage`。创建、修改、删除、启动和停止都需要对应规则及节点 `manage`。切换节点时检查原节点和新节点。`stop_all` 和 `pause_runtime` 先检查集合及每条规则和节点，任一拒绝即不执行整批操作。
- 创建、更新和显式启动保存当前调用方委托。启动监听、重启恢复、每次新连接拨号前均在该委托下复核规则和节点，若关联会话还需会话 `run`。实际开隧道时宿主再次检查节点 `run`。缺失或无效委托无法恢复监听。撤权后，已有隧道可持续到断开或由有权限者停止，后续连接会被拒绝，可在 `lastError` 查看原因。

- **数量与字段上限**：最多 `MAX_PORT_FORWARD_RULES = 200` 条规则（超限报 `400 validation_error`）；规则名称上限 `120` 字符，节点 ID 上限 `128` 字符，主机名上限 `255` 字符。
- **禁止占用 Hub 保留端口**：`listenPort` 禁止使用 `RESERVED_HUB_PORTS`（`3000`、`3001`、`3002`、`3101`、`3102`、`3201`、`3202`）及当前进程 `HELMX_PORT`（违反报 `400 validation_error`；这些端口仍可作为远端节点的 `targetPort`）。
- **监听端点冲突检测**：支持 IPv6（如 `::1` / `::`）与 `localhost` 归一到 `127.0.0.1` 的冲突比对；与已有规则重叠报 `409 port_forward_conflict`，操作系统端口被外部占用（如 `EADDRINUSE`）显式报 `409 port_forward_listen_failed`。
- **默认禁止公网绑定**：`listenHost` 为非回环地址（如 `0.0.0.0`、`::` 或局域网 IP）时默认拒绝 `403 public_bind_disabled`，必须先在插件配置开启 `allowPublicBind: true`。
- **节点离线诚实语义**：目标节点离线时，已启用的 Hub 监听保持绑定（避免重连期间端口被抢占），绝不静默回退到 `local`；新连接到来时隧道失败并如实记录到 `lastError`，并在 `list` 视图通过 `nodeOnline` 如实反映节点状态。

### 3. 运行态投影与界面集成

- **规则存储与全局活动投影**：规则与委托只持久化在私有文档 `ctx.doc('bindings')`，界面通过瞬态 `rules` 订阅去除委托后的规则；实时监听态（`listenerState`: `'stopped' | 'listening' | 'error'`、`activeConnections`、`totalConnections`、`startedAt`、`lastError`）通过瞬态公开文档 `ctx.doc('runtime', { durable: false })` 发布（状态变化/错误/0-1 连接跳变立即推送，稳态连接计数按 `1s` 合并节流）；独立瞬态文档 `ctx.doc('activity', { durable: false })` 配合主屏 `ScreenSpec.activity`（`itemParam: 'edit'`、`quietNotify: false`）与侧栏错误徽标，仅在规则处于 `error` 态时投影至桌面命令面板与移动端切换器的「活动」列表（健康监听隧道零广播、零噪音）。
- **3 处 UI 与上下文搜索集成**：管理主屏 `PortForwardManagerScreen`（插件详情「打开视图」直达；原仅含概览与跳转按钮的设置面板与之重复，已移除）、节点中心详情弹窗插槽 `NodePortForwardsSection`（`NODE_DETAIL_SECTION_SLOT`）、命令面板 `port-forward-create`（直达 `?create=1`）以及声明 `meta.surfaces: ['nodes']` 领域亲和度与空态 `suggest` 的 `helmx.search` 提供方（在「端口映射」主屏获 `primary`、宿主「节点管理」获 `domain` 亲和度；位于具体节点详情 `surface.entityId` 时对当前节点规则加权并在空态置顶，随后按异常 > 监听中 > 已停止排序，直达 `?edit=<id>`）。

## 动作、工具与 CLI 速查

本插件不注册模型工具，共暴露 8 个 `ctx.action`（均设 `exposeToPrompt: false`，Agent 回合内按 `port-forward` 技能指引经 `run_action` 调用；规则不存在统一报 `404 not_found`）：

| 动作 | CLI 命令 | 说明 |
| :--- | :--- | :--- |
| `list` | `helmx port-forward list` | 返回可读规则与实时监听状态、`nodeOnline` 及 `allowPublicBind`（`idempotent: true`） |
| `create` | `helmx port-forward create --node-id <id> --listen-port <port> --target-port <port>` | 创建持久化规则；可选 `--name`、`--listen-host`（默认 `127.0.0.1`）、`--target-host`（默认 `127.0.0.1`）、`--enabled`（默认 `true`，立即启动监听） |
| `update` | `helmx port-forward update --id <id> [字段]` | 更新规则配置并即时对账重构监听；新配置监听失败时尝试恢复旧监听 |
| `delete` | `helmx port-forward delete --id <id>` | 停止监听、销毁活跃隧道并永久删除规则 |
| `start` | `helmx port-forward start --id <id>` | 启动单条规则监听并持久化 `enabled: true` |
| `stop` | `helmx port-forward stop --id <id>` | 停止监听、关闭活跃隧道并持久化 `enabled: false` |
| `stop_all` | `helmx port-forward stop-all` | 持久化禁用全部规则（`enabled: false`）并关闭所有监听与隧道 |
| `pause_runtime` | `helmx port-forward pause-runtime` | 仅关闭内存中的全部监听与活跃连接（不修改持久化的 `enabled` 标志），供维护窗口或停用前平滑摘除；下次 `reconcile()` 自动恢复 |

### 受管技能

- **`port-forward`**（`managedByPlugin: builtin:port-forward`）：在 `service.start()` 启动时通过 `ctx.host.skills.ensureSkill` 自动注册，在插件停用时同步下线。

## 配置、数据边界与停用语义

| 配置项 | 类型 | 缺省值 | 说明 |
| :--- | :--- | :--- | :--- |
| `allowPublicBind` | `boolean` | `false` | 是否允许规则监听 `0.0.0.0`、`::` 等非回环地址；默认关闭，防止把节点内网服务意外暴露到外部网络 |

- **持久化与服务阶段**：私有 `bindings` 是唯一持久来源，运行态存于内存态 `ctx.doc('runtime', { durable: false })`。服务按 `prepare()`（重置生命周期标志）-> `start()`（自举 `port-forward` 技能）-> `reconcile()`（在节点接入窗口后自动拉起所有 `enabled: true` 规则，单条失败只记入 `error` 不阻塞 Hub 启动）顺序运行。
- **停用语义**：存在运行中的监听时，停用插件会被 `inUse()` 拦下并返回 `409 plugin_in_use`（提示存在监听，不公开端点和规则 ID）；使用 `--force` 或先执行 `pause_runtime` / `stop_all` 后停用，插件会在 `stop()` 窗口内中止待建拨号、销毁全部活跃隧道与套接字并等待所有 `net.Server` 关闭完成。停用后管理页、节点详情插槽、`helmx port-forward` CLI 命令、Omnibox 搜索项与受管技能 `port-forward` 即时消失；磁盘规则配置保留，重新启用后自动恢复。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 插件入口、动作、Omnibox 与服务生命周期 | `packages/plugins/src/port-forward.ts` |
| 契约、常量与 Schema | `packages/plugins/src/port-forward/contracts.ts` |
| Hub 监听与 EnvFabric 隧道管理器 | `packages/plugins/src/port-forward/forward-manager.ts` |
| 主机、端口与冲突校验 | `packages/plugins/src/port-forward/validation.ts` |
| 受管技能资产 | `packages/plugins/src/port-forward/skill/SKILL.md` |
| 前端管理页与节点插槽 | `packages/plugins/src/port-forward/client/` |
| 测试 | `packages/plugins/test/port-forward.test.ts`、`packages/web/test/port-forward-client-interactions.test.tsx`、`packages/web/test/port-forward-manager-model.test.tsx` |

## 相关文档

- [远程节点与运维指南](../guides/remote-nodes-and-ops.md)：节点接入与端口转发日常使用
- [EnvFabric 节点执行与隧道](../architecture/envfabric.md)：底层 `openTunnel` 多路复用隧道机制
- [插件系统设计与契约](overview.md)：`prepare -> start -> reconcile` 生命周期与 `inUse` 预检
- [CLI 命令参考](../cli/reference.md)：`helmx port-forward` 与一次性 `helmx nodes forward` 命令
