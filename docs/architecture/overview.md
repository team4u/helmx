# 架构总览与包边界

> **读者、解决的问题与核心速览**
> - **适用读者**：`@helmx/kernel` 微内核开发者、插件作者、Hub/CLI 维护者与前端工程师。
> - **解决的问题**：厘清微内核机制、内置插件策略与组合根之间的代码边界，明确包依赖方向、生命周期与系统诚实性红线，防止编排逻辑或业务耦合回流内核。
> - **核心速览**：
>   - **机制与策略分离**：`@helmx/kernel` 只承担 Pi Durable 会话引擎、EnvFabric 执行环境、PluginHost 扩展宿主与核心安全闭环；工作流、worktree、看板、记忆、规划守卫等全在插件层。
>   - **严格单向依赖**：`@helmx/hub` 作为唯一组合根连接 `@helmx/kernel` 与全部内置插件；内核零依赖插件，前端共享层 `@helmx/plugin-client` 零反向依赖 `@helmx/web`。
>   - **单点声明多端映射**：业务能力通过 `ctx.action` 统一映射到 HTTP、CLI、`run_action` 工具、Workflow 与 Web 五端，停用插件即消除其全部界面与提示词入口。

---

## 1. 核心定位与设计原则

Helmx 是一个极简持久微内核个人助理与多智能体确定性编排系统，工程设计遵循三条核心原则：

1. **第一性原理与极简实现**：先确认问题域与最小抽象，再编写实现；当扩展点变得笨重时优先审视边界划分，而不是在主干叠加特判补丁。
2. **机制与策略分离**：微内核只提供高可靠的通用运行时原语（持久化对话状态机、跨节点抽象、插件宿主与安全校验），所有产品化工作流、协作语义、界面面板与渠道适配都由插件承担，Hub 统一指定必需插件。
3. **单一真源与破坏性契约演进**：配置、路由、Action Schema 与核心状态均以单一规范定义为准，不保留向后兼容层、双写路径或静默降级通道；契约更新时全仓源码与测试同步收敛到最新定义。

---

## 2. 极简微内核：四块边界与零角色枚举

`@helmx/kernel` 将全部内核能力严格收敛在以下四块区域：

| 内核模块 | 核心职责 | 典型实现与产物 |
| :--- | :--- | :--- |
| **Pi Durable 会话引擎** | 单写者状态机、双水位入队控制、`JSONL` 真相存储、可重建 `state.sqlite` 派生索引、FTS5 全文与单条条目检索、断线增量 SSE | [pi-durable.md](./pi-durable.md) |
| **EnvFabric 执行环境** | 统一本地与远端节点的 `ExecutionEnv`、反向 WS 隧道、Join Token、节点在线/排空守卫、目录浏览、文件并发锁与自升级控制面 | [envfabric.md](./envfabric.md) |
| **PluginHost 扩展宿主** | 4 个后端 Hook、`ctx.action` 五端映射、`ctx.kv` 持久键值、`ctx.provide`/`ctx.consume` 能力总线、`ctx.humanChannel`、`ctx.doc`/`ctx.sessionDoc`、10 种 `ctx.ui` 表面、8 个宿主保留插槽与插件 `client.tsx` 静态分发 | [extension-points.md](./extension-points.md) |
| **核心治理与安全闭环** | `human` / `helmx` 前后台分类与后台 GC `*Guarded` 核验、`self_mutation_forbidden` 防自毁自批、Plan Mode 守卫、`AskDoc` CAS 乐观锁、`SecretStash` 出站与流式脱敏 | [ask-doc-channels.md](./ask-doc-channels.md) |

### 显式排除出内核的职责

以下能力**均不属于**微内核职责，必须以外部或内置插件的形式在扩展边界之外实现：

- 工作流 DSL 解析、步骤调度与失败重试（由 `builtin:workflow` 与 `builtin:steps` 插件承担）
- Git worktree 隔离、分支工作区与变更审阅（由 `builtin:worktree` 与 `builtin:changes` 插件承担）
- 多智能体看板、提及路由、记忆注入与只读规划模式（由 `builtin:swarm`、`builtin:mentions`、`builtin:memory`、`builtin:plan` 插件承担）
- 提示词自动标题、临时问、耗时速率统计、上下文回执、模型分层与定时触发器（由 `builtin:title`、`builtin:btw`、`builtin:token-speed`、`builtin:context-receipt`、`builtin:tiers`、`builtin:triggers` 插件承担）

### 零角色枚举约束

内核中**不存在**任何硬编码角色枚举类型或基于固定角色名的分发分支：

- 静态身份配置统一通过 **`profileId`**（Profile 的模型、System Prompt 模板与允许工具/插件范围）表达；
- 运行时协作标识统一通过自由标签 **`tags: string[]`** 与前后台分类标记 **`ownedBy`** 表达；
- 插件通过 Hooks、Capabilities 与宿主插槽按标签与上下文动态挂载策略，而非要求内核感知特定代理身份。

---

## 3. 单向包依赖拓扑

Monorepo 内所有包遵循严格的有向无环依赖（DAG）。生产源码严禁通过相对路径跨包引用，也不允许导入其他包的 `src/` 目录：

```mermaid
flowchart LR
  Protocol["@helmx/protocol (通用契约与 Schema)"]
  EnvIO["@helmx/env-io (跨节点环境原语)"]
  EnvFabric["@helmx/envfabric (EnvFabric 执行环境机制)"]
  Kernel["@helmx/kernel (微内核运行时)"]
  Plugins["@helmx/plugins (内置插件与契约)"]
  UI["@helmx/ui (Quiet Surface 设计原语)"]
  PluginClient["@helmx/plugin-client (插件前端 SDK)"]
  Hub["@helmx/hub (组合根与自升级协调器)"]
  HubHTTP["@helmx/hub-http (HTTP/SSE 传输边界 + node:http 适配与静态托管)"]
  Web["@helmx/web (Web 控制台)"]
  CLI["@helmx/cli (命令行工具)"]
  NodePkg["@helmx/node (远端节点守护进程)"]
  PluginBuild["@helmx/plugin-build (插件构建器)"]
  Platform["@helmx/platform (平台服务默认实现)"]

  Protocol --> EnvIO
  Protocol --> EnvFabric
  EnvIO --> EnvFabric
  EnvFabric --> Kernel
  Protocol --> Kernel
  EnvIO --> Kernel
  Protocol --> Platform
  EnvIO --> Platform
  Protocol --> Plugins
  Protocol --> UI
  Protocol --> PluginClient
  UI --> PluginClient
  Protocol --> PluginBuild
  EnvIO --> PluginBuild
  Protocol --> NodePkg
  EnvIO --> NodePkg

  Kernel --> HubHTTP
  EnvFabric --> HubHTTP
  EnvIO --> HubHTTP
  Protocol --> HubHTTP
  Kernel --> Hub
  Platform --> Hub
  Plugins --> Hub
  HubHTTP --> Hub
  Protocol --> Hub
  PluginBuild --> Hub

  Protocol --> CLI
  PluginClient --> Web
  UI --> Web
  Protocol --> Web
```

各包边界职责如下：

| Workspace 包 | 职责与核心约束 |
| :--- | :--- |
| `@helmx/protocol` | 全仓跨包 DTO、错误码、`UI_SURFACES`、`HOST_SLOT_CATALOG`、`CORE_CLI_COMMAND_PATHS` 与校验器；保持轻量、零运行时重依赖。 |
| `@helmx/env-io` | 本地 Hub 与远端 Node 守护进程共用的文件系统读取（原子写、`FileNotFoundError`/`FileParseError` 安全读、路径键文件锁）、锁式 JSON 配置文件机制（`JsonConfigFile`：读在进程内文件锁下，读改写在同一进程内锁 + 按规范路径的跨进程 `withProcessFileLock` 下先读最新盘面再合并 + 原子写，锁序固定为进程内 → 跨进程，可选 `beforeRename` 守卫在每次 rename 提交前（含重试）同步复核宿主可写性、抛错即不落盘；根必须为对象、损坏显式报错，并按规范路径维护进程级写代际供派生缓存校验）、路径安全校验、命令执行与流压缩原语；并承载内核宿主与插件管理两侧共用的后端 TS 模块钩子（`registerPluginTsRoot`，进程内唯一实例）与预编译 `dist-client/` 读取器。 |
| `@helmx/envfabric` | EnvFabric 纯机制：节点连接注册表（`/ws/node` WS+birpc 网关）、本地/远端 `ExecutionEnv`、作用域环境变量组装、TCP 透传隧道、文件修改串行队列与升级等待器；`createEnvFabric` 只暴露 `execution`（运行时执行端口）与 `control`（受控连接/健康/升级/tunnel/output-sink + `attach(server)` 挂载节点网关）两个结构端口，`registry` 为实现内部（测试经 `@helmx/envfabric/testing` 钩子访问）；仅依赖 `@helmx/protocol` 与 `@helmx/env-io`，不含 NodeManager/HTTP 路由等策略。 |
| `@helmx/kernel` | 微内核引擎：会话运行时、事件总线（`EventHub` / `SessionDocEventHub` 的 seq/epoch、校验与脱敏、快照+订阅/replay/goLive 原子窗口全部留内核，并只经传输中立流端口 `openStream(sink, resume?)` / `openMultiplexStream(sink, subs, { snapshot })`（`packages/kernel/src/runtime/events/event-stream-port.ts`：`EventStreamSink` 接收 `{ name, data: Uint8Array }` 序列化帧，`EventStreamHandle` 暴露 `handshake` / `replay` / `goLive()` / `close()`，不含 `Request`/`Response`/Web Stream）、与传输无关的请求校验（`packages/kernel/src/shared/request-validation.ts`，`core:*` 动作与 HTTP 路由同源）；`config.json` 文件机制归 `@helmx/env-io`，内核装配期把 `JsonConfigFile` 绑定到 `<dataDir>/config.json` 并只经 `ConfigStorePort` / `ModelDefaultsStore` / `PluginPackagesConfigPort` 窄端口交给消费者（内核不持有配置服务类）；通用 `PluginHost` 只保留注册 / 生命周期 / Hook / Capability / Action / Tool / Route / UI / liveTasks 机制，并经 `PluginManagementHost` 端口（`managementHost()`）被外部插件管理驱动；跨节点执行只持消费侧窄端口 `ExecutionTargetPort`（`packages/kernel/src/runtime/execution-ports.ts`）与 `NodeControlPort`，fabric 由必填 `KernelRuntimeOptions.execution` factory 创建且 kernel 绝不 import `createEnvFabric`，节点加入令牌只经平台 `NodeCredentialPort`（内核不生成秘密、不读写 `config.json.nodes`，EnvFabric 的 `authenticate` 端口由 `tokenAuthenticator(port.digestOf)` 显式绑定、缺绑定即 `platform_unavailable`）；`KernelRuntime` 结构满足 `@helmx/hub-http` 的 `CoreRoutesTarget` 等路由端口；**绝不**导入 `@helmx/plugins`、`@helmx/plugin-build`、`@helmx/hub`、`@helmx/hub-http`、`@helmx/web` 或 `@helmx/platform`（平台目录只经内核消费侧窄端口 `packages/kernel/src/platform-ports.ts` 接入，会话运行时仅读取端、禁 service locator，缺失注入即 `platform_unavailable`）。 |
| `@helmx/hub-http` | HTTP/SSE 传输边界：Web 标准 `createHubHandler`（Bearer 门禁、CORS、`503 hub_starting`、核心/插件/产品路由静态分发表、JSON gzip、process-token 授权与 Plan guard 下传）、node:http 监听与 Web Request/Response 适配（`startHub`，默认 3202）、生产静态托管（`createStaticServe`，`webDistDir` 显式校验失败即 `web_dist_invalid`），并在内核暴露 `nodeControl` 时经 `NodeControlPort.attach(server)` 挂载 `/ws/node` 与隧道网关（不触碰 registry）；SSE 传输适配 `sse.ts` 是唯一的帧编码（`event: <name>\ndata: <json>\n\n`）、响应头、空闲 keepalive、`Request.signal` abort / `cancel` 绑定、流字节预算与背压所在，`eventStreamResponse` 以内核 `EventStreamSink` 身份同步打开流、按下游读取进度发送 handshake 和 replay，调用 `goLive()` 后按序排队实时帧（预算经 `HubHandlerOptions.sse` 调整），`?afterSeq`/`?bootId` 的 400 `invalid_input` 查询校验亦在此；只经 `CoreRoutesTarget` 等结构端口与内核公开入口消费内核，零业务状态，依赖 `@helmx/kernel`、`@helmx/envfabric`、`@helmx/env-io` 与 `@helmx/protocol`。 |
| `@helmx/platform` | `~/.helmx` 平台目录服务与单用户账户策略的默认实现（`profiles/`、`templates.json`、`skills/<id>/` 技能包目录（另只读扫描机器级共享根 `~/.agents/skills`）、`providers.json`、`credentials.json`、`config.json.auth` 账户 setup/login/持久 token、`config.json.nodes` 节点加入令牌凭据 `NodeTokenService`（签发 `nodeId:secret`、只持久化 sha256 摘要、锁内单节点增删 / 轮换并管理明文脱敏生命周期），并派生模型目录数据源 `modelSource`）；仅依赖 `@helmx/protocol` + `@helmx/env-io`，以 `createPlatform(host)` 工厂交给组合根注入 `KernelRuntimeOptions.platform`，结构对接在 Hub 处类型检查。 |
| `@helmx/plugins` | 内置插件源码及插件间共享能力契约（[contracts.ts](../../packages/plugins/src/contracts.ts)），清单与分组以 [../plugins/overview.md](../plugins/overview.md) 总览表为唯一真源；仅通过 `@helmx/protocol` 接口与宿主通信。 | |
| `@helmx/hub` | 唯一组合根；装配内核实例（注入 `createPlatform` / `createEnvFabric` / `createPluginManagement` 三默认实现，均可覆盖；每 Hub 恰一份 EnvFabric，同一 `control` 端口同时供内核与 `startHub` 节点网关使用），并以 `installCliBinDir` 注入 `helmx` CLI 包装器安装端口 `KernelRuntimeOptions.cliBin`（`<dataDir>/bin` 布局、`HELMX_CLI_ENTRY`/仓库入口解析与各平台 shim 格式均为 Hub 产品策略，kernel 只持 `CliBinDirectoryPort` 并消费返回目录前置到本机受管 `PATH`）、挂载默认内置插件列表，经 `@helmx/hub-http` 的 `startHub` 监听端口，并驱动全量插件激活与 `NodeAutoUpgradeCoordinator`。 |
| `@helmx/ui` | `tokens.css` 与 Radix UI 封装原语（导出 `Screen`、`ScreenToolbar`、`ModalDialog`、`ZoomPanStage` 等；`ScreenFrame` 仅供宿主使用，不向插件导出），实现零业务依赖。 |
| `@helmx/plugin-client` | 插件前端入口 `client.tsx` 的唯一运行时 SDK（导出 `usePluginContext`、`usePluginDoc`、`useTimelineToolCalls`、`ModelPickerControl`、`MarkdownView`、`PluginSlot` 等）；**禁止**反向依赖 `@helmx/web`。 |
| `@helmx/web` / `@helmx/cli` | 分别承接前端工作台渲染与终端命令交互；其中 `@helmx/web` 通过 `window.__HELMX_SHARED__` 向异步加载的插件包暴露共享模块。 |
| `@helmx/node` / `@helmx/plugin-build` / `@helmx/test-kit` | 分别为远端执行节点代理、`client.tsx` 外部打包器 + 外部插件管理默认实现（`createPluginManagement`：`installed-plugins` 扫描 / doctor / 热重载 / 受管包事务，仅依赖 `@helmx/protocol` 端口与 `@helmx/env-io`，零内核反向依赖）与仅用于测试的 `@helmx/test-kit` 基座。 |

### 3.1 平台服务端口（Platform Ports）

内核按消费者定义窄端口（[`packages/kernel/src/platform-ports.ts`](../../packages/kernel/src/platform-ports.ts)，结构化类型，由 `@helmx/platform` 实现结构满足，Hub 组合根处做类型对接）；会话运行时只看到读取端，绝不实例化平台服务类，也不暴露运行时级 service locator：

| 端口 | 消费方（内核） | 当前实现 |
| :--- | :--- | :--- |
| `ProfileReader`（get/getSystem/ensureDefault/mutationEpoch/invalidateCache）| `ConversationProfileService` 继承链、`TurnContextAssembler`、`ScopedSkillService`、`toolDeps.restrictToCwdOf`、`runtime.start` 启动对齐 | `@helmx/platform` ProfileService |
| `SkillReader` / `ManagedSkillStore` | `ScopedSkillService`、`load_skill`、`bootstrapCoreSkills`、`runtime.ensurePluginSkill` | `@helmx/platform` SkillService（`skills/<id>/` + 只读 `~/.agents/skills`；负责真实路径校验、原子写入与受管技能保护。`ScopedSkillService` 合并 Hub、目标节点和继承的项目技能，按托管、项目、执行节点、Hub 全局的顺序选出同一技能包，并提供目录、正文和伴生资源。远端技能正文与参考文件通过节点有界读取 RPC 校验路径和打开的文件句柄） |
| `ModelSource`（listProviderConfigs/getProviderConfig/listApiKeys）| 启动期 API Key 预热、`ModelRegistry` 目录重建、运行时 Provider 冲突检查；Harness 热切换、tier 解析、provider in-flight 与会话对齐留内核 | `@helmx/platform` `createPlatform().modelSource`（ProviderService + CredentialService 派生） |
| `ModelDefaultsStore`（get/updateBy）/ `ConfigStorePort`（get/update/updateBy/invalidateCache）| `ModelRegistry` 读写 `config.json` 模型默认值；`HelmxPluginConfigStore`、插件管理上下文（`PluginPackagesConfigPort`）与 `AssetReloader` 共用同一文件 | `@helmx/env-io` `JsonConfigFile`：内核装配时绑定 `<dataDir>/config.json`（文件锁、原子写、写代际均为 env-io 机制，内核不再持有配置服务类），消费者只看窄端口 |
| `AccountPort`（status/setup/login/verifyToken） | `core:auth.status`、公开 `auth.status` / `auth.setup` / `auth.login` 路由与 HTTP Bearer 网关的账户令牌校验（仅持久化账户 token；缺失绑定显式 `501 platform_unavailable`，内核不自建账户服务） | `@helmx/platform` AccountService：与内核各写者共用 `@helmx/env-io` `JsonConfigFile` 的 `config.json` 读改写（跨进程锁内读最新盘面，setup 唯一性与加 token 判定在线性化点内完成，外部字段浅合并保留），账户读快照直接按该机制的写代际校验，无需运行时额外订阅；写守卫入口快检 + `updateBy` 的 `beforeRename` 终检 |
| `NodeCredentialPort`（load/has/digestOf/nodeIds/assertIssuableNodeId/issueToken/bindDigest/removeToken/dispose）| `NodeManager` 节点控制面（`issueNodeToken` / `removeNode` / `listNodes` / 升级 `hasNode`）与 EnvFabric `authenticate`（`tokenAuthenticator(digestOf)`，fail-closed）；签发 / 移除的提交钩子在串行临界区内运行，使令牌轮换与断连原子 | `@helmx/platform` `NodeTokenService`：经 env-io `JsonConfigFile` 的 `get` / 锁内 `updateBy`，只对指定 nodeId 在锁内最新盘面 `config.json.nodes`（nodeId -> sha256(token)）上增删 / 轮换，保留其他节点摘要与全部根字段（绝不以本机镜像整体替换），损坏显式 `config_corrupt`，最终提交守卫经 `updateBy` 的 `beforeRename`（rename 前同步最后一检，否决即零提交）；设备侧准备身份时，`core:nodes.issue` 只接收令牌摘要。Hub 侧签发时，明文只返回一次并经宿主 `addRedaction` 端口注册到内核 SecretStash，轮换 / 移除 / dispose 时释放。与账户 token（`config.json.auth`）和 `ProcessTokenAuthority` 是互不相干的凭据域 |
| `StorageEncryptionPort`（seal/open） | 插件宿主的加密私有会话文档 | `@helmx/platform` 管理主密钥与 AES-256-GCM。与模型 API Key、插件机密共用密钥管理，认证数据按存储用途绑定。 |
| `ProcessTokenIssuer` / `ProcessTokenAuthority` | 内核自有子进程令牌签发与校验（内存认证机制；HTTP Bearer 网关先经它分类托管进程 token，再经 `AccountPort` 校验账户 token，两者不混用、托管格式失败不回退） | 内核 `shared/process-token-authority.ts` |
| `ProfileCatalogPort` / `TemplateStorePort` / `SkillStorePort` / `ProviderCatalogPort` / `ProviderKeyStore` / `PluginSecretStore` | 仍由内核托管、待迁往 Hub 注册的适配器：`core:profiles.*`、`core:templates.*`、`core:skills.*`（自建技能保存/删除）、`/api/skills*`、`/api/profiles*`、`/api/templates*`、`/api/providers*`、`/api/credentials*`、插件宿主 `ctx.host.secrets`、`HelmxPluginConfigStore` 密钥面 | `@helmx/platform` 对应服务 |

组合根通过 `KernelRuntime.open({ platform: createPlatform, externalSkillRoots })` 注入工厂；内核在启动期以自身的 `dataDir`、解析后的机器级共享技能根（`externalSkillRoots ?? []`，`~/.agents/skills` 默认由 Hub 注入）、事件总线 `publish`、可写性守卫与秘密脱敏注册（`addRedaction`，绑定到内核 SecretStash）调用一次工厂，并在装配时把各端口交给具体消费者（`KernelRuntime` 不暴露 `platform` 聚合）。平台服务发布的 `profile.changed` / `templates.changed` 经内核 `EventHub` 单点投递；所有平台写入口（目录增删、Provider Key、插件密钥、账户 setup/login、节点令牌写入、默认 Profile 引导、受管/自建技能同步）统一经平台 `WriteGuard` 在原子写前复核内核可写性。未注入工厂时启动显式失败（`501 platform_unavailable`），不存在内核自建的回退实现。

---

## 4. 组合根 `createHelmx()` 与内置插件生态

仅 [Hub 组合根](../../packages/hub/src/app.ts)可在注册内置插件时指定 `required`。目前只有 [Projects](../plugins/projects.md) 必需。清单、外部安装包和用户配置均不能改变该标记。宿主拒绝停用、强制停用或卸载必需插件，正常关闭仍统一释放资源。其他插件可按需启停，见[插件总览](../plugins/overview.md)。

### 运行时边界

Helmx 1.0 按单管理员、单租户运行。同一个 Node.js 进程可以用不同的 `dataDir` 创建多个完整实例。资源、会话和插件标识在所属实例内解析。每个实例拥有自己的授权上下文、插件注册表、事件中心、节点连接和进程令牌签发器。插件工厂可以复用声明，运行中的订阅、定时器和连接池由各自实例释放。

- HTTP 监听成功后一次发布 URL 与绑定信息，关闭入口时撤销本次发布。嵌入式宿主可以显式提供 `hubUrl`。没有发布地址时，本地进程和插件都拿不到回连地址。远端仅使用节点上报的地址。
- 关闭运行时会结束事件订阅、清空回放并拒绝新订阅。单条会话删除或插件停用只关闭相应的会话文档订阅。生命周期对账要求完整的会话清单，权限不足时中断对账，防止把不可见的会话当作已删除。
- 进程内的可信插件、系统环境、机器级技能根、文件和端口仍可共享。相同数据目录受单写者约束。需要隔离不可信代码时，应使用独立进程与操作系统权限。

[双实例集成测试](../../packages/hub/test/runtime-isolation.integration.test.ts)在两个实例中启用全部内置插件，验证一个实例关闭并重启时，另一个实例仍能完成在途回合并继续投递事件。

### 角色、项目与会话

- Profile 是平台服务。内核通过 `ProfileReader` 读取身份、提示词及能力限制。角色资源仅含文件和引用。`restrictToCwd` 以会话实际节点与目录为准。
- 宿主接收通用 `ConversationInit` 的 `scope?: { pluginId: string, id: string }` 和 `workspaceId?: string`。`workspaceId` 与显式 `nodeId`、`cwd` 互斥。Projects 解析项目、默认角色和工作区。内核不硬编码插件 ID 或默认项目。
- 各入口共用服务端初始化流程。Projects 先建立默认项目「个人空间」（`personal`），再登记首次会话 `#1`，已有墓碑时不重建。恢复任务前完成中断的项目删除并校验已有会话归属。必需插件缺失、初始化失败或归属无效时，Hub 报出插件、阶段和原因，停止启动。
- 每个顶层会话恰属一个项目。根会话的持久 `sessionDoc` 是归属的唯一真源。子会话沿执行父链读取归属，侧栏、搜索与活动统计据此派生。顶层分叉按提交时来源根的项目单独登记，保留 `forkedFrom`，之后可分别移动。项目归属与 `ownedBy` 各自独立。

### 启动阶段与停用保障
1. **三阶段确定性激活**：
   - 先按插件声明的硬依赖拓扑排序，顺序执行全体的 `prepare(ctx)` 完成动作、能力与工具声明；
   - 拓扑全体 `prepare()` 完成后，按同样顺序执行全部 `start()`；
   - 最后依据 `reconcileAfter` 软依赖顺序执行各插件 `reconcile()`，使中断的任务、受管工作树或监听通道在服务就绪后按确定顺序恢复。
2. **停用即净身**：停用或卸载插件后，其贡献的工具、Action、CLI 入口、受管技能、Hook 与全部前端 `ctx.ui` 渲染即时消失，不会在系统提示词或配置菜单中留下残留提示词。
3. **停用与热重载防护**：
   - **硬阻断（`409 plugin_has_live_tasks`）**：插件存在未结单的 `liveTasks`（如在途异步后台任务或未读取完的流式动态路由响应）时，禁止停用或热重载，且不可通过 `--force` 强行跳过；
   - **软阻断（`409 plugin_in_use`）**：插件仍持有受管会话（`manageConversation`）或被其他活跃插件依赖时默认拒绝停用，仅在显式携带 `--force` 时强制接管并释放。

---

## 5. 统一能力映射与接口一致性

资源操作沿用 Action 注册表。提供方解析 `ResourceRef` 归属链，内核通过 `ResourceAccessPort` 复核当前主体和上游委托。`createPlatform` 提供[个人授权策略](../guides/resource-access.md)。稳定调用绑定版本和指纹，Workflow 将执行回执与结果读取分开。已接入入口、快照与限制见[第三阶段实施报告](resource-implementation.md)。

插件与内核遵循"一处声明、多端同步投影"的契约原则，避免各端各自维护一套重复参数定义：

```mermaid
flowchart TB
  ActionDef["ctx.action (id + inputSchema + outputSchema)"]
  HTTP["HTTP (/api/actions/:pluginId/:action)"]
  CLI["CLI (helmx &lt;plugin&gt; &lt;action&gt; --json)"]
  Tool["Agent 工具 (run_action)"]
  WF["Workflow 运行时 (callAction)"]
  Web["Web 客户端 (callAction)"]

  ActionDef --> HTTP
  ActionDef --> CLI
  ActionDef --> Tool
  ActionDef --> WF
  ActionDef --> Web
```

- **核心操作与 CLI 双向锁定**：内核HTTP路由、CLI命令组（`packages/cli/src/commands/`）与 `@helmx/protocol` 中的 `CORE_CLI_COMMAND_PATHS` 及内核内置 `helmx-cli` 技能文档保持一致性校验，CLI 所有核心查询与变更命令均提供 `--json` 机器可读输出与 `--current` 当前会话推断。
- **插件业务能力发现**：模型侧通过 `run_action` 配合 `discover: true` 检索当前已激活插件的公开动作，通过 `describe: true` 查看完整 JSON Schema，再发起受权调用；受 `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` 约束时（如处于 `builtin:plan` 只读规划态），非幂等动作调用将被拦截。

### 会话摘要、查询与订阅

- **按 ID 读取**。已知会话使用 `conversations.list` 的 `conversationIds` 和 `withWatermark`。Web 宿主合并同一批订阅，最后一个订阅释放后回收按需摘要。读取失败或工作集未命中时保留标签页和草稿。只有明确删除事件、完整快照缺失，或同一 `bootId` 下水位不早于待核对快照的完整按 ID 响应，才能确认删除。
- **时间语义**。`touchedAt` 初始取自身创建时间 `createdAt`，此后跟踪进入历史的人类输入和面向用户的正式答复。内部通信、运行步骤和审批不改变交流时间。`updatedAt` 保留技术更新时间语义，`conversations.list` 默认排序和助手快捷入口继续使用它。
- **按条件查询**。`conversations.query` 在索引上计算分组、计数和顺序，按页生成卡片。总览、侧栏和关联卡片在同一状态和置顶层级内，按 `touchedAt`、`createdAt`、`id` 依次降序排列。`recentIdle` 和工作集最近候选沿用此顺序。侧栏只匹配根会话，总览搜索可返回子会话和祖先路径。`rowsRevision` 约束整次查询的排序和成员，`metadataRevision` 约束目录续读，`projectionRevision` 标识组内卡片内容。宿主负责版本校验和锚点恢复。各视图独立管理浏览位置，只共享同时进行的普通读取。
- **订阅变化**。SSE 用 `bootId` 和 `seq` 排序与恢复，稀疏快照只提供实时工作集。历史查询的缓存按相关数据变化失效，无关事件不会使归档索引失效。服务端插件按需通过 `ctx.host.visitConversations` 扫描索引，遇到所需记录即可停止。

批选独立保存已确认根会话及写入条件。`selectionOnly` 沿用卡片顺序，只有直接命中的顶层会话带可选根数据。确认后每次写入都独立复核目录，服务端按操作校验 `expectedStateSeq`、`expectedSubtrees` 和 `expectedScope`。浏览窗口回收卡片时保留位置、估算高度和键盘导航所需的禁选状态。

---

## 6. 系统诚实性与安全边界

微内核与 Hub 在入口处强制实施以下不变量，任何插件或客户端均不可绕过：

1. **边界强校验与零静默降级**：所有 HTTP、RPC 与工具入参都在入口经过 Schema 严格校验；当目标节点离线（`409 node_offline`）、处于排空拒新态（`node_draining`）或能力不支持时，系统必须返回带诊断上下文的明确错误，**绝不悄悄回退到本机执行或编造 mock 结果**。
2. **全平权协作与诚实边界（`ownedBy: 'human' | 'helmx'`）**：
   - `ownedBy: 'human' | 'helmx'` 仅承担 Web 前后台降噪分类与内部后台 GC 例程（`triggers` / `workflow` / `swarm` / `spawn` 等 `*Guarded` 端口）的防误删核验，**不构成 Agent 与人类之间的通信或写权限墙**；
   - Agent（`run_action`）、`process` Token（`helmx` CLI / HTTP）与插件（内置与外部）均可自由操作 `human` 与 `helmx` 会话、宿主治理接口及跨会话 `asks.answer` / `asks.cancel`，人类亦可在 Web 端无缝介入任意 `helmx` / 子代理会话；`conversations.fork` 创建顶层会话（`parentConversationId: undefined`）并暴露只读 `forkedFrom`（`ConversationForkSource`）分叉血缘（`core:conversations.fork` / `ctx.host` / `process` Token 缺省继承源会话 `ownedBy`，人类 HTTP 缺省 `'human'`，均支持显式传入 `ownedBy`）；
   - **内核强制的真实边界**：① 来源诚实——Agent / `process` Token 的 `send` 锁定 `origin: 'agent'`，外部人类聊天终端经 `ctx.humanChannel(spec)` 投递 `origin: 'human'` 并由宿主盖章不可伪造的 `input.channel`；② 防自毁自批——`run_action` 与 HTTP `process` Token 对当前自身会话的破坏性操作（`continue`/`abort`/`reset`/`delete`/`bulk_delete`）与自批自身 `AskDoc`（`asks.answer`）一律返回 **`409 self_mutation_forbidden`**；③ 只读 Plan Mode 守卫（`CONVERSATION_ACTION_GUARD_CAPABILITY_ID`）照常拦截非幂等写动作；④ `credentials.*` 保持 `action: false` 防止明文密钥进入 LLM 工具上下文。
3. **CAS 乐观锁与凭据边界**：`AskDoc` 审批携带会话 `expectedStateSeq` 执行 CAS 提交，会话状态序号越过挂起卡的有效水位后，迟到答复返回 `409 ask_state_conflict`，原请求结算为 `superseded`；`SecretStash` 保证已登记凭据与受管令牌不落盘、不进入模型上下文、SSE 流与插件 HTTP 响应体。

---

## 延伸阅读

- 会话引擎与存储机制：[pi-durable.md](./pi-durable.md)
- 跨节点执行与自升级状态机：[envfabric.md](./envfabric.md)
- 扩展点、宿主插槽与能力契约：[extension-points.md](./extension-points.md)
- 人机交互门控与渠道接入：[ask-doc-channels.md](./ask-doc-channels.md)
- 内置插件总览与开发指南：[../plugins/overview.md](../plugins/overview.md) / [../plugins/plugin-development.md](../plugins/plugin-development.md)
