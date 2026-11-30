# 端口映射插件（`builtin:port-forward`）

`builtin:port-forward` 把 Hub 主机上的一个 TCP 端口持久转发到某个计算节点可达的服务：Hub 侧始终持有本地监听，每个连接经 EnvFabric `openTunnel` 隧道接到节点视角的 `targetHost:targetPort`。规则、监听状态与活跃连接数在专属管理页、设置面板与节点详情页三处可见，全部逻辑位于插件层。

## 当前状态

默认启用、可按需停用。停用后管理页、设置面板、节点详情插槽、`helmx port-forward` 命令、Omnibox 检索与受管技能 `port-forward` 即时消失；存在运行中的监听时停用返回 `409 plugin_in_use`（占用项列出每条活跃规则），`--force` 停用会在停止窗口内关闭全部监听与隧道。重新启用后按持久化的 `enabled` 标志自动恢复监听。

## 与 `helmx nodes forward` 的分工

端口转发有两套入口，别混用：

| | `builtin:port-forward` 规则 | `helmx nodes forward` |
| :--- | :--- | :--- |
| 生命周期 | 持久化；Hub 启动时 `reconcile()` 自动恢复 `enabled` 的监听 | 一次性；绑定 CLI 进程，Ctrl-C 或流中断即关闭 |
| 管理入口 | 侧栏「端口映射」页 / 设置面板 / 节点详情插槽 / `helmx port-forward <action>` | `helmx nodes forwards` / `forward-inspect` / `forward-stop` |
| 适合 | 长期访问远端节点上的网页、数据库等开发服务 | 临时调试一次 |

两者共用同一套 Hub 主机监听语义，`listenPort` 不得撞车。

## 规则契约

```typescript
// packages/plugins/src/port-forward/contracts.ts（节选）
export interface PortForwardRule {
  id: string          // randomUUID
  name: string
  nodeId: string      // 目标计算节点（local 或远端 nodeId）
  listenHost: string  // Hub 监听地址，默认 127.0.0.1
  listenPort: number  // Hub 监听端口，1–65535，禁止保留端口
  targetHost: string  // 节点视角的目标主机，默认 127.0.0.1
  targetPort: number  // 节点视角的目标端口
  enabled: boolean
  createdAt: number
  updatedAt: number
}
```

- **上限**：最多 `MAX_PORT_FORWARD_RULES = 200` 条，超出报 `400 validation_error`。
- **保留端口**：`listenPort` 不得使用 `RESERVED_HUB_PORTS`（`3000`、`3001`、`3002`、`3101`、`3102`、`3201`、`3202`，即 `AGENTS.md` §1 的端口铁律），违反报 `400 validation_error`。
- **监听冲突**：与既有规则的监听端点重叠报 `409 port_forward_conflict`。
- **公网绑定默认关闭**：`listenHost` 为非回环地址时拒绝 `403 public_bind_disabled`，需先在插件设置中开启 `allowPublicBind`。`list` 输出附带 `allowPublicBind` 供界面提示。
- **节点离线不拆监听**：`enabled` 为真时 Hub 无论节点是否在线都持有本地监听，避免瞬时断连期间端口被无关进程抢占；节点离线时连接显式失败并记入 `lastError`，不会静默回退本机。
- **状态文档**：规则持久化于 `ctx.doc('rules')`；运行态经节流的非持久公开文档 `ctx.doc('runtime', { durable: false })` 投影 `listenerState`（`stopped | listening | error`）、`activeConnections`、`totalConnections`、`startedAt` 与 `lastError`，稳态连接数变化按 1 秒合并推送。

## 动作与 CLI

全部动作 `exposeToPrompt: false`（不进模型上下文），按默认规则映射为 `helmx port-forward <action>`：

| 动作 | CLI | 说明 |
| :--- | :--- | :--- |
| `list` | `helmx port-forward list` | 规则与实时监听状态合并视图，附节点在线状态（`idempotent: true`） |
| `create` | `helmx port-forward create --node-id <id> --listen-port <port> --target-port <port> [--name] [--listen-host] [--target-host] [--enabled]` | 新建规则；`enabled` 默认为真，立即监听并在 Hub 启动时自动恢复 |
| `update` | `helmx port-forward update --id <id> [字段]` | 更新规则并即时对账监听 |
| `delete` | `helmx port-forward delete --id <id>` | 停止监听、关闭隧道并永久删除 |
| `start` / `stop` | `helmx port-forward start --id <id>` / `stop --id <id>` | 启停单条规则，并把 `enabled` 持久化为对应值 |
| `stop_all` | `helmx port-forward stop-all` | 持久化停用全部规则并关闭所有监听与隧道 |
| `pause_runtime` | `helmx port-forward pause-runtime` | 仅关闭内存中的监听与隧道，不改写 `enabled`；下次 `reconcile()` 恢复 |

规则不存在统一报 `404 not_found`。

## 前端界面

- **`PortForwardManagerScreen`**（`sidebarItem` order 17）：规则列表、新建/编辑抽屉与实时状态；命令面板的「新建端口映射」直达 `?create=1`。
- **`PortForwardSettingsPanel`**（`settingsPanel` order 45）：规则总数、监听状态与连接数概览。
- **`NodePortForwardsSection`**（`NODE_DETAIL_SECTION_SLOT` order 20）：在节点详情页直接查看与该节点相关的规则。
- **Omnibox**：经 `helmx.search` 按名称、ID、节点、端口与端点实时检索，命中直达 `screen:builtin:port-forward/main?edit=<id>`。

## 源码与测试入口

| 内容 | 位置 |
| :--- | :--- |
| 插件入口、动作与服务声明 | `packages/plugins/src/port-forward.ts` |
| 契约与输出 Schema | `packages/plugins/src/port-forward/contracts.ts` |
| Hub 监听与隧道管理器（按规则串行锁、停止窗口清理） | `packages/plugins/src/port-forward/forward-manager.ts` |
| 主机/端口/冲突校验 | `packages/plugins/src/port-forward/validation.ts` |
| 管理页、设置面板与节点插槽 | `packages/plugins/src/port-forward/client/` |
| 测试 | `packages/plugins/test/port-forward.test.ts` |

## 相关文档

- [插件系统设计与契约](overview.md)
- [EnvFabric 节点执行与 `openTunnel`](../architecture/envfabric.md)
- [`helmx nodes forward` 一次性前台转发](../cli/reference.md)
