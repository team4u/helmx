# Swarm 实战与编排选型

当任务需要边做边调整分工、由不同助手交叉核对并互相修改时，使用 Swarm 在同一张共享看板上协同是最直接的方式；当步骤已经固定且需要反复运行或严格测试门禁时，则适合写进 JavaScript 工作流。从计划到合入的完整走法见[先看方案再放手](../scenarios/plan-swarm-merge.md)。

```mermaid
flowchart LR
  User["用户发送 /skill:swarm"] --> Coord["主控会话 (建组与拆解)"]
  Coord -->|"readwrite + worktree"| Writer["写作者 (独立分支修改)"]
  Coord -->|"readonly + inherit"| Reviewer["审查者 (检视分支 diff)"]
  Writer -->|"handoff #seq (wake: true)"| Reviewer
  Reviewer -->|"review #seq (退回修改)"| Writer
  Reviewer -->|"done #seq (wake: true)"| Coord
  Coord -->|"验收合入与结单清理"| Done["合并目标分支并归档工作树"]
```

## 在项目里开始一次 Swarm

打开一个顶层人类会话，把工作目录设为 Git 仓库。**先提交希望成员看到的基线**——受管 worktree 从最新提交创建，当前工作区未提交的改动不会带入成员工作树。确保 `builtin:swarm` 与 `builtin:worktree` 已启用（二者均默认启用）。 [受管工作树](../plugins/worktree.md)

发送如下指令（把需求换成你仓库里的实际模块）：

```text
/skill:swarm 把 CSV 导出改成流式下载。先找出导出接口和页面入口，和我确认要保留的行为。后端和前端各用独立的 Git worktree。请一位审查成员对照两边的改动，检查错误响应、取消下载和相关测试。审完把分支交给我，等我确认再合入。
```

主控会话会建立协同编组（`swarm_create_group`）并分配命名角色。在任务里说清**谁改哪些文件**、**什么算完成**以及**合入时机**，能省掉大量来回沟通。

> [!NOTE]
> Swarm 组激活期间，主控会话进入单轨协同状态：同一时间只通过 Swarm 看板派工（不再混用普通 `subagent` 或 `SubagentWorkflow`），直到组结单为止。

## 顺着 `#seq` 看板跟进交接

1. **自包含派工与上下文选择**：普通成员冷启动时看不到主控的聊天历史，派工说明会明确文件归属、禁止改动范围、验收标准与下一跳交接对象；需要延续主控调研上下文的成员可用 `forkFrom: 'coordinator'` 分叉启动。
2. **工作树自动上下文与快照**：带 `isolation: 'worktree'` 的写作者在投递 `handoff` 或 `done` 时，看板会自动附上工作树分支、领先提交数和改动文件摘要；只读审查者直接查看对应分支或路径，不修改文件，也不会污染主工作区。
3. **无抄送唤醒（No-CC）**：每条看板消息都有唯一序号（如 `#12`）。同行交接时（例如写作者交审查、审查退回写作者），只 `@` 并唤醒真正需要接手的人（`wake: true`），不抄送主控或旁观者；补充参考信息可用 `wake: false`。主控只在收到 `blocker`、全组停滞 `[stall]` 或成员显式交付 `done` 时自动收到 `<swarm_board_report>` 唤醒。
4. **随时旁观与原地纠偏**：主控输入框旁的进行中托盘和右侧「Swarm」工作台面板展示各成员状态、分支和最近交接（支持 `groupId` 深链并在当前活跃组与最近 50 个已结单组间切换）。点开任意成员即可在抽屉或右侧分屏里查看它的完整会话；成员遇到模型限流或跑偏时，主控可直接原地换模型唤醒（`swarm_switch_worker_model`）或中止后在看板补发纠偏指令，保留原会话与工作树租约。

详细看板协议与故障诊断见 [Swarm 手册](../plugins/swarm.md)。

## 合入分支与结单清理

各成员交付后，先对照审查结论、实际 diff（「改动」面板也可直接看各受管工作树的差异）与测试输出决定如何合入：

- **确认合入并清理**：在主控确认合入目标分支后结单，引擎自动校验合并安全性、释放租约并执行六步清理。
- **保留分支供人工审查**：告诉主控「结单，保留未合入的工作树」（`keepWorktree: true`），工作台会保留路径与分支名。
- **非 Linux 节点提示**：进程占用扫描目前仅支持 Linux；在 macOS / Windows 节点上，未验证占用的干净工作树默认先释放租约并列在待清理清单中，确认没有外部进程占用后可通过 `allowUnverifiedUsage: true` 完成清理。

## 什么时候用哪种编排方式

| 当你的任务是…… | 推荐方式 | 说明 |
| --- | --- | --- |
| 想先查清代码、亲自审改方案后再授权动手 | [计划模式](../plugins/plan.md)（`/plan` / `Ctrl+.`） | 只读调研、澄清问答、`AskDoc` 审批归档，批准后恢复写工具。 |
| 希望当前助手制定方案并检查成果，由一名子代理实施 | [主导执行（`/skill:lead`）](../plugins/workflow.md#lead) | 保留当前主模型，按任务选执行模型，返工续接同一名子代理。 |
| 边界清晰、独立运行即可回报结果的单个子任务 | [`subagent`](../plugins/workflow.md) | 默认单层派生（可通过 `maxSubagentDepth` 显式放开 2~5 层），支持运行中 `workflow_steer` 纠偏。 |
| 分工随时调整、需要写审往返或跨分支并行协作 | [Swarm](../plugins/swarm.md)（`/skill:swarm`） | 共享 `#seq` 看板、按需招人/换模型、对等交接、自动防掉棒。 |
| 步骤固定、要多次复用或带严格测试门禁与断点续跑 | [JavaScript 工作流](first-workflow.md) | 确定性脚本调度 `parallel` / `goal` / `gate`，调用流水支持中断续跑。 |
| 按固定时间计划或外部 Webhook 事件自动触发 | [Cron 与 Webhook](../plugins/triggers.md) | 支持隔离会话与专属自动化会话，Webhook 内置防重放签名校验。 |

工作流可以从仓库自带的真实示例起步：多视角交叉审查见 [cross-review.js](../workflows/examples/cross-review.js)，单模块评估与并行开发见 [module-dev.js](../workflows/examples/module-dev.js)，多模块协同合入见 [arch-master.js](../workflows/examples/arch-master.js)（后两个示例包含实际写入与分支合入步骤，运行前请先通读脚本并核对目标会话的节点、仓库和分支）。

跨机器派工时，只需为会话、Profile 或成员指定节点与绝对路径；要本地直接访问远端节点启动的网页或服务，配合 [端口映射](../plugins/port-forward.md) 使用即可。
