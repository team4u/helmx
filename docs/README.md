# Helmx 文档中心

Helmx 当前版本为 `v0.8.0`。首次接触 Helmx，按「快速上手」完成本机启动并发出第一条消息；想看它能帮你做成哪些事，直接读「场景实战」；日常高频用法见「使用指南」；查具体功能契约或开发扩展插件，按下方目录进入对应手册。

## 1. 快速上手

| 文档 | 适合场景 |
| --- | --- |
| [安装并发出第一条消息](getting-started/index.md) | 5 分钟启动 Hub、配置默认模型并在项目目录开始首次对话 |
| [安装、节点接入与运维配置](getting-started/installation.md) | npm / Docker / 源码部署、系统服务（`linger` 与就绪检查）、静默升级与[由 AI 登记远端节点](getting-started/installation.md#让-ai-办理接入) |
| [Swarm 实战与编排选型](getting-started/orchestration-guide.md) | 用 `/skill:swarm` 组织多助手分工、worktree 隔离与互审，及各类编排方式对比 |
| [第一个 JavaScript 工作流](getting-started/first-workflow.md) | 编写、运行并行翻译示例并从失败断点续跑 |

## 2. 场景实战

每篇是一个完整的任务：在界面上点哪里、对助手说什么、屏幕上出现什么、怎么确认做成了，以及哪里容易卡住。全部 12 个见[场景实战总览](scenarios/README.md)，先看三个最常用的：

| 场景 | 你会遇到的事 |
| --- | --- |
| [排障结论的存取闭环](scenarios/notes-knowledge-loop.md) | 排查结论散在几十轮对话里，下次还得重查 |
| [CI 失败自动修](scenarios/ci-autofix.md) | 半夜合并后 CI 挂了，早上才看到 |
| [先看方案再放手](scenarios/plan-swarm-merge.md) | 大改动不想一句话就让它开改，也不想同时盯几个助手 |

## 3. 使用指南

按功能划分的操作手册：

| 指南 | 覆盖内容 |
| --- | --- |
| [日常对话与工作台体验](guides/daily-conversation.md) | 移动端新建会话与笔记、标签页与输入工具、移动端标签切换与活动、桌面全局活动、主标签与工作台之间移动页面、锁定工作台、临时详情、插话与排队、队列撤回与编辑重发、分叉、失败原地续跑、`ask_user`、历史问答与大纲导航、按需读取执行详情、文件与 Diff 预览、图片/图表灯箱、目录浏览、`Mod+K` 拼音/工作区检索与 `Alt+P` 预览 |
| [预览 HTML 原型](guides/daily-conversation.md#html-preview) | 在正文卡片中切换方案、在手机上运行交互、打包多页网站、在工作台切换视口宽度 |
| [全键盘操作指南](guides/keyboard-first.md) | `F6` 焦点区域循环与高亮、侧栏整理/方向键漫游、标签切换与找回、`Esc` 分层退出、弹窗与抽屉焦点闭环、「当前视图」裸键与终端逃生舱 |
| [角色、技能与长期记忆](guides/profiles-skills-memory.md) | Profile 定制、[角色文件与引用](guides/profiles-skills-memory.md#profile-resources)、工作目录护栏、跨节点技能发现与父目录继承、`@` 点名协作与 `/handoff` 目标交接、`MEMORY.md` 与每日 Dream 整理 |
| [聊天渠道、卡片与微应用](guides/channels-and-apps.md) | 微信/飞书/Telegram/Discord 等人类交互渠道（`ctx.humanChannel`）、` ```ui ` 交互卡片（状态、刷新、表格图表联动、`validate_spec`）、Mermaid 与 `plugin-dev` 微应用 |
| [配置资源授权](guides/resource-access.md) | 本机策略文件、角色和组、归属链、热撤权、配置损坏恢复与接入范围 |
| [跨机器节点、端口映射与运维](guides/remote-nodes-and-ops.md) | `@helmx/node` 无 SSH 接入、持久/临时端口转发、节点自动升级与重试、Hub 后台备包切换与离线变更日志 |

## 4. 内置插件手册

Helmx 内置 27 个插件，隐私掩码默认关闭，其他插件默认启用。仅 Projects 是系统必需插件，其他插件可在「扩展插件中心」按需启停。停用后对应的工具、动作、命令、受管技能与界面贡献同步消失。

### 协同与编排（8 个）

| 插件 | 文档 | 定位 |
| --- | --- | --- |
| `builtin:collaboration` | [会话协作](plugins/collaboration.md) | 直接通信、指定消息回复、关联历史、交接、临时咨询、项目通知、带回结论、持久等待与[外部操作回执](plugins/work-effects.md) |
| `builtin:projects` | [项目](plugins/projects.md) | 个人空间、会话归属与移动、默认角色、项目工作区与共享资料 |
| `builtin:plan` | [计划模式](plugins/plan.md) | 只读调研、澄清问答、可编辑执行计划、`AskDoc` 审批归档、可选新上下文/执行模型交接与 `/handoff` 目标驱动可编辑交接 |
| `builtin:swarm` | [Swarm 对等协同](plugins/swarm.md) | 会话内按需建组、共享 `#seq` 看板交接、事件驱动唤醒与工作树隔离协同 |
| `builtin:acp` | [外部 ACP 代理](plugins/acp.md) | 显式配置的外部 ACP 编码代理（`agy` / `grok` / `generic`），单轨接入 `subagent` / `SubagentWorkflow` / `worktree` 与 Swarm `/api/mcp` 异构协作 |
| `builtin:workflow` | [工作流与子代理](plugins/workflow.md) | [主导执行（`/skill:lead`）](plugins/workflow.md#lead)、`@` 工作流引用与运行确认、`subagent` / `SubagentWorkflow`、运行账本与故障恢复 |
| `builtin:worktree` | [受管工作树](plugins/worktree.md) | 当前会话原地取得 / 释放隔离 Git worktree（不派子代理），按仓库加锁分配、租约跟踪与六步安全清理 |
| `builtin:changes` | [改动检视](plugins/changes.md) | 工作台只读「改动」面板与分屏 diff 检视（支持主工作区与受管工作树切换） |
| `builtin:steps` | [步骤清单](plugins/steps.md) | 输入框上方实时步骤清单，全部完成后自动收起，含失败项则保留 |

### 智能体与模型（9 个）

| 插件 | 文档 | 定位 |
| --- | --- | --- |
| `builtin:mentions` | [提及与引用](plugins/mentions.md) | 统一 `@` 角色、工作区文件、当前会话产物与会话结构化引用补全、解析与协作目录注入 |
| `builtin:memory` | [长期记忆](plugins/memory.md) | 角色和项目各自独立的 `MEMORY.md`、`update_memory` 工具与每日 Dream 自动整理 |
| `builtin:notes` | [笔记](plugins/notes.md) | 内置 `notes` 个人知识中枢：本机与远端节点多笔记本平权挂载、隔离 SQLite FTS5 全文检索（离线保缓存）与标准 Markdown 反向链接、AI `/capture` 静默沉淀（有界脱敏材料，验证引用只锚定对话中真实存在的工具结果）、回答转笔记、划词问 AI、多处批注一次发送、查看改动、手动初始化 Git、查看历史与恢复版本 |
| `builtin:tiers` | [模型档位](plugins/tiers.md) | `tier/<id>` 语义模型档位、可复用模板、符号继承与「会话 / 临时」作用域配合 |
| `builtin:magpie` | [Magpie 网关](plugins/magpie.md) | Magpie 模型目录同步、配额状态展示与供应商详情页网关设置 |
| `builtin:privacy` | [隐私掩码](plugins/privacy.md) | 默认关闭。敏感文本识别、规则预览、按供应商配置、授权使用原值和命中回执 |
| `builtin:follow-up` | [回复预测](plugins/follow-up.md) | 在最新回答下预测用户接下来可能发送的消息，点击填入当前草稿 |
| `builtin:title` | [会话标题](plugins/title.md) | 首轮对话后静默自动命名与 `/title` 按需重命名 |
| `builtin:btw` | [临时问 (/btw)](plugins/btw.md) | 不写入主历史的临时问（右舞台原生多轮对话、独立工具目录、一键转正或自动回收） |
| `builtin:token-speed` | [Token 速率](plugins/token-speed.md) | 基于模型原始流计量的实时解码速率与首字延迟显示（失败或中止回合自动清零） |
| `builtin:context-receipt` | [上下文回执](plugins/context-receipt.md) | 每次模型请求的四桶上下文结构拆解、Prompt Cache 前缀漂移诊断与历史比对 |

### 卡片渲染、自动化与运维（6 个）

| 插件 | 文档 | 定位 |
| --- | --- | --- |
| `builtin:visual` | [视觉卡片](plugins/visual.md) | 展示静态图文、SVG 和按需运行的 HTML 演示，支持导出和固定 |
| `builtin:openui` | [交互卡片](plugins/openui.md) | 预检后展示可交互的表格、图表和表单，在工作台重开并调整参数 |
| `builtin:mermaid` | [Mermaid 图表](plugins/mermaid.md) | 对话内流程图、时序图等矢量渲染与全屏缩放灯箱预览 |
| `builtin:triggers` | [Cron 与 Webhook](plugins/triggers.md) | 定时调度与防重放签名 Webhook（`x-helmx-timestamp` + `x-helmx-delivery-id`），支持会话投递或独立执行工作流预设 |
| `builtin:port-forward` | [端口映射](plugins/port-forward.md) | Hub 到计算节点的持久化 TCP 端口转发规则与 `port-forward` 受管技能 |
| `builtin:terminal` | [跨节点持久终端](plugins/terminal.md) | 零原生依赖的跨节点持久化交互 Web 终端（隔离 `tmux -C`）、`shell`/`agy`/`claude`/`codex` 预设、三轴状态角标与 `terminal` 受管技能 |
| `builtin:skill-kits` | [伴生技能套件](plugins/skill-kits.md) | `helmx/kit.json` 伴生套件五态对账、`kits-state.json` 基线账本、两级密钥门禁脱敏导出与 `skill-kits` 受管技能，通过 `builtin:skill-kits.status`、`record`、`export` 及动态 CLI 调用 |

### 插件系统与开发指南

- [插件系统总览与契约](plugins/overview.md)：内置插件全景、`definePlugin(ctx)` 多端动作映射、`ctx.host` 权限域与双阶段停用防护。
- [插件与微应用开发实战](plugins/plugin-development.md)：使用 `plugin-dev` 自包含技能与 `helmx plugins init` 构建插件、微应用及 `ctx.humanChannel` 外部聊天渠道。

## 5. 工作流、CLI 与架构开发

### 工作流与命令参考

- [JavaScript 编排 API](workflows/dsl-guide.md)：确定性沙盒、`agent` / `goal` / `parallel` / `workflow` 原语与编排示例（[cross-review.js](workflows/examples/cross-review.js) · [module-dev.js](workflows/examples/module-dev.js) · [arch-master.js](workflows/examples/arch-master.js)）。
- [Git Worktree、测试门禁与清理](workflows/worktree-and-gate.md)：隔离工作树分配、`gate` 命令门禁、合入顺序与安全清理条件。
- [运行记录、断点续跑与重启恢复](workflows/journaling-recovery.md)：调用流水前缀复用、非幂等动作重放边界与 Hub 重启无感恢复。
- [CLI 命令参考](cli/reference.md)：`helmx` 与 `helmx-node` 全量命令、参数及 `--json` / `--current` 约定。

### 架构与工程规范

- [微内核架构总览](architecture/overview.md)：单向包依赖、机制与策略分离及进程边界。
- [Helmx 1.0 基础架构设计](architecture/20261230%20Helmx%201.0%20基础架构设计文档.md) 讨论资源身份、共享接口、授权与作用域、契约版本、数据升级与恢复。[三模块原型验证](architecture/resource-prototype.md)记录第二阶段实验。[第三阶段实施报告](architecture/resource-implementation.md)列出已接入的路径、破坏性变化、验证结果和上线边界。
- [EnvFabric 跨节点执行](architecture/envfabric.md)：出站连接、单 RPC 目录树快照、受控跨节点文件系统（`ScopedNodeFs`）、[版本化文件编辑](architecture/envfabric.md#版本化文件编辑)、只读 Git 历史与附加快照、命令执行、节点自动升级策略与 TCP 隧道。
- [持久会话状态机与安全边界](architecture/pi-durable.md)：全平权协作边界（`human` / `helmx` 分类、`self_mutation_forbidden`）、分叉血缘（`forkedFrom`）、CAS 乐观锁、`SecretStash` 机密隔离与审批流程。
- [生命周期 Hook 与全界面扩展点](architecture/extension-points.md)：后端 4 个 Hook 与前端 `ctx.ui` 10 种扩展点（含 8 个宿主插槽）。
- [AskDoc 文本通道接入](architecture/ask-doc-channels.md)：文本通道如何通过结构化问答推进审批流。
- [Web 前端组件与样式约定](conventions/web-frontend.md) · [Web 导航与分屏约定](conventions/web-navigation.md)：设计系统、外观密度/字号偏好、零 Emoji、Hash 唯一路由、新话题切换与首发重试、工作台锁定与移动端单手底栏规则。

### 仓库协作、发布与归档

- [协作行为评测](guides/agent-eval.md) 覆盖 32 个基础场景和补充用例的多轮工具调用、结果和反例。[中文记忆评测](guides/agent-eval.md#中文记忆评测) 检查偏好写入、修订、遗忘与跨会话召回。两者都支持隔离推理和导入轨迹。

- [仓库开发约定](../AGENTS.md) · [多工作树本地验证](conventions/verification.md) · [发布流程与三制品流水线](releasing.md) · [历史资料归档](archive/README.md)
