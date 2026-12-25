# 会话协作（`builtin:collaboration`）

可以从任意顶层会话开启独立讨论、跟进问题，或委托另一个会话工作。各会话保留自己的历史、角色、工作目录和输入草稿。使用这些功能无需创建项目。

## 选择下一步

| 想做什么 | 操作 | 保留的上下文 |
| --- | --- | --- |
| 从头开始 | 新话题 | 新输入框，沿用选定的角色和环境 |
| 单独聊一个问题 | 开始讨论 | 可编辑的简短背景、来源会话引用 |
| 回到已有话题 | 继续讨论 | 原会话的历史和草稿 |
| 从历史某一步换个方向 | 分叉会话 | 截至所选位置的会话历史 |
| 临时追问 | [旁支问答](btw.md) | 当前对话里的临时上下文 |
| 请另一个会话独立完成工作 | 委托 | 明确的要求、收件会话和回报关系 |

例如，在架构讨论中说「把远程缓存和依赖治理分开聊，找找之前有没有讨论过」。助手可以查阅历史，在时间线同时给出多个建议。每一项都可单独选择。继续时打开原会话，另开时只预填草稿，首次发送才创建会话。目标已有草稿或手动环境时会保留原内容。提议本身不会执行、派工或加入跟进。

[项目](projects.md)启用时，项目内的新讨论沿用项目归属和默认环境。来源引用只提供回查入口。发送前会重新校验来源，来源已移出时请移除引用并核对准备发送的内容。普通独立会话也能使用讨论建议。

## 跟进和工作结果

在会话顶栏、侧栏或会话总览的会话菜单中加入跟进、标记已解决、重新打开、取消跟进或查看委托记录。侧栏和总览都显示跟进标记。主会话、置顶和有执行动态的会话保留原分组，其他会话按跟进中、最近和已解决排列。执行中的会话可以已解决，执行结束的会话也可以仍需跟进。移动会话、移出或删除项目都保留跟进。分叉不复制跟进和委托关系，删除会话时随会话清除跟进状态。

桌面端在主会话的「更多会话操作」里选「选择会话在右侧对照」，搜索会话或输入编号。右栏锁定、有未保存的内容或屏幕较窄时，菜单会隐藏该入口。时间线上的「查看原文」仍可使用。工作台的「产物」支持预览、下载和引用。关联会话的历史已加载时，「定位到对话」可以打开引用文件的具体消息。

查看多个会话的活动和成果时，明确选定 1–500 个顶层会话，系统会去重并包含它们的执行后代。独立分叉需要显式选入。项目查询使用项目成员作为范围。成果只引用现有文件，排除工具长输出临时文件。来源查证只读每个来源会话最近 60 条记录及有限的索引命中。缺少证据时只给出来源会话，不推测作者和原文位置。

## 委托和回报

- 可以指定已有顶层会话作为目标，包括其他项目中的会话。跨项目委托把明确的工作要求发给目标，目标沿用自己的角色、节点、目录和上下文。不会自动复制来源的项目指令、资料或记忆。
- 未指定目标时创建独立顶层会话。来源属于活跃项目时，新会话加入该项目，可指定角色和项目内的工作目录。需要隔离代码时可使用[受管工作树](worktree.md)。
- 直接委托的回报返回发起会话。项目主会话发起的项目内委托跟随当前主会话。换主后，未投递的回报交给新主会话。跨项目协作仍回到原发起会话。
- 目标忙时默认排队，也可指定 `steer` 或 `reject`。等待人工审批时拒绝新投递。委托输入到达目标后，目标才可回报具体阻塞或最终结果。系统会核验原文条目属于目标会话。原始要求与回报在时间线上分别显示。查看原文可回到证据所在的消息。
- 委托和回报都支持 `requestId`。重试时使用原标识和相同参数。回报先保存再投递，收件人忙碌时保留待投递状态。结束委托会撤回尚在排队的输入，已开始的工作仍需在目标会话停止。
- 收到委托后，目标会话自动加入跟进。用户手动设置的跟进不会因重启而恢复成自动状态。原发起会话已删除时，直接回报会保存在目标会话的委托记录中。若在协作停用期间移出原项目，恢复后会关闭已失去归属的委托，已保存的结果不会投递给错误的项目。

一次性的执行任务可使用[子代理和工作流](workflow.md)。多人持续协商可以使用 [Swarm](swarm.md)。

## CLI 示例

```bash
helmx collaboration suggest_discussion --conversation-id 12 --suggestions '[{"title":"远程缓存","draft":"缓存在哪个节点失效？"},{"title":"依赖治理","draft":"继续上次的依赖分析。","targetConversationId":18}]' --json
helmx collaboration track --input '{"conversationId":12,"tracking":"open"}' --json
helmx collaboration tracking --conversation-id 12 --json
helmx collaboration list_tracking --tracking open --json
helmx collaboration activity --conversation-ids '[12,18]' --json
helmx collaboration artifacts --conversation-ids '[12,18]' --q '设计' --limit 10 --json
helmx collaboration dispatch --source-conversation-id 12 --target-conversation-id 18 --text '核对设计与实现，回报差异' --request-id review-1 --json
helmx collaboration dispatches --source-conversation-id 12 --json
helmx collaboration report --conversation-id 18 --dispatch-id "$DISPATCH_ID" --kind result --summary '已核对，差异见原文' --request-id result-1 --json
helmx collaboration close_dispatch --dispatch-id "$PENDING_ID" --json
```

`track` 的 `tracking` 字段接受 `open`、`resolved` 和 JSON `null`。命令行可用 `--input` 传入完整 JSON 对象。`suggest_discussion` 的 `suggestions` 始终为数组，每次 1–5 项，标题最多 120 字符，正文最多 2,000 字符。原生工具名为 `collaboration_suggest_discussion`、`collaboration_dispatch` 和 `collaboration_report`。Agent 也可以通过 `run_action` 或已授权的 ACP 工具访问相同动作。

## 停用和恢复

停用 Projects 会撤下项目入口和共享上下文。会话协作仍可用于直接讨论、跟进、委托和成果查询。反过来，停用会话协作会撤下对应操作、时间线视图和技能，项目仍可组织会话并提供资料、记忆、历史、执行活动和成果查询。重新启用后按会话和投递凭据对账。
