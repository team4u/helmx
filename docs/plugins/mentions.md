# 角色点名（`builtin:mentions`）

`builtin:mentions` 在输入框提供 `@` 角色自动补全，并在当前回合具备派工能力时向模型注入可协作的角色目录（`<available_profiles>`），让主对话可以直观地通过 `@角色ID` 把子任务交给最合适的专业角色。

## 为什么好用 / 适用场景

- **不必记住一长串 Profile ID**：输入 `@` 立即弹出候选列表，附带执行节点、工作目录与角色简介，回车即可插入 `@<profileId> `。
- **只在真正能派工时提示模型**：如果当前处于只读 `/plan` 模式、或已达到子代理深度限制而没有可用的派工工具，本插件会自动剥离候选目录，避免模型产生"看得到却派不动"的幻觉。
- **与记忆和通用角色底座正交**：本插件不读写 `MEMORY.md`，也不改动内核提供的 `SYSTEM.md`、`AGENTS.md` 或 `load_skill` 机制。

## 快速上手

### 1. 在输入框中点名协作

1. 确保至少存在两个可用的角色（例如默认的 `assistant` 与自定义的 `reviewer`），且当前会话未禁用派工工具（如 `subagent`、`SubagentWorkflow` 或 `swarm_dispatch_worker`）。
2. 在主输入框输入 `@`（可继续输入 ID、名称或简介关键词过滤），从弹出菜单选择目标角色：

```text
@reviewer 请用只读视角审查当前分支的并发安全边界，重点检查文件锁与超时取消路径。
```

3. 系统会在发送时将 `<available_profiles>` 目录提供给主会话模型，引导模型使用 `subagent` / `SubagentWorkflow` 的 `agentType` 或 `swarm_dispatch_worker` 的 `profileId` 发起委派。

### 2. CLI 查询可点名角色

```bash
# 按当前会话所属角色查询可 @ 点名的协作者
helmx mentions list_mentionable --current --json

# 在无会话上下文时显式指定角色或过滤词
helmx mentions list_mentionable --profile-id assistant --query review --json
```

## 核心能力与工作机制

### 1. `before_turn` 协作目录注入（`priority: -100`）

- **低优先级对齐工具裁剪**：钩子以 `priority: -100` 运行（低于默认优先级 `0`），确保先等待 `/plan` 只读守卫或深度限制守卫完成工具裁剪，再读取真实留存的 `turn.tools`。
- **动态消费派工能力**：通过 `ctx.consume('helmx.dispatch-tools')` 收集活跃插件声明的派工工具名（如 `builtin:workflow` 提供的 `subagent` / `SubagentWorkflow`、`builtin:swarm` 提供的 `swarm_dispatch_worker`），并与当前回合真实保留的 `turn.tools` 取交集。
- **剥离与条件注入**：每回合先剥离历史残留的 `mentions.catalog` 段落；若本回合无任何可用派工工具或无合规候选角色，则不再注入。
- **候选过滤（`isCollaborationCandidate`）**：
  - 自动排除当前会话自身所在的 `profileId`；
  - 调用 `isProfileOwnerActive` 过滤掉所属插件当前未启用的托管角色（`core:*` 托管角色如 `assistant` 恒定活跃）。
- **摘要提取（`extractSystemSummary`）**：读取候选角色 `SYSTEM.md` 的首段自然段（自动跳过 YAML frontmatter、标题、列表、代码块与 HTML/表格行，截断至 `100` 码点）拼入 `<available_profiles>`。若 `SYSTEM.md` 不存在（`not_found`），仅省略该角色的 `summary`，绝不编造简介；其他 IO/权限错误如实上抛。
- **显式上下文隔离提示**：注入文本中会明确告知模型：`@<id>` 仅是文本协作约定（引用或代码中的 `@` 不构成自动派工），委派时不会自动继承对方 `SYSTEM.md`/`MEMORY.md` 全文或本会话全部历史，跨 `nodeId`/`cwd` 也没有自动文件同步。

### 2. 输入框 `@` 自动补全（`role-mentions`）

通过 `ctx.ui.composerCompleter` 注册触发字符为 `@`、优先级 `100` 的补全源 `role-mentions`，数据源绑定到本插件幂等动作 `list_mentionable`。当用户在输入框键入 `@` 后，按 `id`、`name` 与 `summary` 模糊匹配返回候选条目，每条包含 `insertText: '@<id> '` 与位置/摘要提示 `hint`。

## 动作、工具与 CLI 速查

本插件不注册模型工具，仅注册 1 个 `ctx.action`（`exposeToPrompt: false`，`idempotent: true`）：

| 动作 | CLI 命令 | 参数与解析规则 |
| :--- | :--- | :--- |
| `list_mentionable` | `helmx mentions list_mentionable` | 参数：`{ query?, conversationId?, profileId? }`。目标角色解析优先级：调用上下文 `context.conversationId`（Web 会话内自动携带，服务端会话角色唯一生效）> 显式 `input.conversationId` > 显式 `input.profileId`（用于待命草稿态或 CLI）；三者皆缺报 `400 validation_error`，目标 Profile 不存在报 `404 not_found` |

## 配置、数据边界与停用语义

- **无持久状态与配置**：本插件不声明 `ctx.configSchema`，不持有 `ctx.doc` 或 `ctx.kv` 数据。候选目录与 `SYSTEM.md` 摘要均在每次调用或回合前通过 `ctx.host.profiles` 与 `ctx.host.listPlugins()` 实时计算。
- **停用语义**：默认启用、可随时停用（不声明 `liveTasks` 与 `inUse`）。停用后 `@` 补全源 `role-mentions`、`list_mentionable` 动作、`helmx mentions list_mentionable` CLI 命令与 `mentions.catalog` 提示段落即时消失，不留幻影提示词；内核角色配置与 `load_skill` 工具不受影响。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 插件入口（Hook / Action / `@` 补全注册） | `packages/plugins/src/mentions.ts` |
| 纯函数目录过滤、摘要提取与 XML 渲染 | `packages/plugins/src/mentions/catalog.ts` |
| 单元测试 | `packages/plugins/test/mentions-plugin.test.ts` |
| 组合层集成测试 | `packages/plugins/test/mentions-plugin.integration.test.ts` |

## 相关文档

- [角色、技能与记忆指南](../guides/profiles-skills-memory.md)：角色定义与跨角色协作实践
- [长期记忆](memory.md)：`MEMORY.md` 注入与单角色开关（与本插件正交）
- [微内核架构总览](../architecture/overview.md)：内核角色底座与 `load_skill` 机制
- [CLI 命令参考](../cli/reference.md)：`helmx profiles` 与 `helmx mentions` 命令
