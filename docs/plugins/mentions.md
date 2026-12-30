# 提及与引用（`builtin:mentions`）

`builtin:mentions` 在输入框提供统一的 `@` 结构化引用补全（角色 `role-mentions`、工作区文件 `workspace-files`、当前会话产物 `artifact-mentions` 与引用会话 `conversation-at-mentions`），注册 `helmx.context-resolver` 解析角色（`profile:<id>`）与当前会话谱系内的产物（`artifact:<id>`）上下文引用，并在当前回合具备派工能力时向模型注入可协作的角色目录（`<available_profiles>`），让主对话统一通过结构化胶囊卡片引用协作角色、工作区文件、当前会话产物或跨会话轻量指针。

## 为什么好用 / 适用场景

- **不必记住一长串 Profile ID，统一胶囊卡片交互**：输入 `@` 立即弹出候选列表，附带角色简介，回车即挂载 `profile:<id>` 结构化引用胶囊（点击可分屏查看目标角色，正文不残留纯文本）；发送时由插件校验角色存活与托管插件状态并向模型注入明确协作规约，避免模型忽略点名或冒充目标角色自答。
- **随手 `@` 引用工作区文件与当前会话产物**：同一 `@` 补全菜单同时提供当前会话工作区的文件补全（跨本地、Windows 与远端节点生效，不依赖宿主机安装 `rg`）以及当前会话产物补全（自动脱敏文件名、绝不暴露服务器磁盘路径），选中后附带结构化上下文引用并在发送时由内核安全读取与注入。
- **统一在 `@` 分组内引用会话**：在 `@` 下提供「引用会话」分组（不再抢占 `#` 触发符，避免编写 Markdown 标题或 Issue 编号时误触发），选中后附带 `core:conversation` 轻量指针。
- **引用项目**。`@` 菜单提供[项目](projects.md)分组。选择项目只提供查阅线索，不改变归属、切换目录或授权执行。
- **只在真正能派工时提示模型**：如果当前处于只读 `/plan` 模式、或已达到子代理深度限制而没有可用的派工工具，本插件会自动剥离候选目录，避免模型产生"看得到却派不动"的幻觉。
- **与记忆和通用角色底座正交**：本插件不读写 `MEMORY.md`，也不改动内核提供的 `SYSTEM.md`、`AGENTS.md` 或 `load_skill` 机制。

## 资源授权

补全按[当前读取者的权限](../guides/resource-access.md)筛选。会话候选使用宿主可见目录。角色候选和 `<available_profiles>` 在读取 `SYSTEM.md` 前及返回前，按实际角色 ID 核验 `core:profiles / profile` 的 `read`。工作区补全即使命中缓存，也要核验会话归属、节点、工作区根及各文件。产物补全沿用所属会话的读取权。

发送引用和重读保存的资料时，解析器同时核验原调用者与接收会话 Agent。角色引用校验实际角色，产物引用沿存活的父会话和分叉谱系核对来源，并要求来源会话可读。交付和输入提交前重新检查，权限不足返回 `403 resource_forbidden`。无解析会话的资料目录也按实际来源过滤。

## 快速上手

### 1. 在输入框中点名协作

1. 确保至少存在两个可用的角色（例如默认的 `assistant` 与自定义的 `reviewer`），且当前会话未禁用派工工具（如 `subagent`、`SubagentWorkflow` 或 `swarm_dispatch_worker`）。
2. 在主输入框输入 `@`（可继续输入 ID、名称或简介关键词过滤），从「角色」分组选择目标角色，输入框顶栏自动挂载 `@reviewer` 结构化引用胶囊（不污染正文），随后输入任务要求：

```text
请用只读视角审查当前分支的并发安全边界，重点检查文件锁与超时取消路径。
```

3. 系统会在发送时解析 `profile:reviewer` 引用并注入目标角色元数据与明确委派规约（同时按当前可用派工工具注入 `<available_profiles>` 目录），点名只指定角色。单次分析可用 `subagent`，固定流程内的代理步骤用 `SubagentWorkflow`，二者使用 `agentType`。持续协同用 `swarm_dispatch_worker`，独立委托新建会话用 `collaboration_send`，二者使用 `profileId`。已有会话按编号选择，沿用该会话角色。提问不授权正式委托。

### 2. 在输入框中 `@` 引用工作区文件

1. 在已有会话或已选执行环境的待命页中，输入 `@` 并键入文件名或路径片段（支持空格分词与大小写无关匹配，例如 `@mentions ts` 或 `@readme`）。
2. 从「工作区文件」分组选择目标文件，输入框会自动附带指向 `core:workspace` 的上下文引用徽章（不污染正文），发送时由内核按会话 `(nodeId, cwd)` 安全读取并注入模型上下文。

### 3. CLI 查询可点名角色与工作区文件

```bash
# 按当前会话所属角色查询可 @ 点名的协作者
helmx mentions list_mentionable --current --json

# 在无会话上下文时显式指定角色或过滤词
helmx mentions list_mentionable --profile-id assistant --query review --json

# 按当前会话工作区查询可 @ 引用的文件
helmx mentions list_workspace_files --current --query mentions --json

# 按当前会话查询可 @ 引用的产物
helmx mentions list_artifacts --current --json

# 在无会话上下文时显式指定会话
helmx mentions list_workspace_files --conversation-id 1 --query README --json
helmx mentions list_artifacts --conversation-id 1 --query report --json
```

## 核心能力与工作机制

### 1. `before_turn` 协作目录注入（`priority: -100`）

- **低优先级对齐工具裁剪**：钩子以 `priority: -100` 运行（低于默认优先级 `0`），确保先等待 `/plan` 只读守卫或深度限制守卫完成工具裁剪，再读取真实留存的 `turn.tools`。
- **动态消费派工能力**：通过 `ctx.consume('helmx.dispatch-tools')` 收集活跃插件声明的工具名，与当前回合保留的 `turn.tools` 取交集。提供方在 `roleTargets` 中按工具名声明角色参数 `parameter` 和用途 `purpose`，目录与点名引用共用。未声明时只列工具名。
- **剥离与条件注入**：每回合先剥离历史残留的 `mentions.catalog` 段落；若本回合无任何可用派工工具或无合规候选角色，则不再注入。
- **候选过滤（`isCollaborationCandidate`）**：
  - 自动排除当前会话自身所在的 `profileId`；
  - 调用 `isProfileOwnerActive` 过滤掉所属插件当前未启用的托管角色（`core:*` 托管角色如 `assistant` 恒定活跃）。
- **摘要提取（`extractSystemSummary`）**：读取候选角色 `SYSTEM.md` 的首段自然段（自动跳过 YAML frontmatter、标题、列表、代码块与 HTML/表格行，截断至 `100` 码点）拼入 `<available_profiles>`。若 `SYSTEM.md` 不存在（`not_found`），仅省略该角色的 `summary`，绝不编造简介；其他 IO/权限错误如实上抛。
- **显式上下文隔离提示**：注入文本中会明确告知模型：`@<id>` 仅是文本协作约定（引用或代码中的 `@` 不构成自动派工），委派时不会自动继承对方 `SYSTEM.md`/`MEMORY.md` 全文或本会话全部历史，跨 `nodeId`/`cwd` 也没有自动文件同步。

### 2. 输入框 `@` 角色补全与 `profile:<id>` 上下文解析（`role-mentions`，`priority: 100`）

通过 `ctx.ui.composerCompleter` 注册触发字符为 `@`、优先级 `100` 的补全源 `role-mentions`，数据源绑定到本插件幂等动作 `list_mentionable`。当用户在输入框键入 `@` 后，按 `id`、`name` 与 `summary` 模糊匹配（兼容剥离前导 `@`）返回候选条目，每条返回 `insertText: ''`、`icon: 'bot'` 与结构化 `reference: { provider: 'builtin:mentions', kind: 'profile', id: 'profile:<id>', label, hint, icon: 'bot', target: 'agent:<id>' }`。发送时由本插件注册的 `HELMX_CONTEXT_RESOLVER_CAPABILITY_ID` 解析 `profile:<id>`：

- **实体存活与托管插件校验**：严格校验 `profile:<id>` 语法（非法报 `400 validation_error`），不存在报 `404 not_found`，所属托管插件停用报 `409 plugin_disabled`，绝不静默忽略；
- **脱敏元数据与防随机发挥规约**：按 `SecretStash` 脱敏并有界截断角色信息与 `SYSTEM.md` 摘要，向模型明确标注这是用户经 `@` 菜单显式选中的协作目标，要求在具备派工工具的回合通过对应工具委派而非冒充自答，在无派工工具回合（如 `/plan` 或子代理深度上限）诚实说明限制、严禁伪造派工结果。

### 3. 输入框 `@` 工作区文件补全（`workspace-files`，`priority: 60`）

通过 `ctx.ui.composerCompleter` 注册触发字符为 `@`、优先级 `60` 的补全源 `workspace-files`，数据源绑定到本插件幂等动作 `list_workspace_files`：

- **统一单次 RPC 树快照遍历与远端诚实性**：目标 `(nodeId, cwd)` 经共享底座 `ctx.host.scanNodeTree` 扫描（本地走 `@helmx/env-io` 有界目录树扫描，远端节点通过 `envScanTree` 单次 RPC 完成整棵目录快照，不支持该能力的远端节点经脱敏错误边界显式返回 `501 node_capability_unsupported`，不再降级至 `listDir`；上限 `2500` 个文件，单工作区约 `3s` 短期内存缓存）；远端节点离线时 `0ms` 快速返回 `409 node_offline`，绝不静默回退本机。
- **严格目录忽略**：自动跳过所有以 `.` 开头的隐藏目录以及 `.git`、`node_modules`、`dist`、`build`、`target`、`vendor`、`__pycache__`、`.next`、`coverage`、`.turbo`、`.helmx-worktrees`，不递归符号链接目录。
- **跨平台路径与排序**：所有相对路径统一规范为 POSIX `/`；空查询返回最多 `30` 条（优先根目录与浅层文档及源码文件）；非空查询按空格分词进行大小写无关匹配，按「文件名精确/前缀命中 > 文件名子串命中 > 路径命中」排序，返回最多 `30` 条。
- **结构化上下文引用输出**：每条候选返回 `insertText: ''`、`label: basename(relPath)`、`hint: relPath`、`icon`（`.md`/`.mdx`/`.txt`/`.rst` 为 `file-text`，其余为 `file-code`）以及 `reference: { ...workspaceFileRef(conversation, relPath), label, hint, icon }`。`core:workspace` 的 `file` 身份绑定原始节点、规范工作目录摘要和相对路径。文件名中的 `#L` 按字面处理。预览、拖放和发送沿用该绑定，切换节点或工作树后需重新选择。行片另存 `range` 和 `expectedRevision`，内容变化时拒绝发送。

### 4. 输入框 `@` 会话引用补全（`conversation-at-mentions`）

通过 `ctx.ui.composerCompleter` 注册触发字符为 `@`（`conversation-at-mentions`，优先级 `40`）的会话补全源，绑定幂等动作 `list_conversations`（查询词自动剥离前导 `@` 与 `#`）。输入 `@` 进入「引用会话」分组或直接输入关键词过滤近期会话（自动排除当前会话自身），选中后附带 `provider: 'core:conversation'` 的结构化上下文引用徽章；发送时由内核解析为轻量元数据指针与产物清单摘要，并引导模型通过 `core:conversations.get`、`core:conversations.grep`、`core:conversations.entry` 与 `core:conversations.artifacts_list` 按需精准回读，绝不直接整段塞入历史记录。

### 5. 输入框 `@` 当前会话产物补全与 `helmx.context-resolver` 解析（`artifact-mentions`）

通过 `ctx.ui.composerCompleter` 注册触发字符为 `@`、优先级 `50` 的补全源 `artifact-mentions`，数据源绑定到幂等公开动作 `list_artifacts`，并注册 `HELMX_CONTEXT_RESOLVER_CAPABILITY_ID`（`provider: 'builtin:mentions'`）解析 `kind: 'artifact'`、`id: '<conversationId>/<artifactId>'` 的引用。行片使用独立的 `range` 字段，导航地址为 `artifact:<id>`：

- **严格当前会话来源与谱系校验**：`list_artifacts` 仅列出当前会话自身真实所属产物（服务端上下文 `context.conversationId` 优先，待命 `profileId` 返回空列表）；`resolve` 基于 `ctx.host.getConversation(conversation.id)` 沿真实且仍存活的 `parentConversationId` / `forkedFrom`（32 跳防环，自动跳过已删除祖先）校验产物归属，绝不扫描无关会话，作用域外或已删除来源统一返回不泄漏存在性的 `404 not_found`（绝不跨会话读取字节），非法或越界行号引用报 `400 validation_error`（末行超出时向下钳制并在提示中注明）。
- **受限文本读取与脱敏**：文本及未知流产物仅在 `1 MiB`（`1048576` 字节）读入上限内读取——先拦截登记尺寸超限的产物，再通过 `ctx.host.readArtifact(..., { maxBytes: 1048576 })` 在同一授权链路与已打开文件句柄上校验 `fstat` 实际大小并做定长探针读取（`maxBytes + 1`），若实际文件大于限额或并发追加超出上限，文件服务直接抛 `413 artifact_too_large` 并由插件降级为超限摘要（文本引导 `read_artifact` 分页/检索，非文本如 `application/octet-stream` 引导 Web 预览/CLI 拉取；I/O 与缺失/越权错误照常上抛，绝不缓冲无界大文件）；经 `ctx.host.redact` 脱敏并在单条 `24 KiB` / 总计 `64 KiB` 预算内按 UTF-8 码点安全截断，绝不暴露服务器磁盘 `metadata.path`；当剩余全局预算收紧时，二进制与超限摘要同样收缩到 `maxBytes` 内并保留 `readMoreHint`。
- **二进制与不可解码内容诚实报告**：明确二进制 MIME（如图片、PDF、压缩包）或包含 NUL / 非法 UTF-8 / 二进制魔数的 `application/octet-stream` 产物绝不强行解码，如实输出元数据（名称、ID、类型、MIME 与字节大小）、Web 预览链接（`[name](artifact:<id>)`，对应 `target: 'artifact:<id>'`）与 CLI 拉取指令（`helmx artifacts get <id> --output ...`）。
- **`list_conversations` 脱敏过滤**：会话标题、所属角色与标签在匹配 `query` 及返回 `label` / `hint` 前均经过 `ctx.host.redact` 脱敏，避免通过补全列表或关键词查询探测已登记凭据。

## 动作、工具与 CLI 速查

本插件不注册模型工具，注册 4 个公开幂等 `ctx.action`（`visibility: 'public'`，`exposeToPrompt: false`，`idempotent: true`）：

| 动作 | CLI 命令 | 参数与解析规则 |
| :--- | :--- | :--- |
| `list_mentionable` | `helmx mentions list_mentionable` | 参数：`{ query?, conversationId?, profileId? }`。目标角色解析优先级：调用上下文 `context.conversationId`（Web 会话内自动携带，服务端会话角色唯一生效）> 显式 `input.conversationId` > 显式 `input.profileId`（用于待命草稿态或 CLI）；三者皆缺报 `400 validation_error`，目标 Profile 不存在报 `404 not_found` |
| `list_workspace_files` | `helmx mentions list_workspace_files` | 读取当前会话或指定 `conversationId` 的实际工作区。角色本身不提供目录。远端节点离线报 `409 node_offline`，不支持 `envScanTree` 时报 `501 node_capability_unsupported` |
| `list_conversations` | `helmx mentions list_conversations` | 参数：`{ query?, conversationId?, limit? }`。按最近更新时间列出可 `@` 引用的其他会话（兼容剥离前导 `@` / `#`，自动排除 `context.conversationId` / `input.conversationId` 自身；标题、角色与标签在检索前及输出时均经 `SecretStash` 脱敏），返回 `core:conversation` 结构化上下文引用条目 |
| `list_artifacts` | `helmx mentions list_artifacts` | 参数：`{ query?, conversationId?, profileId?, limit? }`。仅列出当前会话（`context.conversationId` > 显式 `input.conversationId`）真实所属产物（按 `createdAt` 倒序，支持空格分词与前导 `@` 剥离，名称经 `SecretStash` 脱敏且不暴露磁盘路径）；待命 `profileId` 校验存在后返回 `{ items: [] }`；三者皆缺报 `400 validation_error`，不存在报 `404 not_found` |

## 配置、数据边界与停用语义

- **无持久状态与配置**：本插件不声明 `ctx.configSchema`，不持有 `ctx.doc` 或 `ctx.kv` 数据。候选角色目录与 `SYSTEM.md` 摘要实时计算，工作区文件扫描结果仅在插件活跃周期内做约 `3s` 的短期内存缓存。
- **停用语义**：默认启用、可随时停用（不声明 `liveTasks` 与 `inUse`）。停用后 `@` 全部补全源（`role-mentions`、`workspace-files`、`artifact-mentions`、`conversation-at-mentions`）、4 个动作及对应 CLI 命令、`helmx.context-resolver` 解析能力与 `mentions.catalog` 提示段落即时消失，不留幻影提示词；内核角色配置与 `load_skill` 工具不受影响。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 插件入口（Hook / Action / `@` 补全与 Resolver 注册） | `packages/plugins/src/mentions.ts` |
| 纯函数目录过滤、摘要提取与 XML 渲染 | `packages/plugins/src/mentions/catalog.ts` |
| 角色 `@` 补全条目构造与 `profile:<id>` 安全解析 | `packages/plugins/src/mentions/profiles.ts` |
| 工作区文件有界扫描、短期缓存与查询排序 | `packages/plugins/src/mentions/workspace-files.ts` |
| 当前会话产物过滤、谱系校验与安全解析 | `packages/plugins/src/mentions/artifacts.ts` |
| 单元测试 | `packages/plugins/test/mentions-plugin.test.ts` |
| 组合层集成测试 | `packages/plugins/test/mentions-plugin.integration.test.ts` |

## 相关文档

- [角色、技能与记忆指南](../guides/profiles-skills-memory.md)：角色定义与跨角色协作实践
- [长期记忆](memory.md)：`MEMORY.md` 注入与单角色开关（与本插件正交）
- [微内核架构总览](../architecture/overview.md)：内核角色底座与 `load_skill` 机制
- [CLI 命令参考](../cli/reference.md)：`helmx profiles` 与 `helmx mentions` 命令
