# Helmx

[English](README.md) · **简体中文**

Helmx 是运行在你自己机器上的极简持久微内核个人助理与确定性多智能体编排系统。Hub 统一保存会话、技能、长期记忆与任务记录，编程助手在你指定的机器和仓库中执行任务，可通过 Web 控制台、`helmx` CLI、HTTP API 或外部聊天软件接入协作。

## 快速上手与免打扰运维

准备 Node.js 24.12 或更新版本（需要在机器上使用隔离工作树时安装 Git）：

```bash
npm install -g @helmx/cli
helmx start
```

浏览器打开 <http://127.0.0.1:3202>，设置主控密码，在「模型与凭证中心」添加供应商密钥并选择默认模型即可开始。

- **后台常驻与系统服务**：`helmx start -d` 后台启动（`helmx stop` / `helmx restart` 管理），或用 `helmx service install` 注册开机自启系统服务（`launchd` / `systemd --user` / `schtasks`，Linux 自动尝试开启 `linger`）。
- **后台静默备包与回滚**：npm 托管的 Hub 会在后台静默下载、校验并暂存新版，不打断运行中的会话；「会话总览」顶部出现提示后点击「立即切换」（或命令行 `helmx update`）即可平滑升级，新版启动失败会自动回滚，侧栏「更多工具」菜单的「版本与更新」可离线查阅变更明细。

## 你能用它做什么

每件事都有完整的界面操作步骤和可以核对的结果，一共 12 个见[场景实战](docs/scenarios/README.md)。

- **CI 半夜红了，早上有一份修好的改动等你确认**：CI 一失败，助手在后台读日志、在工作树里修好、跑完测试，停在一张卡片上等你确认才推送。[怎么做](docs/scenarios/ci-autofix.md)
- **排查两小时的结论，下次在别的仓库直接用上**：`/capture` 一键存成带来源的笔记，再给记忆留一句提醒；下次助手自己去找，回复里带着链接。[怎么做](docs/scenarios/notes-knowledge-loop.md)
- **重构先看方案再放手**：`Ctrl+.` 进计划模式，方案你改完再批准；一组助手各持工作树分头改、互相审，你只在最后看 diff、说一声合到哪。[怎么做](docs/scenarios/plan-swarm-merge.md)

## 日常对话与工作台体验

- **回看长对话**。向上滚动自动加载更早的问答。打开大纲可直接点问题或回答首句跳转，展开执行过程才读取历史步骤。
- **[回复预测](docs/plugins/follow-up.md)**。最新回答下方可以显示最多两条你接下来可能发送的消息。点选一条即可填入当前会话的草稿。
- **插话、排队、撤回与分叉**：生成中按 `Enter` 在当前步骤结束后插话，`⌘/Ctrl+Enter`「排队发送」到本回合结束后执行；输入框首行空草稿按 `↑` 可撤回排队消息或编辑历史并重发；支持从任意消息或回合分叉出新会话对照探索。
- **失败原地续跑与结构化提问**：回合中断或失败后点「立即重试」（CLI：`helmx conversations continue`）直接基于已有进度续跑，不回滚历史；助手可通过 `ask_user` 卡片一次发起最多 4 道单选、多选、填空或确认题。
- **按行编辑文件**时，助手用 `read` 的 `editable: true` 获取行号和文件版本，再一次性插入、删除或替换多处内容。文件在此期间有变动，Helmx 会拒绝整批修改并提示重新核对。[版本化文件编辑](docs/architecture/envfabric.md#版本化文件编辑)
- **高效检视与跳转**：通过「大纲」目录快速定位长对话，跨工作树点击文件链接与代码 diff 在线预览，全屏灯箱缩放图片和 Mermaid 图表，按需选择「复制最终回复」或「复制完整回答」，并用可视化目录浏览器（「浏览」/ `helmx nodes dirs`）跨节点点选工作目录。
- **临时详情**。工具、文件、产物和变更在桌面居中显示，在手机上从底部打开。阅读时可原位全屏和还原，手机上还可快速收起再恢复。文件和产物可选「在工作台打开」。
- **[主标签与工作台](docs/guides/daily-conversation.md#主标签与工作台)**。在工作台查看改动、步骤、产物、执行计划、Swarm 和工作流。宽屏在右侧并排显示，窄屏用覆盖层。可以固定多个标签、调整栏宽、放大或收起工作台，也可以在主标签栏和工作台之间移动会话和页面。每个主标签记住自己的工作台。锁定后，切换主标签仍显示来源标签的工作台，解锁后恢复当前标签的工作台。
- **活动与标签**。桌面按 `Alt+Shift+A` 打开命令面板的「活动」，可预览任务、批量标为已读。手机在「活动」和「已打开」间切换。系统自动为标签分类，可按分类批量关闭，按 `Alt+Shift+T` 恢复最近关闭的主标签。
- **模型选择**。按 `Ctrl+L` 打开模型选择器，在「会话」与「临时」（仅对下一条消息生效）之间切换，或复用 `tier/<id>` 语义模型档位。
- **[新话题](docs/guides/daily-conversation.md#一开新话题与设置起始环境)**。每个窗口只有一个未发送的新话题。切换项目时在原标签继续写，关闭标签或刷新页面会丢弃输入。发送第一条消息时才创建会话。
- **我的助手** 打开个人空间中最近更新且符合条件的 `@assistant` 会话。还没有时，进入个人空间待命页。点「关联」→「全局」查看进展和待答请求。
- **[会话协作](docs/plugins/collaboration.md)**。选中文字或打开输入框「＋」，可以临时问或单独讨论。写好问题后点「临时问」即可直接提问。讨论可选项目、新建或已有会话，结论按需带回。需要派工时，直接在当前对话说明要交给另一个会话的工作，助手会整理背景、目标和验收要求。从「关联 → 历史记录」搜索请求和回复、核对结果或交接。
- **[项目](docs/plugins/projects.md)** 是唯一的系统必需插件。每个会话都属于一个项目。可以直接在个人空间（`personal`）聊天，也可创建其他项目，设置指令、资料和工作区。移动会话后，目标项目可检索完整历史，执行环境保持不变。「全部会话」可跨项目浏览。
- **侧栏整理、搜索预览、外观与单手移动底栏** 支持置顶和 `F2`/双击重命名。命令面板可以定位当前会话。在侧栏底部「更多工具」菜单或手机底栏「设置」里打开「偏好设置」，调整主题、界面密度、正文字号、语言和后台通知。按 `⌘/Ctrl+K` 支持中文全拼/首字母检索，按 `Alt+P` 在命令面板右侧直接预览文件或会话，支持就地重命名与带撤销提示的归档。窄屏（`<= 860px`）底栏依次为「会话 · 标签页 · 新建 · 应用 · 设置」。点「新建」左侧的「标签页」打开紧凑切换器的「已打开」列表，切换或关闭页面。点「新建」可以开启会话，启用笔记插件后也可以从任意页面新建笔记。软键盘弹出后，改点顶栏的标签页数量，打开同一个切换器。点「会话」直接打开列表，关掉抽屉仍在原页面。点抽屉顶部的「会话总览」可管理全部会话。
- **长任务与产物检索**：命令执行超时上限支持到 30 分钟（默认 2 分钟），超长输出自动溢写为可按关键字检索跳转的文本产物（`read_artifact` 单次分页上限 32 KiB）。
- **全键盘无鼠标操作**：按 `F6` / `Shift+F6` 在侧栏、主内容区与工作台之间循环焦点，列表和卡片只用方向键漫游，`Esc` 按层次一次退出一层，进了终端也能用 `F6` 出来；按 `⌘/` 查看随当前页面变化的快捷键总览。

| 快捷键 / 命令 | 用途 |
| --- | --- |
| `⌘K` / `Ctrl+K`（`helmx omnibox search`） | 全局搜索消息、工作区文件、页面与命令（`Alt+P` 预览） |
| `⌘⇧O` / `Ctrl+Shift+O` | 开始新话题（在待命页连按可切换角色） |
| `Alt+↑` / `Alt+↓` | 切到上一条 / 下一条会话，焦点直接落回输入框 |
| `F6` / `Shift+F6` | 在侧栏、主内容区与工作台之间正向或反向切换焦点 |
| `Alt+[` / `Alt+]`、`Alt+W`、`Alt+Shift+T` | 切换标签 / 关闭当前标签 / 重新打开刚关闭的主标签 |
| `Ctrl+.` / `/plan` | 切入只读计划模式 |
| `Ctrl+Shift+/` / `/btw <问题>` | 在工作台发起不写入主历史的临时问（支持多轮追问、一键转正或随时销毁） |
| `Ctrl+L` / `⌘J`（`Ctrl+J`） | 切换模型 / 展开或收起右侧工作台 |
| `↑`（空草稿）/ `Esc × 2` | 撤回排队消息或编辑历史 / 中止当前回合 |
| `⌘/` / `Ctrl+/` | 查看完整快捷键列表 |

[日常对话指南](docs/guides/daily-conversation.md) · [全键盘操作指南](docs/guides/keyboard-first.md) · [导航与分屏约定](docs/conventions/web-navigation.md)

## 先规划，再执行

输入 `/plan` 或按 `Ctrl+.`，将顶层会话切入只读调研模式：助手仅读取文件、跑只读命令（含只读 `run_action` 查询）并提出澄清问题，在右侧「执行计划」面板草拟并支持直接修改方案；批准后归档 `plan-v<N>.md` 并恢复写工具，还可选带摘要开启干净新上下文或切换专用执行模型。[计划模式](docs/plugins/plan.md)

**把当前对话交给另一个角色**：`/handoff [@<角色>] <目标>` 把当前对话交给该角色下的一个新顶层会话；角色缺省为当前会话的 Profile。给了目标时，助手围绕目标起草一份可编辑开场，并标注对应的对话条目，你确认或改完才创建会话；已有计划只以按目标筛选的摘录进入，不整份复制。不给目标时，当前计划或最近几轮的中性摘录直接交接，不调用模型。开场是模型对一段有界对话的摘要，确认前请核对。

## 多智能体编排：Swarm 与工作流

- **Swarm 对等协同看板（`/skill:swarm`）**：在共享 `#seq` 看板上按需拆分任务。写作者各持独立 Git worktree，只读审查者直接检视分支 diff 并退回修改（按需 `wake` 唤醒），仅在受阻或交付时唤醒主控。[Swarm 实战](docs/getting-started/orchestration-guide.md) · [Swarm 手册](docs/plugins/swarm.md)
- **确定性 JavaScript 工作流**：用 `parallel`、`phase`、`agent`、`goal` 与 `gate` 测试门禁固化稳定流水线。引擎逐条记录调用流水，失败续跑或 Hub 重启后自动复用已完成步骤，不重复执行非幂等动作。[第一个工作流](docs/getting-started/first-workflow.md) · [JavaScript 编排 API](docs/workflows/dsl-guide.md)

| 当你需要…… | 使用 |
| --- | --- |
| 先安全调研、人工改完方案再批准动手 | 计划模式（`Ctrl+.` / `/plan`） |
| 把当前对话交给另一个角色，目标先过目再建会话 | `/handoff [@<角色>] <目标>`（[计划模式](docs/plugins/plan.md)） |
| 在当前对话里直接改代码，但改动要落在隔离工作树（不派子代理） | `worktree_attach_current`（[受管工作树](docs/plugins/worktree.md)） |
| 让当前助手规划和验收，由一名子代理负责实施与返工 | [主导执行（`/skill:lead`）](docs/plugins/workflow.md#lead) |
| 把单个边界清晰的子任务交给独立助手 | `subagent`（[工作流手册](docs/plugins/workflow.md)） |
| 多成员动态分工、互相审查与往返修改 | Swarm（`/skill:swarm`） |
| 在主对话、工作树或 Swarm 中使用外部 ACP 编码代理（`claude-agent-acp` / `codex-acp` / `agy` / `grok` / 自定义 CLI） | `model: "acp/<id>/<modelId>"`（[外部 ACP 代理](docs/plugins/acp.md)） |
| 固化可重复流水线、测试门禁与断点续跑 | 在对话中 `@` 工作流或执行 `helmx workflows run`（[工作流说明](docs/plugins/workflow.md)） |
| 按定时计划或外部 HTTP 事件运行工作流预设、投递会话 | Cron 与 Webhook（[触发器手册](docs/plugins/triggers.md)） |

## 免入站 SSH 的跨机器执行

让 [AI 办理节点接入](docs/getting-started/installation.md#让-ai-办理接入)时，在目标设备运行 `helmx-node prepare <nodeId> --hub <url> --json`，把输出交给 Helmx。令牌留在设备上，登记后运行 `helmx-node service install`。

在 Linux、macOS 或 Windows 机器上安装 `@helmx/node`，并用 Hub 签发的一次性令牌（`helmx nodes issue <nodeId>`）接入：

```bash
npm install -g @helmx/node
helmx-node service install --hub 'https://hub.example.com' --token '<nodeId>:<secret>'
```

节点主动出站连接 Hub，远端机器无需开放入站 SSH。可为会话或项目工作区选择节点，在本地或远端 Linux / macOS / 原生 Windows 节点直接拉起跨节点持久交互「**终端**」（POSIX 节点经隔离 `tmux`、Windows 节点经隔离 `psmux` 承载 Shell 及 `agy` / `claude` / `codex` 等 CLI Agent，断网、Hub 重启与节点升级不掉进程），通过持久「端口映射」规则或 `helmx nodes forward` 访问远端服务；节点默认跟随 Hub 版本自动升级，具备稳定在线等待与有界重试（支持 `helmx nodes retry-upgrade <nodeId>` 手动触发）。[安装与节点配置](docs/getting-started/installation.md) · [跨节点持久终端](docs/plugins/terminal.md) · [跨机器节点与运维](docs/guides/remote-nodes-and-ops.md)

## 角色、技能与长期记忆

- **智能体角色（Profile）**。配置提示词、模型偏好、技能、引导词和访问限制。角色资料支持文件和引用。切换角色保留当前项目、节点与工作目录。
- **跨节点技能发现与统一 `@` 上下文引用**：同名技能依次选择托管技能、项目技能（在当前 Git 工作树内继承 `.helmx/skills` 和 `.agents/skills`）、执行节点技能与 Hub 全局技能；在任意输入框键入 `@` 即可按分组选取跨角色点名、工作区文件（`core:workspace`）或插件上下文引用（`helmx.context-resolver`）并以结构化胶囊随消息提交（支持 `helmx send --references`）。
- **记忆与 Dream**。启用 Memory 后，同项目的顶层会话共享项目记忆，个人空间也一样。跨项目偏好可显式写入角色记忆。Dream 按所属项目整理符合条件的输入。
- **召回历史先核对再复述**：助手跨角色检索过往对话时，内置 `conversations` 技能要求它在复述前核对命中是否在最近一次 `/clear` 之前、之后有没有被纠正或撤销、「测试通过」这类说法背后有没有真实工具结果——核对不了的要标为未验证。
- **内置多笔记本与 AI 知识中枢**：通过受管 `notes` 助手随手记笔记（跨仓库 `@notes` 召回）或用 `/capture` 或会话右上角「···」里的「沉淀到笔记」静默提炼任意对话为带来源链接的笔记（验证证据只引用对话里真实跑过的工具结果），无侵入挂载本机或在线远端节点文件夹（兼容 POSIX / Windows 路径，如 Obsidian 库、项目文档）平权读写（`helmx notes add-vault --node-id <id>`）；由插件隔离 SQLite FTS5 驱动全库秒搜与纯标准 Markdown 反向链接（远端节点离线不误删缓存索引），并支持阅读/编辑态大纲与统一划词问 AI（编辑态先保存标题与正文再退回阅读并带选区引用开启分屏待命页，不自动发送）、编辑态 `[[` 补全、及手动初始化 Git、查看历史与恢复版本。还可以把一条回答存为可编辑的笔记，选中多处原文分别批注，一次发回会话，随后查看 AI 对原文的改动。[笔记手册](docs/plugins/notes.md)

[角色、技能与长期记忆](docs/guides/profiles-skills-memory.md)

## 交互卡片、全栈微应用、触发器与聊天渠道

- **[在手机上试用网页原型](docs/guides/daily-conversation.md#html-preview)**。让助手把 HTML 文件或含 `index.html` 的 ZIP 放进回答里的原型卡片。直接切换方案，按需运行可信脚本。在桌面端可以把原型固定到工作台，边看边改。
- **在对话里看图解、试方案**。让助手用[视觉卡片](docs/plugins/visual.md)画 HTML 原型或 SVG 图解，用[交互卡片](docs/plugins/openui.md)调整参数、筛选表格、提交表单。助手可以一次提交并校验卡片。你可以检查窄屏布局，或把卡片固定到当前会话的工作台。
- **开发全栈微应用**。使用 `plugin-dev` 技能为应用添加后端路由、工作台或独立页面，在「扩展插件中心」管理内置和外部插件。
- **定时任务与 Webhook**：支持按 Cron 计划或防重放签名 Webhook（`x-helmx-timestamp` + `x-helmx-delivery-id`）在隔离或专属自动化会话中触发执行。
- **外部聊天渠道（`ctx.humanChannel`）**：可将微信、飞书、Telegram、Discord 等插件接入为「人类交互渠道」，消息以人类身份进入会话并标出来源，直接在聊天软件里使用 `/new`、`/clear`、`/compact`、`/retry`、`/stop`、`/fork` 与问答回复。

[聊天渠道与微应用](docs/guides/channels-and-apps.md) · [Cron 与 Webhook](docs/plugins/triggers.md) · [插件开发实战](docs/plugins/plugin-development.md)

## 五端契约一致与安全边界

通过[资源授权策略](docs/guides/resource-access.md)限制会话、节点、项目、笔记或工作流的操作。直接调用笔记 `read_text`、`save` 时请先[绑定动作契约](docs/cli/reference.md#action-契约-v1)。升级前请检查[数据格式和启动顺序](docs/guides/remote-nodes-and-ops.md#4-数据基线与更新失败处理)。

在扩展插件中心启用[隐私掩码](docs/plugins/privacy.md)，可预览脱敏规则、按供应商控制发送内容，并授权指定的文件写入和命令使用原值。插件默认关闭。

通过 `ctx.action` 声明的能力会自动映射到 HTTP 接口、`helmx` CLI 子命令（`--json`、`--current`、`helmx conversations get --view compact`）、智能体 `run_action`（支持 `discover: true` 与 `describe: true`）、工作流与 Web 界面（可在「扩展插件中心」查看内核能力目录）。

Helmx 采用单管理员账户。插件与 shell 命令均以执行进程的系统权限运行；`SecretStash` 确保已登记凭据与受管令牌不落库、不进模型上下文与 SSE 流，`ownedBy` 区分前台与自动化会话，项目归属不限制跨项目协作。项目处于快速演进期，接口与数据格式可能随版本调整。

- [文档目录](docs/README.md) · [快速上手](docs/getting-started/index.md) · [CLI 命令参考](docs/cli/reference.md) · [架构总览](docs/architecture/overview.md)
- [参与开发](AGENTS.md) · [MIT 许可证](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
