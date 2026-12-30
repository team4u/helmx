# EnvFabric 跨节点执行环境、隧道与自升级

> **读者、解决的问题与核心速览**
> - **适用读者**：跨节点执行层维护者、节点守护进程开发者与需要理解远端工具/自升级机制的插件作者。
> - **解决的问题**：屏蔽本机与远端主机差异，提供一致的文件操作、长耗时命令执行、TCP 隧道穿透与自动版本对齐能力，同时保证节点离线或异常时绝不静默回退到本地。
> - **核心速览**：
>   - **统一 `ExecutionEnv` 抽象**：本机 `LocalHostEnv` 与远端 `RemoteExecutionEnv` 通过反向 WS 隧道对外暴露同一套文件系统与 `exec` 原语，同路径写入由串行修改队列消除竞态。
>   - **节点无关工具解耦 + 30 分钟命令上限**：远端节点离线时 `ask_user` / `read_artifact` / `run_action` 仍可在 Hub 正常工作；`bash` 支持最长 30 分钟执行与 15 MiB 溢出转存。
>   - **确定性节点自升级**：Hub-pinned 版本对齐策略配合 `45s / 60s` 稳定窗口、忙碌退让、4 次退避重试（`1m -> 5m -> 15m`）、1 小时断连重连自愈探测与手动即时重试闭环。

---

## 1. 核心抽象与作用域模型

`EnvFabric` 是微内核中面向文件与进程执行的统一边界，由三层组件协同运作：

| 组件 | 职责 |
| :--- | :--- |
| **`ExecutionEnv` 接口** | 定义 `exec`、文件读写、`fileInfo`、`absolutePath`、`canonicalPath`、`openDirReader`、`openTunnel` 等标准环境原语。 |
| **`LocalHostEnv` / `RemoteExecutionEnv`** | 分别实现 Hub 本地宿主机操作，以及经反向 WebSocket + `birpc` 转发至 `@helmx/node` 的远端执行。 |
| **`EnvRegistry` & `ScopedEnv`** | 维护已连接节点注册表与按作用域派生的缓存视图；当节点断开、重连或工作目录上下文变化时失效并清理缓存。 |

上述机制（`EnvFabric`、`NodeRegistry`、`LocalHostExecutionEnv` / `RemoteExecutionEnv`、`/ws/node` 网关、`tunnel-table.ts`、`file-mutation-queue.ts`）独立成包 **`@helmx/envfabric`**（`packages/envfabric`），仅依赖 `@helmx/protocol` 与 `@helmx/env-io`；`@helmx/kernel` 以普通依赖消费它（NodeManager 升级控制面、`bash`/`read`/`write`/`edit` 工具、`ctx.host.executionEnv` / `openTunnel`），不内嵌任何实现。

### 1.1 注入边界：一份 fabric、两个结构端口

- **唯一创建点**：`KernelRuntimeOptions.execution`（必填 `EnvFabricFactory`）由 Hub `createHelmx` 注入默认 `createEnvFabric`；kernel 在 `runtime-services.ts` 恰调用一次 factory，并把 kernel 自有的四个端口作为入参**显式**传入（`authenticate` 以 envfabric `tokenAuthenticator` 包住内核消费侧 `NodeCredentialPort.digestOf`——节点 `nodeId:secret` 加入令牌的签发与 `config.json.nodes` sha256 摘要持久化属 `@helmx/platform` `NodeTokenService`，未知节点无摘要即 fail-closed；`cliBinDir`、`envOptions` 以 `buildManagedEnv` 组装托管 token / `HELMX_CONVERSATION_ID` / SecretStash 秘密、`hubPlatform`）。kernel **不 import 也不调用** `createEnvFabric`；缺失 factory 在创建任何存储前显式失败 `501 env_fabric_unavailable`（`package-boundaries.test.ts` 锁定）。
- **两个端口按消费者拆分**：`fabric.execution`（结构满足 kernel 消费侧 `ExecutionTargetPort`：`envFor` / `envForTarget` / `isOnline` / `waitForOnline` / `getNodeHubUrl` / `hubPlatform` / `nodePlatformOf` / `openTunnel` / `inspectPathUsage` / `evictConversation` / `scanTree` / `withTargetLock` / `scopedFs` / `readOnlyGitHistory`）交给会话运行时、工具、spawn、workspace 读取与插件 `ctx.host`；`fabric.control`（`NodeControlPort`：`get` / `list` / `disconnect` / `onNodeChanged` / `onNodeHealthUpdated` / `heartbeatTimeoutMs` / `hasUpgradeWaiter` / `beginUpgrade` / `hasActiveTunnels` / `hasActiveOutputSinks` / `attach(server)`）交给 `NodeManager` 与 Hub 监听器。`registry` 为实现内部，`@helmx/hub-http` 的 `startHub` 只调 `kernel.nodeControl.attach(server)` 挂载 `/ws/node` 与 `/ws/node-tunnel`，与内核共用同一鉴权表 / 隧道表 / 升级等待器。
- **无回退**：`toolDeps.envFabric`、`ConversationService`、`spawn`、workspace 读取均要求端口存在；远端离线一律 `node_offline`（不再有 `env_fabric_missing` 文案与本地 `fs.stat` 回退）。测试需要直连 registry 时只能经 `@helmx/envfabric/testing` 的 `testRegistryOf(fabric)`（配合捕获 factory 创建的 fabric）。
- **`helmx` CLI 包装器目录归 Hub**：`installCliBinDir`（`packages/hub/src/cli-bin-installer.ts`）负责 `<dataDir>/bin` 的 `helmx` / `helmx.cmd` 生成、入口解析（打包 payload 的 `HELMX_CLI_ENTRY` vs 仓库编译/源码布局）与幂等覆盖/0o755；kernel 只保留窄 `CliBinDirectoryPort`（`KernelRuntimeOptions.cliBin`，Hub 在 `createHelmx` 注入），`NodeManager.initialize` 以 `{ dataDir, onWarning }` 调用一次并只保留返回的 `cliBinDir` 目录事实（经 factory 的 `cliBinDir` 端口与 `toolDeps.cliBinDir` 前置到本机受管 `PATH`）。安装失败时安装器经 `onWarning` 上报（内核发布 `warning` 通知）并返回 `undefined`，kernel 不编造目录、不改 `PATH`；未注入（裸内核组合）即不安装。
- **节点凭据归 platform**：节点 token 摘要表（原 `NodeTokenRegistry`）已迁入 `@helmx/platform`，内核只持 `NodeCredentialPort`（签发 / 移除在串行临界区内对锁内最新 `config.json.nodes` 做单节点增删 / 轮换并先落盘再提交内存、回调断连，明文仅经宿主 `addRedaction` 端口进入 SecretStash 脱敏）。

---

### 1.2 节点注册与协议协商

每条 `/ws/node` 连接都单独注册。[注册契约](../../packages/protocol/src/env-rpc.ts)要求 `rpcRange`、`upgradeRange` 和完整的 `capabilities`。范围是闭区间 `{min, max}`，两端均为正安全整数，且 `min ≤ max`。不提供升级通道时显式传 `upgradeRange: null`。当前两套协议均为 v1。包版本 `version` 仅用于发行版本比较和升级。缺少协商字段、范围非法或能力类型错误时，Hub 拒绝注册并提示单独更新节点。

1. [注册表](../../packages/envfabric/src/registry.ts)校验声明并验证节点令牌。Hub 分别取业务和升级范围的最高共同版本。业务能力取双方交集，涵盖目录扫描、监听、进程占用检查、TCP 隧道和管道进程。
2. 双方声明 `upgrades` 且升级版本有交集时，Hub 在同一 WebSocket 上调用无副作用的 `nodeProbeUpgrade`。节点须在 3 秒内回送选定版本和本次随机 `nonce`。探测失败、超时或回执不匹配都会关闭本次连接的升级通道。探测验证协议往返，实际安装仍受安装方式、替换宿主、排空和冷却约束。
3. Hub 复核连接和注册代次，冻结 `protocol`，先回送注册结果，再发出等待中的请求。[守护进程](../../packages/node/src/daemon/connection.ts)校验所选版本、能力子集和本连接探测记录。双方仅允许协商通过的调用。重连重新协商，旧连接的回执、心跳、事件和句柄无法授权新连接。

`helmx nodes list --json`、`GET /api/nodes` 和 `node.changed` 返回 `protocol` 及必要的 `protocolDiagnostic`。`online` 表示可使用业务协议。控制面仍可看到仅维持心跳的连接。断开后节点不再携带本次协商结果。

| `protocol.rpcVersion` | `protocol.upgradeVersion` | 派工与恢复 |
| --- | --- | --- |
| 有 | 有 | 按能力派工，可检查升级和发起受控升级 |
| 有 | `null` | 按能力派工，升级请求返回 `501 node_upgrade_not_supported` 和手动升级提示 |
| `null` | 有 | `online=false`，仅可管理连接、检查升级和升级 |
| `null` | `null` | `online=false`，保留心跳和诊断。在远端主机手动升级 `@helmx/node` 并重启 `helmx-node` |

无共同业务版本时，等待上线的调用拿不到业务 RPC，执行和目录浏览返回 `409 node_offline`，开启隧道或管道返回 `409 node_protocol_incompatible`。启动恢复屏障继续等待可派工连接。任何路径均禁止回退到本地执行。

## 2. 节点工具分工与离线可用性

并非所有 Agent 工具都强依赖目标节点的执行环境。`KernelRuntime` 通过 `setEnvResolver` 对节点解析做精确分工：

- **节点绑定工具（`bash`、`read`、`write`、`edit`、`register_artifact`）**：必须经 `resolveToolTarget` / `acquireNodeFileEnv` 获取目标节点的活跃 `ExecutionEnv`。当目标节点未连接时，显式返回诊断错误 **`409 node_offline`**；节点处于维护排空态时，新命令执行、资源清理与 TCP 隧道开启显式返回 **`503 node_draining`**（已连接的纯文件读写 RPC 仍可完成收尾）。**严禁在远端节点离线或排空时回退到 Hub 本地文件系统。**
- **Hub 侧节点无关工具（`ask_user`、`read_artifact`、`run_action`）**：解析器在节点离线时允许返回 `undefined` 而不阻断当前回合中Hub原生工具的执行。这意味着即便远端节点短暂掉线，模型仍可向人类提问、翻阅已转存的 Hub 产物或执行服务端动作。

---

## 3. 长耗时命令、溢出产物与 `read_artifact` 检索

### 3.1 30 分钟超时与端到端链路匹配

| 控制段 | 时长上限 | 行为说明 |
| :--- | :--- | :--- |
| **`bash` 工具 / `/api/env/exec`** | 默认 `120_000 ms`（2 分钟）；上限 **`ENV_EXEC_MAX_TIMEOUT_MS = 1_800_000`**（30 分钟） | 满足编译、全量测试与长时间构建需求。 |
| **工作流门控 `gateTimeoutMs`** | 最大 `1_800_000 ms`（30 分钟） | 与单步脚本、测试门控对齐。 |
| **`ws-gateway` birpc 超时** | **`35 * 60 * 1000`（35 分钟）** | 宽于 30 分钟命令上限，避免远端长命令临近结束时被 RPC 通道提前掐断；普通控制面 RPC 维持 **`30_000 ms`**。 |

当命令以非零退出码结束且 `stdout` 与 `stderr` 均为空时，输出包装器明确附带 **`[exit code <N> (no output)]`**，避免空结果误导模型判断成功。

### 3.2 尾部保留、临时文件溢出与 `read_artifact` 搜索

为了防止巨型构建日志撑爆模型上下文，工具输出采用"尾窗直出 + 全量转存"机制：

1. 直接返回给模型的文本窗口上限为 **2,000 行 / 50 KiB**；
2. 超出窗口时，命令流式输出落入节点侧临时 `spillPath`，运行结束后由 `ArtifactService` 复制入库（单产物上限 **15 MiB**，与 `register_artifact` 一致）并自动删除临时文件，返回值内附带产物 ID；
3. 模型使用 **`read_artifact`** 可执行两种模式访问（两者互斥）：
   - **字节分页读取**：指定 `offset` 与 `limit`（默认 `16 KiB`、单次最大 `32 KiB`），按 UTF-8 字符边界安全切分，返回 `nextOffset`；
   - **字面量内容检索**：传入 **`query`** 在全量产物文本内做字面量搜索，返回命中片段及精确的 **`line` 行号与 `byteOffset` 字节偏移**，便于按需跳页精读。

---

## 4. 派生前预校验、上下文注入与目录浏览

- **会话创建与 Spawn 预校验**：
  - 通过 API/CLI 在远端节点创建会话时，若目标无有效可解析 `cwd`，直接拦截并返回 `400 validation_error`；
  - 原生 `spawn` 工具在真正落库创建子会话前，依次调用 `assertNodeAvailable`（验证节点在线且可调度）与 `assertSpawnTargetDirExists`（经 `assertDirectoryOnEnv` 实测目标目录存在），不合法的路径或离线节点会提前失败。
- **每回合运行环境注入**：`TurnContextAssembler` 在每个推理回合装配 `profile.runtime-env`，将实际绑定的 `<runtime_environment node="..." cwd="..." ownedBy="..." />` 注入模型上下文，保证节点与工作路径始终透明可核实。
- **跨节点目录浏览（`core:nodes.dirs` / `helmx nodes dirs`）**：
  - `GET /api/nodes/:id/dirs`（CLI `helmx nodes dirs <nodeId> [--path <dir>]`、Agent 公开只读动作 `core:nodes.dirs`，`exposeToPrompt: false`）完全复用 `EnvFabric` 的 `absolutePath`、`openDirReader`、`canonicalPath` 与 `fileInfo` 原语；
  - 找不到节点报 `404 not_found`，离线直接快失败报 **`409 node_offline`**（不触发 30 秒超时等待，也不回退本地目录）；对人类及未受限会话开放跨节点目录浏览平权，当调用会话所属 Profile 显式开启 `restrictToCwd === true` 时严格拦截跨节点与越界路径（`403 path_outside_workspace`）；
  - 为防止极端大目录拖垮总线，单次目录列出严格设限：**最多扫描 4,000 条目录项、返回 1,000 个子目录、最多解析 64 个符号链接探测**。

### 4.1 通用跨节点目录树快照、受控文件系统与只读 Git 历史基座

`@helmx/envfabric`（配合 `@helmx/env-io` 共享的 `scanLocalDirectoryTree`、`KeyedAsyncMutex`、`sniffBinaryMime` 与 `@helmx/node` 的 `envScanTree` RPC）向内核及插件 `ctx.host` 暴露四项零业务语义的跨节点通用机制，全部在入口执行 **0ms `isOnline(nodeId)` 快失败**（离线立即抛 `409 node_offline`，绝不等待 30s RPC 超时或回退本地）：

| 机制原语 | 职责与核心不变量 |
| :--- | :--- |
| **`scanTree` / `ctx.host.scanNodeTree`** | 单次 `envScanTree` RPC 在远端节点本地完成有界目录遍历（默认上限 5,000 项，忽略隐藏项与 `ignoreDirs`，跳过符号链接，返回 POSIX `relPath`）；不支持 `envScanTree` 的节点显式报错 `501 node_capability_unsupported`，不回退 `listDir` 遍历。 |
| **`withTargetLock` / `ctx.host.withTargetLock`** | 基于 `KeyedAsyncMutex` 按 `(nodeId, canonical-or-normalized-path)` 串行化逻辑写锁；远端路径严格按目标 OS 规则归一化，**绝不对远端路径调用本地 `fs.realpath`**。 |
| **`scopedFs` / `ctx.host.scopedFs`** | 受限于 `(nodeId, rootPath)` 根目录边界的通用文件句柄：跨 OS（Linux Hub 操作 Windows/POSIX 远端）规范化、逐级校验符号链接逃逸（`403 path_escape`）、锁内原子 CAS 写（`writeTextCas` 冲突报 `409 conflict`）与独占创建（`createExclusive` 报 `409 already_exists`）、`writeBinary` / `removeFile`、以及基于 `openBinaryReader(..., { noFollow: true })` 的 **`openBinaryStream`**（1 MiB 分块 `ReadableStream` + 头部魔数 `sniffBinaryMime` + 非安全类型强制 `attachment` 下载，杜绝 20 MiB Base64 单帧堆峰值）。 |
| **`readOnlyGitHistory` / `ctx.host.readOnlyGitHistory`** | 经 `ExecutionEnv.exec`（argv 数组、10s 超时）提供跨节点 `detectRepo`、`listFileHistory`（`git log --follow`）、`readFileRevision`（严格校验 `^[0-9a-f]{7,40}$` 后执行只读 `git show`）、安全按需 `initRepo`（仅 `canInitGit === true`）。 |

---

### 4.2 跨节点文件与目录监听

`ctx.host.scopedFs({ nodeId, rootPath }).watch(target, onChange, signal)` 订阅一个已有文件或目录。`target.path` 使用相对根目录的 POSIX 路径，空串表示根目录。`recursive` 控制递归，`exclude.hidden` 和 `exclude.names` 在节点侧过滤目录项。句柄提供 `mode` 和幂等的 `stop()`。取消信号、插件停用和运行环境销毁都会释放订阅。受限接口在建立时校验真实路径，事件交付前复核目标边界，只暴露相对路径。消费者读取时还需使用原来的受限文件接口。

先等待订阅建立，再读取初始快照，读取期间继续收集变化。`paths` 表示这些路径可能变化，目录覆盖整棵子树。消费者重新读取实际状态，允许重复通知。`overflow` 表示覆盖范围不确定，需要重新核对全部订阅目标。`failed` 是终态，恢复时重新授权、建立订阅并读取快照。连接中断期间没有持久事件日志。

`EnvFabric` 按节点、工作目录和完整监听条件复用句柄，最后一个订阅者退出后停止监听。远端复用节点双向 RPC，`envWatchOpen`、`envWatchStop` 和 `onEnvWatchChange` 按连接及 `watchId` 关联。连接替换时旧句柄失效，离线节点和缺失 `envWatch` 能力的节点显式报错。监听在文件所在节点执行，`pi-durable` 提供 `native` 与 `polling` 模式。Windows 和部分网络文件系统使用快照轮询，两个快照之间发生后又撤销的变化可能无法被观察到。递归目标应按需建立并排除高频、无关的目录。

## 5. 反向连接、Join Token 与运行时通信

1. **反向 WS 与 Join Token**：`@helmx/node` 守护进程使用 Hub 签发的 **Join Token** 主动建立长连接接入 Hub，天然适应内网与 NAT 后部署环境。
2. **启动恢复宽限（`node-join-grace`）**：Hub 进程启动初期通过 `waitForNodesOnline` 等待已登记节点重新挂回在线状态，降低刚启动瞬间恢复历史任务时的假离线误报。
3. **IPC 桥接**：本地工具子进程携带作用域绑定至 `(nodeId, conversationId)` 的 `process` Token 通过 Hub HTTP/IPC 接口调用全部核心与插件动作（与人工能力平权，强制 `origin: 'agent'`、`409 self_mutation_forbidden` 防自毁自批及 Plan Mode 只读守卫）。

---

## 6. TCP 透传隧道与并发文件修改保护

- **按需 TCP 透传**：`EnvFabric.openTunnel` 与 `tunnel-table.ts` / `ws-tunnel-gateway.ts` 在 WS 多路复用之上建立面向远端节点 localhost 端口的字节流隧道（供 `builtin:port-forward` 等功能实现预览或端口转发）。
- **路径占用扫描（`inspectPathUsage`）**：在插件删除工作树或切换目录前，核验路径是否正被活跃会话或后台任务使用。
- **文件修改串行队列（`file-mutation-queue.ts`）**：按目标环境的 `canonicalPath` 维度串行化写入与局部编辑请求，避免单回合并行调用多个 `edit` / `write` 工具引发竞态覆盖。

### 版本化文件编辑

`read` 默认返回原文。需要按行修改时，传入 `{"path":"src/user.ts","editable":true,"offset":40,"limit":10}`。模型获得 `Revision` 和 `行号 | 正文`，程序可从 `structuredOutput` 读取 `revision` 和不带行号的正文。读取和编辑都使用目标节点的文件环境。版本为节点、规范化路径与完整文件内容的 SHA-256 摘要，覆盖 BOM 和换行符。分页只限制返回的内容，计算版本仍需读取完整快照。

`edit` 支持以下单项操作。可以把操作字段与 `path`、`revision` 一起放在顶层，也可以把多个操作放入 `edits` 数组，整批共享顶层的路径和版本。

| 操作 | 字段示例 | 行为 |
| --- | --- | --- |
| 文本替换 | `{"oldText":"return null","newText":"return user"}` | 全文精确查找。仅此形式可省略版本。 |
| 范围替换 | `{"start":42,"end":44,"newText":"  return user"}` | 替换完整行。`newText` 为空字符串时删除整段。 |
| 定向插入 | `{"after":42,"text":"  log(user)"}` | 在第 42 行之后插入。改用 `before` 可在该行之前插入。 |
| 限定查找 | `{"start":42,"end":60,"oldText":"item","newText":"user","replaceAll":true}` | 只替换指定范围中的匹配项。 |

行号从 1 开始，包含首尾两行。空文件按一个空行处理，末尾换行不另算一行。整行替换或插入时，末尾换行表示最后一行的终止符，插入一个空行请传 `"\n"`。提交正文时去掉显示用的行号。可编辑视图仅提供完整行，遇到无法完整展示的超长行，应使用普通 `read` 和精确文本编辑。二进制及无效 UTF-8 无法获取可编辑视图。默认拒绝含已登记机密的可编辑视图。启用[隐私掩码](../plugins/privacy.md)后，受保护的行保留原始行号，版本校验仍以真实文件为准。

批次使用修改前的行号和文本，互相重叠或任一项失败则整批拒绝。写入前会再次核对文件快照。`revision_conflict` 表示文件内容或目标与读取时不同，工具会在可安全展示时返回最新版本和附近行。请重新确认目标位置再提交。文件其他位置变化同样会使版本失效。版本不记录会话或已读范围，不能证明模型已经阅读了将要替换的所有行。

内核工具、`ScopedNodeFs.editText` 和 Notes 共用 `@helmx/env-io` 的文本编辑引擎。`notes.read(editable:true)` 和 `notes.edit` 采用同一版本算法、按行语义和冲突检查，并继续在 Vault 范围内执行。引擎统一换行后逐字匹配 `oldText`，默认要求唯一。`replaceAll` 保护标识符边界，需有意替换标识符的一部分时可指定 `allowEmbeddedMatch`。NFKC、智能引号、零宽字符和空白归一化只用于失败诊断。`not_found` 给出相近内容，`ambiguous` 尝试提供能区分匹配位置的最短上下文。复制扩大后的匹配文本时，记得在 `newText` 中保留未改动的上下文。

编辑成功后，模型获得带行号的精简差异和可用的新版本。`-` 对应旧行号，`+` 和上下文对应新行号。工具可提示零宽字符、不换行空格、相似标点或行尾空白的变化。Web 通过 `details` 展示独立的 64 KiB 预算内的差异。结果字节相同会返回 `edit_noop` 和 `replaced: false`，跳过写入。显式请求 `artifact: true` 时仍会登记文件。

---

## 7. 节点自动升级状态机

组合根通过 [node-auto-upgrade.ts](../../packages/hub/src/node-auto-upgrade.ts) 与内核升级控制面协作，使发行版远端节点与当前 Hub 版本自动保持对齐。自动升级、手动升级和强制重试共享已验证的升级通道。检查版本期间如果连接代次变化，Hub 终止本次升级，调用方需重新检查。

等待激活的候选进程携带 `pendingActivation: true` 和 `upgradeAttemptId` 注册。候选连接必须同时取得业务版本和已验证的升级版本，才能接替原连接。Hub 仍等待当前连接的 `upgradeCommit` 心跳，核对尝试 ID、升级前后版本并校验进程号。已激活的进程重连时可重送提交心跳，无需再次等待激活。

```mermaid
flowchart LR
  Check["评估节点与版本 (nodeVersion < hubVersion)"]
  Skip["标记跳过 (source_skipped / unknown_mode / not_supported)"]
  Dwell["等待 Hub 就绪与稳定窗口 (首次 45s / 重连 60s)"]
  BusyWait["忙碌检测轮询 (每 5s 复检, 不计入失败次数)"]
  Upgrading["执行升级 (upgrading)"]
  Done["升级成功并重连对齐"]
  Backoff["失败退避 (1m -> 5m -> 15m, 上限 4 次)"]
  Exhausted["耗尽态 (发一次 warning + 等待重连)"]
  SelfHeal["断连重连 + 1h 冷却 + 60s 稳定后静默探测 1 次"]
  Manual["手动重试 (helmx nodes retry-upgrade NODE_ID)"]

  Check -->|"installMode != release 或不支持"| Skip
  Check -->|"满足升级条件"| Dwell
  Dwell -->|"节点空闲"| Upgrading
  Dwell -->|"节点忙碌"| BusyWait
  BusyWait -->|"仍忙碌"| BusyWait
  BusyWait -->|"恢复空闲"| Upgrading
  Upgrading -->|"成功"| Done
  Upgrading -->|"连续在线失败 (attempts < 4)"| Backoff
  Backoff --> Dwell
  Upgrading -->|"第 4 次失败"| Exhausted
  Exhausted -->|"满足断连重连 + 冷却"| SelfHeal
  SelfHeal -->|"仍失败"| Exhausted
  SelfHeal -->|"成功"| Done
  Exhausted -->|"人工触发"| Manual
  Backoff -->|"人工触发"| Manual
  Manual -->|"清零计数并强制进入"| Dwell
```

核心状态机规则与常量定义如下：

| 策略项 | 源码常量 / 规则 | 行为细节 |
| :--- | :--- | :--- |
| **目标版本与跳过语义** | 严格对标 `hubVersion()`（不降级） | 仅 `installMode === 'release'` 自动升级；`source` 标为 **`source_skipped`**，未知安装模式标为 **`unknown_mode`**，节点无升级能力返回 **`not_supported`**。 |
| **稳定窗口（Dwell）** | 首次 `45_000 ms`，重连 `60_000 ms` | Hub 必须先进入 `isHubReady()`；节点在线满窗口且期间未断连才进入下一步。 |
| **忙碌退让** | `DEFAULT_AUTO_UPGRADE_BUSY_POLL_MS = 5_000` | 通过 `describeNodeBusy` 确认无进行中任务才执行重启升级；忙碌期间只轮询等待，**不消耗重试计数**。 |
| **有界连续失败退避** | `MAX_ATTEMPTS = 4`；`60_000 ms` -> `15 * 60_000 ms` | 仅当节点连续保持在线且升级尝试本身失败时递增 `attempts`，按 `1m -> 5m -> 15m` 退避；离线、断连或冷却被取消不扣次数。 |
| **耗尽告警与静默自愈** | `EXHAUSTED_PROBE_COOLDOWN_MS = 60 * 60_000` | 第 4 次失败后以 `nodes:<nodeId>` 发出一次 `warning` 通知并停发定时重试；当节点**先断开再重连**、距耗尽时刻满 1 小时冷却且通过 60s 稳定窗后，自动执行**1 次静默自愈探测**。 |
| **手动即时重试** | `POST /api/nodes/:id/auto-upgrade/retry` / `helmx nodes retry-upgrade` | 清零 `attempts` 与失败状态，以 `{ force: true }` 跳过冷却直接进入稳定与忙碌门控队列。 |
