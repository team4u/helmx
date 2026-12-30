# 长期记忆（`builtin:memory`）

`builtin:memory` 为每个角色（Profile）和每个项目各维护一套**两层结构化 Markdown 长期记忆**（常驻 L0 `MEMORY.md` + 按需召回 L1 `memory/<topic>.md`），并通过纯 `turn_settled` 回合采集与每日保守 Dream 整理沉淀跨会话增量知识，兼顾长期不失忆、低噪音、Prompt Cache 稳定与每回合低 Token 开销。

## 角色记忆与项目记忆

顶层会话（包括个人空间 `personal`）同时读取当前角色和当前项目的 L0 与 L1 目录。两个来源分别标注，项目段落使用 `memory.project.*`。每个来源最多注入 4,000 字符的 L0 和 32 条主题摘要。ACP 在 `session_open` 使用同样的边界。同一项目的不同角色共享项目文件、候选、开关和整理结果，各自的角色记忆相互独立。

| 操作 | 默认目标 | 指定目标 |
| --- | --- | --- |
| `update_memory` | 当前项目，含个人空间 | `scope: "project"` 写当前项目。只有明确的通用偏好才用 `scope: "profile"` 写当前角色 |
| `get`、`set`、`delete`、`configure`、`search`、`dream`、`dream_status` | 当前角色。无会话且无参数的 `dream_status` 列出角色 | 传 `projectId`（如 `personal`）或 `profileId`，两者互斥且优先于 `scope`。也可传 `scope: "project"` 解析当前会话。`allProfiles` 只搜索角色 |
| `dream_configure` | 无 `projectId` 时配置全局调度 | `{ projectId, enabled }` 只控制该项目的自动整理，沿用全局时间和时区 |

`update_memory` 与 Action 共用目标解析、保存和删除逻辑。项目会话用 Action 更改角色记忆时须传 `scope: "profile"` 或 `profileId`。删除主题和单独切换开关时，显式选择的目标不受本轮项目引用影响，主题名只用于定位。各入口保存内容时均检查正文、主题名和摘要的归属，`configure` 同时提交正文时也走保存检查。会话中推断目标时仍会检查本轮输入和引用，显式选择角色也不能把本轮项目要求改写成角色偏好。

`update_memory` 在执行过程中显示为可折叠的普通工具行「更新记忆」。`presentationMeta.summary` 显示角色或项目范围和文件位置，例如「项目 · memory/release.md」。摘要不包含主题描述或正文。点击工具行打开 `MemoryUpdateDetail`，可核对本次写入的对象、文件和结果。点击「查看项目记忆」会打开对应项目的设置页，展开并定位到「项目记忆」分区。

项目动作以 `projectId` 取代 `profileId`。`dream_status` 返回单元素 `projects` 数组，`running` 仅列出该项目。`globalEnabled` 表示全局开关，`projects[0].autoEnabled` 表示项目开关，`config.enabled` 是两者的交集，暂停时省略 `nextRunAt`。暂停自动整理仍可采集候选和手动执行。`projects[0].enabled` 是独立的记忆总开关，关闭后停止该项目的注入、写入、采集与整理，保留数据供管理读取。项目记忆关闭时，默认写入会报 `memory_disabled_for_project`，不会改写角色。

`projects[0].lastChange` 可选，仅保存最近一次 Dream 实际修改的文件预览 `{ before, after, at }`。前后文本各最多 16,000 字符，按变更文件分配预算，包括 L1 的新增、修改和删除。`at` 为毫秒时间戳。手动编辑、空跑和 CAS 冲突均保留上一次预览。

`@项目` 只提供查阅线索。自动整理按真实会话归属筛选，跳过包含其他项目引用、跨项目交接或混合来源的输入。对于未使用 `@` 的讨论，系统检查已知项目名、编号以及「这个项目」等明确指向。单独出现「项目」「Projects」等通用词不再触发拦截。整理模型还会判断内容的适用范围，省略主语或使用别称时仍可能误判。要把约定保存到其他项目，请明确说出项目和要保存的内容，助手可通过 `builtin:memory.set` 指定 `projectId`。仅引用项目不会自动保存。

Projects 提供 `helmx.project-context`。Memory 在 `turn_settled` 采集前确定项目，符合条件的输入只进入该项目的候选池。移动会话后，原项目的记忆和候选留在原处。整理时选用项目最近更新的顶层人类会话获取模型，无可用会话时保留候选。无法确认归属时跳过采集，默认写入报 `project_context_unavailable`。

项目文件与候选位于 Memory 插件数据目录 `projects/<projectId>/`，开关和最近一次结果按项目 ID 存在 `projects` KV 命名空间。收到 `project.deleted` 后，在该项目的写锁内再次检查项目是否存在，再清理文件与状态。删除项目会把会话转到个人空间。若删除时 Memory 已停用，重新启用后对账清理原项目的记忆和候选。

## 资源授权

[本机策略](../guides/resource-access.md)按记忆实际归属授权。同一范围的 L0、L1、候选和变更预览共用一个资源。`@项目`、主题名和当前工作目录都不能改变授权目标。

| `builtin:memory` 的 `memory` 资源 ID | 上级资源 | 适用操作 |
| --- | --- | --- |
| `project:<projectId>`，如 `project:personal` | `builtin:projects` 的 `project`，ID 为项目 ID | 项目记忆和项目自动整理开关 |
| `profile:<profileId>`，如 `profile:assistant` | `core:profiles` 的 `profile`，ID 为角色 ID | 角色记忆 |
| `schedule` | Hub | 全局 Dream 调度设置 |

- `get`、`search`、`dream_status` 和提示注入检查 `read`。指定目标被拒时返回 `403 resource_forbidden`。跨角色搜索先过滤可读角色，再计算 `limit` 和 `hasMore`。全局状态过滤角色统计和 `running`，单目标状态只列出当前目标。调度时间和开关随状态返回。
- `set`、`delete`、`update_memory`、写入讨论结论和 `dream` 检查 `write`。`configure` 和 `dream_configure` 检查 `manage`。宿主原子写文件还要求 `core:nodes` 的 `node` 资源 `local` 允许 `write`。从会话推断目标时复核会话归属，等待写锁期间移出再移回也会使本次操作失效。
- 普通回合和 ACP 分别检查两套记忆的可见性。只读范围不会因为提示注入而初始化文件。当两个范围都不可写时，普通回合移除 `update_memory`，ACP 省略写入指引。
- Dream 采集时检查来源会话和项目写权。定时、积满和手动整理都按原归属复核来源 Agent 的写权，跳过已撤权的候选。模型会话须有 `run`，其 Agent 须能读取目标记忆。每次发送、修复和锁内写回前复核授权。模型运行期间撤权会阻止后续写回，未消费的候选仍受过期和遗忘规则约束。策略检查与多文件写入没有跨文件事务，已经提交的文件不会自动回滚。

## 记忆如何影响行为

- 助手在遵守上层指令的前提下，依次采用当前明确请求、现行项目规范、项目记忆和角色偏好。同一范围采用最新明确纠正，L0 和 L1 只区分加载方式。当前事实要核查，过去的一次授权不能沿用。
- 即时写入和 Dream 整理都先判断，30 天后换到另一场会话，这条信息会改变哪项决策？说不清或能从现有资料查到时就跳过。大多数回合无需写入。
- 在用户明确的适用范围内提炼可复用的偏好、纠正、定案和经验。相近案例合成一条，保留影响决策的条件、例外和精确边界。例如，改一段英文文案只影响当次任务。用户明确要求项目内所有技能用英文编写，才形成项目约定。讨论、赞许、转述和助手建议都不能单独形成长期约定。
- 更正或忘记时先在同一范围读取完整目标，保留无关条款，核对另一层是否存在重复。忘掉一条时只移除该条，整个专题失效时才删除文件。无需把遗忘请求另存成新规则。
- [中文记忆评测](../guides/agent-eval.md#中文记忆评测)在隔离环境中验证原生助手的 L0 读写和新会话召回。

## 为什么好用 / 适用场景

- **热冷分层、保住 Prompt Cache**：L0 `MEMORY.md`（上限 `4,000` 字符）只保留全局偏好、行为纠偏与跨项目硬约定，顶层会话每回合稳定注入；成块的非代码仓隐性背景或跨会话高频踩坑下沉到 L1 `memory/<topic>.md`（单篇 `8,000` 字符，每个作用域最多 `32` 篇），每回合仅注入稳定的一行目录索引（不含动态字数），需要时再通过 `builtin:memory.get` / `search` 按需读取，在普通模式与只读 `/plan` 模式下均可使用。
- **宁漏勿滥与单一事实来源（SSOT）**：只记录 30 天后依然改变行为且无法从代码/仓库文档（`AGENTS.md`/`docs/`）或系统工具实时查到的隐性知识；严禁记录任务进度/完成态（“已保存/已校验/尚未触发”）、一次性任务产物与路径、仓库已有规范、或关于如何维护记忆的自指元规则（长篇排障复盘归 `builtin:notes`，记忆最多留一句检索指针）。
- **Dream 使用单锁多文件 CAS**，按当次预算整理记忆，保留已有的范围外条目。容量超限与范围冲突共用一次修复机会。写回时在目标作用域的文件锁内对 `MEMORY.md` 与全部主题做联合 `sha256` 校验，避免覆盖整理期间的人工修改。项目名称或编号清单变化、锁内脱敏改变已校验的草稿时，本轮同样按冲突处理并保留候选。

## 快速上手

### 1. Web 界面可视化管理

1. 打开「角色中心」，选中目标角色进入详情弹窗，找到「**长期记忆 (MEMORY.md)**」卡片。
2. 通过顶部下拉框在 `MEMORY.md（主记忆）` 与各 `memory/<topic>.md` 之间切换编辑，或点击「**新建主题**」创建新的主题记忆（支持独立修改一句话摘要与正文，各目标未保存草稿相互隔离）；删除主题需经 `<ConfirmDialog danger>` 二次确认。
3. 下方的「**每日自动整理（Dream）**」卡片展示定时计划、下次运行时间、主题篇数、待整理候选条数与最近一次整理结果；点击「**立即整理**」可手动合并，点击「**暂停自动 / 恢复自动**」控制全局自动整理开关。若当前生效模型为外部 ACP（`agent_turn`）模型且未在 `builtin:memory` 插件设置中指定专用 `dreamModel`，Dream 会跳过并返回原因 `agent_turn_model_unsupported`，界面状态区与手动整理反馈均会展示明确的配置提示。

### 2. 在对话中读写与检索记忆

- 通过 Action 显式写入时，转发和混合来源的回合也可以指定目标项目。省略目标时仍检查项目范围，自动整理沿用原有的来源筛选。
- **写入**使用 `update_memory` 工具——省略 `target`（或传 `"MEMORY.md"`）更新 L0 主记忆；传 kebab-case 主题标识（如 `target: "deploy-topology"`、`description: "..."`）创建、追加、替换或删除（`mode: "delete"`）对应 L1 主题记忆。
- **读取与检索**：按需调用 `run_action({ actionId: "builtin:memory.get", input: { topic: "<slug>" } })` 读取单篇主题正文，或 `run_action({ actionId: "builtin:memory.search", input: { query: "..." } })` 检索主记忆与全部主题（多词 AND 匹配，返回 `{ results, hasMore }`；`limit` 默认 30、上限 200，`allProfiles: true` 跨全部角色检索且与 `profileId` 互斥；回溯原始对话历史仍走 `core:conversations.search`）。

### 3. CLI 快捷操作

```bash
# 读取当前会话角色的 L0 MEMORY.md 与 L1 主题目录（传 --topic 读单篇主题）
helmx memory get --current --json

# 读取当前项目的专题，或按项目 ID 查看状态与暂停自动整理
helmx memory get --current --scope project --topic deploy-topology --json
helmx memory dream_status --project-id "$PROJECT_ID" --json
helmx memory dream_configure --project-id "$PROJECT_ID" --enabled false

# 写入 L0 主记忆或 L1 主题记忆
helmx memory set --profile-id assistant --text "- 偏好先给结论再展开细节" --mode append
helmx memory set --current --scope project --topic deploy-topology --description "生产集群与节点拓扑" --text "# Deploy\n- Hub: 3202"

# 在主记忆与所有主题中按多词 AND 检索，或删除不再需要的主题
helmx memory search --current --scope project --query "3202" --json
# 跨全部角色检索（每条结果带 profileId；hasMore 为 true 时增大 --limit）
helmx memory search --all-profiles --query "端口 3202" --limit 50 --json
helmx memory delete --current --scope project --topic deploy-topology

# 立即触发一次 Dream 自动整理（不设 30s 超时限制）与查看/调整全局调度
helmx memory dream --current
helmx memory dream_status --json
helmx memory dream_configure --enabled true --hour 4 --timezone Asia/Shanghai
```

## 核心能力与工作机制

### 1. `before_turn` 两层注入与缺失诚实提示

每回合开始前，插件仅对顶层会话（`parentConversationId === undefined`）注入已开启的记忆。子会话自动剥离 `update_memory`。

| 段落 ID | 触发条件 | 注入内容与行为 |
| :--- | :--- | :--- |
| `memory.guide` | 至少一个范围已开启 | 单独注入一次 `<memory_guide>`，涵盖冲突优先级、使用边界、即时写入和目标选择。只开启项目时使用 `memory.project.guide` |
| `memory.content` | `MEMORY.md` 非空白 | `<memory>` 包裹正文，超出 `4,000` 字符时仅展示前 `4,000` 字符并附超限提醒 |
| `memory.assets-missing` | `MEMORY.md` 曾初始化但被外部删除 | 发出按 `profileId` 去重的 warning 通知并注入 `<memory_assets_missing>` 警告，绝不静默重建空文件 |
| `memory.topics` | 存在任意 `memory/<topic>.md` | 注入 `<memory_topics>` 静态目录（`- \`<topic>\`: <description>`，独立于 `MEMORY.md` 状态，缺失或空白主记忆时照常注入） |

插件停用后，所有注入段落、`update_memory` 工具、`helmx memory` 动态命令与受管技能 `memory` 即时消失，不留幻影提示词。

针对外部 ACP 代理，本插件同步实现 `HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID`（`session_open`，`priority: 100`）：在顶层且启用记忆的会话首次开启时注入 `<memory>`、`<memory_topics>`（及缺失时的 `<memory_assets_missing>`），并基于当前会话真实 MCP 投影结果动态生成 `builtin:memory.{get,search,set,delete}` 调用指引（支持直接工具与 `helmx_action` 元工具，MCP 未挂载且有记忆时仅提供使用原则，空白时不注入，绝不泄漏 `update_memory` / `run_action`）。

### 2. 存储安全、配额与单锁多文件原子 CAS

- **路径安全与符号链接防护**：主题标识严格校验 `^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$`；读写与扫描前对 `memory/` 目录及目标 `.md` 文件执行 `lstat` 校验，拒绝符号链接逃逸（`403 memory_path_escape`）。
- **硬配额与同口径计数**：L0 `MEMORY.md` 上限 `4,000` 字符；每篇 L1 主题**脱敏后纯正文**（不含 Frontmatter）上限 `8,000` 字符，单行 `description` 上限 `120` 字符（缺省自动从首行标题派生），每个作用域最多 `32` 篇主题。
- **单锁多文件提交**：所有单文件修改与 Dream 多文件批量提交均串行于目标作用域的同一把 `MEMORY.md` 文件锁内，先全部脱敏与校验配额再逐一原子落盘，任一目标超限均显式回滚拒绝。

### 3. 候选采集与 Dream 自动整理引擎

1. **纯 `turn_settled` 单源有界采集**：
   - 仅监听标准 `turn_settled` 钩子（`outcome === 'completed'`、顶层 `ownedBy === 'human'`）：抽取并去噪脱敏人类输入（`<= 1,500` 字符，保留 Markdown 标题/列表/加粗要点与中文短纠偏，过滤纯寒暄确认词），并附带头尾有界的 `assistantText`（`<= 800` 字符）**仅作只读指代消歧上下文**（严禁单凭助手总结或任务产出生成记忆）。
   - 过滤纯确认、纯标点和命令，不按字数丢弃「撤回」「仅这次」「不要记」等短输入。先脱敏再取首尾，保留长输入末尾的限定。「改成周六」这类省略主语的偏好修订只在同轮有前文或上一轮候选仍可核实时采集。跨项目讨论、跳过的回合和重启会断开指代。超出每批 `20,000` 字符预算时按时间顺序连续分批，边界处尽量将短修订与同一会话的上一条一起送出。
   - 不采集 `pi.compaction` 短期工作态交接摘要，避免将半截任务进度灌入长期记忆或在中途写回记忆击穿活跃会话的 Prompt Cache。
   - 角色候选池落盘 `<dataDir>/plugins/builtin%3Amemory/dream/<profileId>/candidates.json`（上限 `64` 条、`14` 天 TTL，满池按新近优先裁剪）；文件损坏时显式报 `500 dream_candidates_corrupt` 且不清空原文件。
   - **主动编辑与候选失效**。清空主记忆、删除专题、替换后旧正文不再完整保留，或改变已有专题摘要时，在同一把 `MEMORY.md` 锁内先清空该范围的待整理摘录，记录输入截止时间 `discardThrough`。编辑失败时恢复候选。截止时间及以前提交的输入即使稍后结算也不再采集。混合新旧输入时只保留符合条件的新输入，省略共用的标题和回复。系统无法将整轮摘录精确对应到一条规则，因此也可能丢弃同一范围内尚未整理的其他偏好。新建、纯追加以及其他角色和项目不受影响。该机制适用于插件写入，直接编辑磁盘文件不产生这一记录。
   - **专题摘要**。替换时未指定摘要，如果旧摘要与旧正文自动派生的值一致，则根据新正文重新生成。其他自定义摘要继续保留。
   - **在途修订**。Dream 提交前在锁内复查本批来源会话的候选标识。出现后续输入或原候选已失效时丢弃旧稿，不会把已清除的候选放回队列。返回值 `sentCount` 是发给模型的条数，`consumed` 是成功从队列移除的条数。清理失败会单独报错。
2. **定时与积满自动触发**：
   - 每日本地 `03:00`（`createDurableScheduler` claim-before-sweep）扫掠清理过期候选并整理。
   - 全局调度、目标记忆和对应自动整理开关都开启时，若待整理候选达 `>= 32` 条或总字符 `>= 20,000` 字符，异步拉起单飞 `dreamFor`；在途期间新到触发通过尾随标记在 `applied: true` 收敛后补跑一轮；自动运行失败或 CAS 冲突后施加 `1` 小时冷却防空转（不阻塞手动与每日定时）。
3. **保守过滤、存量清退、修复轮与分级通知**：
   - **严准入、常态 No-op 与主动清退**：系统与用户提示词明示当次目标线与硬拒绝上限 `min(4000, max(3000, 当前长度))`、严格准入门槛（30 天行为改变测试 + SSOT 非可现查原则，常规干活回合原样返回 `topics: []` 为常态）、L1 高门槛（不为单次偶发任务建主题）、唯有人类意图/纠偏/确认可产出规则（助手摘录仅消歧）、主动清退存量中混入的任务进度/重复仓库规范/自指元规则（清退后无实质价值的主题直接 `delete`），以及反空洞化与语言一致性；现有主题按候选关键词重叠度在 `40,000` 字符读取预算内全文展示，超预算未展示主题标记只读索引并由代码硬拦截盲改/盲删（`unseen_topic_mutation`）。
   - **Dream 对比快照与脱敏后的草稿**，按文件和字段检查受限内容。正文按标题路径和完整 Markdown 段落或列表项比较，同一章节可重排。范围外条目必须原样保留，不能新增、复制、改写、移动或删除。受限标题下的内容一同保留。主题名与描述分别检查，删除主题也要校验。用户仍可主动管理历史记忆。
   - **首轮出现容量超限（`over_cap` / `over_budget` / `over_topic_cap` / `too_many_topics`）或范围冲突（`project_scope`）时**，Dream 在同一 `300s` 时限内请模型修复一次。修复提供拒绝原因、原始 `MEMORY.md`、可写和只读主题清单、涉及的可写主题原文与脱敏草稿，不重发候选。修复稿重新执行全部校验，仍失败则放弃写回并保留候选。范围冲突通知只指出涉及的字段，不展示受限原文。
   - **单飞统一分级通知与 ACP 模型门禁**：Dream 依赖无状态补全；若未在 `builtin:memory` 插件设置中配置 `dreamModel` 且角色生效模型为外部 ACP（`executionMode === 'agent_turn'`），单次整理会优雅跳过并记录 `reason: 'agent_turn_model_unsupported'`（Web 界面 Dream 状态区据此展示明确配置引导，不触发报错告警）。模型输出被拒或 CAS 冲突仅发单条 `warning` 通知（附脱敏诊断，保留仍有效的候选）；受控停机 `stop()` 产生的中止静默收敛，真实模型/IO 故障报 `error`。

## 动作、工具与 CLI 速查

### 模型工具

| 工具名 | 适用范围 | 说明 |
| :--- | :--- | :--- |
| `update_memory` | 仅顶层会话且目标记忆开启 | 入参 `{ scope?, target?, mode: 'append' \| 'replace' \| 'delete', description?, text? }`。省略 `target` 写 `MEMORY.md`；传主题 slug 写或删 L1 主题。子会话调用报 `403 memory_session_not_eligible`；按目标范围分别报告 `memory_disabled_for_project` 或 `memory_disabled_for_profile` |

### 插件动作（`ctx.action`）

所有动作均设 `exposeToPrompt: false`（Agent 回合内使用 `update_memory` 或 `run_action`；终端使用 `helmx memory <action>`）。

| 动作 | CLI 命令 | 说明 |
| :--- | :--- | :--- |
| `get` | `helmx memory get [--topic <slug>]` | 读取 `{ profileId, enabled, content, initialized, topics }`；传 `topic` 时返回该主题正文与 `description`（不存在报 `404`） |
| `set` | `helmx memory set [--topic <slug>] [--description <str>] --text <str> [--mode replace\|append]` | 写入 `MEMORY.md` 或指定主题（默认 `replace`）；关闭记忆报 `403`，超限报 `400 memory_limit_exceeded` / `memory_topic_limit_exceeded` |
| `delete` | `helmx memory delete --topic <slug>` | 删除指定 L1 主题文件（不存在报 `404`） |
| `search` | `helmx memory search --query <str> [--profile-id <id> \| --current] [--all-profiles] [--limit <1-200>]` | 在 `MEMORY.md` 与全部主题中做多词 AND 关键词检索（大小写不敏感，支持引号短语），返回 `{ results, hasMore }`；`allProfiles` 跨全部角色检索（每条结果带 `profileId`，与 `profileId` 互斥） |
| `configure` | `helmx memory configure --enabled <bool> [--text <str>]` | 切换单个角色或项目的记忆开关；可选原子替换 `MEMORY.md` 后再提交开关 |
| `dream` | `helmx memory dream` | 立即触发一次 Dream 整理（`cli.timeoutMs: 0`）；返回应用与主题增删统计 |
| `dream_status` | `helmx memory dream_status` | 查看全局调度、下次运行时间、在途 Profile 与各角色统计（含 `topicCount`） |
| `dream_configure` | `helmx memory dream_configure` | 切换项目自动整理，或修改全局每日 Dream 调度（`--enabled`、`--hour`、`--timezone`） |

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 插件入口（动作/工具/钩子/插槽/服务接线） | `packages/plugins/src/memory.ts` |
| 共享记忆使用和准入规则 | `packages/plugins/src/memory/guidance.ts` |
| 候选持久化与编辑失效 | `packages/plugins/src/memory/candidates.ts` |
| 记忆文件存储（L0/L1、文件锁、多文件原子 CAS） | `packages/plugins/src/memory/store.ts` |
| 项目作用域、存储和对账 | `packages/plugins/src/memory/project.ts` |
| Dream 引擎（单源采集、积满与定时触发、修复轮、CAS 写回） | `packages/plugins/src/memory/dream.ts` |
| 受管技能资产 | `packages/plugins/src/memory/skill/SKILL.md` |
| 前端组件与文案 | `packages/plugins/src/memory/client/` |
| 测试 | `packages/plugins/test/memory-access.test.ts`、`packages/plugins/test/memory-plugin.test.ts`、`packages/plugins/test/memory-dream.test.ts`、`packages/web/test/memory-client-interactions.test.ts` |
