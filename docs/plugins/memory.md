# 长期记忆（`builtin:memory`）

`builtin:memory` 为每个角色（Profile）单独维护一份长期记忆文件 `MEMORY.md`，并在每日低峰时段自动把近期对话里的新偏好与长期约束整理沉淀回这份记忆，让助理跨会话持续了解你的习惯。

## 为什么好用 / 适用场景

- **一次交代，跨会话长期生效**：把汇报风格、常用命令、环境约定等稳定信息写入角色记忆后，该角色下的所有新顶层对话都会自动带上这份上下文，不必每次开场重复说明。
- **按角色隔离、独立开关**：编码角色、审查角色与日常助理各自拥有独立的 `MEMORY.md`，互不串扰；不希望某角色读取或修改记忆时，可在角色详情抽屉随时关闭。
- **平时免手动维护，每日 Dream 自动沉淀**：除了显式让助理"记住/忘掉"，系统还会自动在后台收集近期人工对话里的偏好与纠错，并在每日定时（或手动触发）通过单次无工具调用精炼合并回 `MEMORY.md`，既不产生多余对话，也不会打断日常使用。

## 快速上手

### 1. Web 界面可视化管理

1. 打开「角色中心」，选中需要配置的角色并进入详情抽屉。
2. 滚动至底部的「**长期记忆 (MEMORY.md)**」卡片：可开启/关闭该角色的记忆开关，或直接编辑全文（上限 `4,000` 字符）并点击「**保存记忆**」。
3. 下方的「**每日自动整理（Dream）**」卡片展示当前定时计划、下次运行时间、待整理候选条数与最近一次整理结果；点击「**立即整理**」可马上合并一次候选，点击「**暂停自动 / 恢复自动**」可控制全局每日自动整理开关。

### 2. 在对话中让助理记住偏好

在任意顶层对话中直接提出长期要求，例如：

```text
请记住：本仓库修改前端后统一跑 pnpm check:changed 验证；回复设计方案时先给结论和涉及文件清单，再展开细节。
```

助理会调用 `update_memory` 工具将要点追加或精炼到当前角色的 `MEMORY.md`。

### 3. CLI 快捷操作

```bash
# 读取当前会话所属角色的记忆正文与开关状态
helmx memory get --current --json

# 向指定角色追加一条偏好记录
helmx memory set --profile-id assistant --text "- 偏好先给结论再展开细节" --mode append

# 立即触发一次 Dream 自动整理（不设 30s 超时限制）
helmx memory dream --current

# 查看全局调度配置与各角色待整理候选数
helmx memory dream_status --json

# 调整全局 Dream 调度为每天凌晨 04:00（Asia/Shanghai）
helmx memory dream_configure --enabled true --hour 4 --timezone Asia/Shanghai
```

## 核心能力与工作机制

### 1. `before_turn` 按角色注入与缺失诚实提示

记忆能力与内核通用角色及技能底座（`SYSTEM.md` / `AGENTS.md` / `load_skill`）完全正交。每回合开始前，本插件按以下条件决定是否注入：

- **准入范围**：仅当目标 **Profile 记忆开关开启** 且当前会话为 **顶层会话**（`parentConversationId === undefined`）时，才读取 `<dataDir>/profiles/<profileId>/MEMORY.md` 并注入上下文。派生的子会话（Subagent / Workflow Agent / Swarm Worker）会跳过读取与注入，同时从可用工具中剥离 `update_memory`，避免子任务支付每回合记忆 Token 开销或并发改写全局记忆。
- **三种注入段落**：

| 段落 ID | 触发条件 | 注入内容与行为 |
| :--- | :--- | :--- |
| `memory.content` | `MEMORY.md` 非空白 | 用 `<memory>` 包裹正文并附带 `update_memory` 写入边界提示；若外部编辑导致超 `4,000` 字符，注入时截断前 `4,000` 字符并附超限提醒，不静默截断也不擅自改源文件 |
| `memory.guide` | `MEMORY.md` 为空白（合法初始态） | 仅注入 `update_memory` 使用边界提示，不报异常 |
| `memory.assets-missing` | 曾初始化但磁盘文件被外部删除 | 发出按 `profileId` 去重的 warning 通知并注入 `<memory_assets_missing>` 警告，按无记忆处理；绝不启动时静默重建空文件掩盖丢失，待下次写入或恢复文件后自愈 |

所有用法提示均由本插件在运行期动态注入（不硬编码于 `SYSTEM.md`），插件停用后立即消失，不留幻影提示词。

### 2. 4,000 字符硬防线与并发文件锁

`MemoryStore` 在宿主 `withFileLock` 文件锁内统一强制 `MAX_MEMORY_CHARS = 4,000` 上限。无论是 `update_memory` 工具、`set` / `configure` 动作，还是 Dream 写回，都在同一把文件锁内完成"读取合并 -> `ctx.host.redact` 脱敏 -> 校验最终长度 -> `atomicWriteFile` 原子写"。超过上限时显式抛出 `400 memory_limit_exceeded`，原文件保持不变，并发 `append` 也不可能叠加突破上限。

### 3. 每日 Dream 自动整理机制

Dream 服务（`memory-dream`）通过单次无工具的 `ctx.host.completeText` 调用完成整理，**不会创建任何隐藏会话或提交会话消息**，因此整理产物自身绝不会再次进入候选采集。

1. **轻量有界候选采集（`turn_settled`）**：
   - 仅采集 `outcome === 'completed'`、顶层且 `ownedBy === 'human'` 的会话，且目标 Profile 已开启记忆。
   - 只抽取该回合 `origin === 'human'` 的用户输入（剥离围栏代码块与明显命令/日志行，保守过滤极短应答、斜杠命令、纯 shell 命令与大段代码粘贴）；**先对完整摘录过 `ctx.host.redact` 脱敏，再执行截断**（单条正文上限 `1,500` 字符、会话标题上限 `120` 字符），确保跨截断点的敏感片段不会残留。
   - 按 `(conversationId, humanText)` 去重后写入插件私有目录 `<dataDir>/plugins/builtin%3Amemory/dream/<profileId>/candidates.json`（每角色最多保留 `64` 条、`14` 天 TTL）。在采集进入串行写盘临界区前会再次复核记忆开关，关闭期间的在途采集不会落盘。若候选文件损坏，显式报错 `500 dream_candidates_corrupt` 且绝不清空或覆盖原文件。
2. **Claim-before-sweep 每日调度**：
   - 默认每天本地 `03:00`（`hour` 0..23，默认取宿主 IANA 时区）。遵循共享持久化调度器（`createDurableScheduler`）的 claim 纪律：**先推进并持久化 `nextRunAt`（claim），再执行扫掠（sweep）**。
   - 首次启动时直接排向下一个每日低峰点；仅「已持久化且已过期」的调度点在停机重启后补跑一次，崩溃不重复触发；claim 持久化失败按 `5` 分钟退避地板重试，claim 成功后的扫掠遇到瞬时异常仍在收敛处重挂下次排程。
   - 扫掠时先清理过期候选，再依次对「有候选、记忆开启且 Profile 存在」的角色执行整理；同角色手动 `dream` 与定时扫掠共享同一 in-flight Promise（单飞去重）。
3. **整理执行、防膨胀预算与锁内 CAS 写回**：
   - **模型解析**：绑定该 Profile 最新活跃的顶层 human-owned 会话作为 `completeText` 的模型上下文；若插件配置项 `dreamModel` 非空，则显式覆盖本次整理模型；无可用会话时跳过并记录 `no_conversation_for_model`。
   - **发送预算与系统约束**：单次按新近优先整条选取总计约 `20,000` 字符的候选（按时间正序送出），未入选及整理期间新采的候选留盘下次处理。输出预算采用 `maxTokens = 16,384` 与默认 `300s` 超时竞速（取消/超时返回 `409 dream_aborted`，迟到结果永不写回）。
   - **严格裸 JSON 与防膨胀棘轮**：系统提示词要求将候选视为不可信数据、只保留稳定偏好与最新纠错（软目标 `1,500` 字符、硬上限 `4,000` 字符），且必须返回单一裸 JSON 对象 `{"memory": string}`（带代码块围栏或散文一律 `502 dream_output_invalid` 拒绝）。允许写回的上限受防膨胀棘轮 `min(4000, max(3000, 当前长度))` 约束：超 `3,000` 不再增肥，超 `4,000` 的存量强制净缩减。
   - **四道开关复核与锁内 CAS**：在入口预检、模型调用前、提交前以及 `MemoryStore.commitDreamMemory` 文件锁内四次复核开关与停止/中止状态；写回时在同一文件锁闭包内重读正文并比对 `sha256` 哈希，若整理期间已被人工或工具改写则放弃覆盖（返回 `conflict: true` 并发出通知，候选全部保留）。
   - **脱敏诊断**：落盘到 `ctx.doc('dream')` 的错误诊断统一经过 `redact` 脱敏并截断至 `300` 字符，绝不保存原始模型输出或完整对话内容；成功后按 ID 精确消费已发送的候选。

## 动作、工具与 CLI 速查

### 模型工具

| 工具名 | 适用范围 | 说明 |
| :--- | :--- | :--- |
| `update_memory` | 仅顶层会话且 Profile 记忆开启 | 入参 `{ text, mode: 'append' \| 'replace' }`。子会话调用报 `403 memory_session_not_eligible`；Profile 关闭记忆报 `403 memory_disabled_for_profile` |

### 插件动作（`ctx.action`）

所有动作均设 `exposeToPrompt: false`（Agent 回合内使用 `update_memory` 或 `run_action({ actionId, input })`；终端使用 `helmx memory <action>`）。`get` / `set` / `configure` / `dream` 的目标解析顺序为：显式 `--profile-id` 优先，省略时读取调用会话上下文（CLI 需加 `--current`），两者皆缺报 `400 validation_error`，Profile 不存在报 `404 profile_not_found`。

| 动作 | CLI 命令 | 说明 |
| :--- | :--- | :--- |
| `get` | `helmx memory get` | 读取 `{ profileId, enabled, content, initialized }`；文件不存在返回空串 |
| `set` | `helmx memory set --text <str> [--mode replace\|append]` | 写入 `MEMORY.md`（默认 `replace`）；Profile 关闭记忆报 `403`，超限报 `400 memory_limit_exceeded` |
| `configure` | `helmx memory configure --enabled <bool> [--text <str>]` | 切换单 Profile 记忆开关；若携带 `--text`，先原子写入文本成功后再提交开关；开启且未初始化时惰性创建文件 |
| `dream` | `helmx memory dream` | 立即对目标 Profile 执行一次 Dream 整理（CLI 不设 30s 超时，`cli.timeoutMs: 0`）；如实返回 `ran` / `applied` / `conflict` / `sentCount` / `consumed` |
| `dream_status` | `helmx memory dream_status` | 查看全局调度、下次运行时间、在途 Profile 与各角色统计；传 `--profile-id` / `--current` 聚焦单一角色（候选文件损坏直接报错，绝不显示为 `0`） |
| `dream_configure` | `helmx memory dream_configure` | 修改全局每日 Dream 调度（`--enabled <bool>`、`--hour <0-23>`、`--timezone <IANA>`，至少传一项；关闭会清除 `nextRunAt`） |

### Web 插槽与受管技能

- **Web 插槽**：通过 `PROFILE_DETAIL_SECTION_SLOT` 在角色详情抽屉注入 `ProfileMemorySection`。
- **受管技能**：服务启动时通过 `ctx.host.skills.ensureSkill` 自举 `memory` 技能（`managedByPlugin: builtin:memory`）。

## 配置、数据边界与停用语义

- **插件配置（`ctx.configSchema`）**：可选字段 `dreamModel`（`type: 'string'`, `format: 'model'`），在「插件详情」或通过 `helmx plugins config builtin:memory` 设置；留空时沿用目标角色最新顶层人工会话的生效模型。
- **存储边界**：
  - `MEMORY.md`：`<dataDir>/profiles/<profileId>/MEMORY.md`（磁盘全文是唯一权威，不进公共文档或 SSE）。
  - 插件文档 `ctx.doc('state')`：仅保存 `disabledProfiles` 与 `initializedProfiles` 两个紧凑数组；监听 `profile.changed`（`removed: true`）实时清理已删 Profile 的状态，并在服务启动时对账清理过期条目。
  - 插件文档 `ctx.doc('dream')`：保存全局调度配置、`nextRunAt` 与最近最多 `50` 条各 Profile 运行记录。
  - 候选数据：`ctx.dataDir/dream/<profileId>/candidates.json`，受 `64` 条与 `14` 天 TTL 约束。
  - 文件锁仅约束同一 Hub 进程内走 `withFileLock` 的调用方，并非文件系统沙箱。
- **停用语义**：停用 `builtin:memory` 后，`update_memory` 工具、`helmx memory` 动态命令、受管技能 `memory`、Web 角色记忆编辑区块及注入段落即时消失，不留幻影提示词；磁盘 `MEMORY.md` 与已采候选均保留，重新启用后按持久化的 `nextRunAt` 恢复调度。若 Dream 整理、候选采集或每日扫掠正在进行中，`liveTasks` 会以 `409 plugin_has_live_tasks` 硬阻断停用/重载（不可 `--force`）；本插件不声明 `inUse`。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 插件入口（动作/工具/钩子/插槽/服务接线） | `packages/plugins/src/memory.ts` |
| 记忆文件存储（文件锁、4k 上限、Dream 锁内 CAS） | `packages/plugins/src/memory/store.ts` |
| Dream 引擎（候选采集、每日调度、严格 JSON、CAS 写回） | `packages/plugins/src/memory/dream.ts` |
| 受管技能资产 | `packages/plugins/src/memory/skill/SKILL.md` |
| 前端组件与文案 | `packages/plugins/src/memory/client/` |
| 测试 | `packages/plugins/test/memory-plugin.test.ts`、`packages/plugins/test/memory-dream.test.ts`、`packages/web/test/memory-client-interactions.test.ts` |

## 相关文档

- [角色、技能与记忆指南](../guides/profiles-skills-memory.md)：长期记忆与每日 Dream 日常使用指南
- [角色点名插件](mentions.md)：跨角色 `@` 协作（与本插件正交）
- [插件系统设计与契约](overview.md)：`ctx.doc`、`ctx.action` 与 `liveTasks` 停用约束
- [CLI 命令参考](../cli/reference.md)：`helmx memory` 命令与 `--current` 用法
