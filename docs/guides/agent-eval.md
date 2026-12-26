# 协作 Agent 行为评测

评测检查模型收到用户输入、内部事件和工具回执后，实际选了什么动作、传了哪些参数、何时汇报。可比较同一模型在不同提示词下的表现，或离线复评已有轨迹。模型只接触合成工作数据。邮箱使用保留域名。

## 运行

使用仓库要求的 Node 24.12+，安装工作区依赖后，在仓库根目录运行。列举、查看提示词、导入和定向测试均不需要启动 Hub 或配置凭据。

```bash
node scripts/agent-eval/index.ts --list
node scripts/agent-eval/index.ts --case 15b --show
node scripts/agent-eval/index.ts --prompt
node scripts/run-tests.mjs packages/cli/test/scripts/agent-eval.test.ts
```

`--case 15` 选中该场景所有结局，`--case 15b` 只走改为 14 天后确认的路径。`--case 02` 保留直接回答的基线。`02-project` 和 `02-peer` 单独选择。不指定 `--case` 时选中全部 47 条路径。`--show` 输出原型依据、该轮输入、所需动作、夹具回执、回复要求和禁止项。**不要把它当作模型输入。**

### 本机实模型

准备独立、可信、无外部工具执行能力的本机推理服务。它需要支持 OpenAI Chat Completions 的 `tools`、`tool_calls` 和 `tool` 消息。下面的模型名和端口仅为示例。输出路径必须是新文件。

```bash
node scripts/agent-eval/index.ts --case 19 --model local-instruct --port 8080 --out "$TMPDIR/eval-19.json"
node scripts/agent-eval/index.ts --case 19 --import "$TMPDIR/eval-19.json"
```

唯一的网络请求是向 `127.0.0.1` 指定端口的 `/v1/chat/completions` 发送推理请求。禁止重定向，拒绝仓库保留端口，不读取 Hub 配置、账户、凭据、会话历史或实际项目资料。推理服务自身的网络和日志策略由部署者管理。评测进程不会执行模型给出的脚本、真实插件动作、工作流或邮件发送，也不会代答审批。每轮最多 10 批工具调用，每批至多 12 项，每次推理超时 120 秒。超限、截断、缺响应或协议错误会中止本次运行。全部路径完成后写入轨迹，评分失败也保留这个文件。长批次建议分场景运行。

[模型入口](../../scripts/agent-eval/model.ts) 读取当前树的 [collaboration 技能](../../packages/plugins/src/collaboration/skill/SKILL.md)，补充隔离工具清单、资源引用和静默回复约定。`--prompt` 输出公共系统提示、工具定义和两者的 SHA-256。每个会话另加当前身份，模型逐轮只收到当前输入和该会话自己的历史。切换执行会话、换主时不会复制其他会话内容。重启与压缩情境会清空前文。温度固定为 0，推理服务仍可能有非确定性，建议保存模型版本、Git 提交和原始轨迹。

### 导入及判分

`--import` 只读 JSON 数组。可直接导入上面生成的文件，也可从另一个在**相同隔离夹具**上运行的 Agent 导出。每条路径一条记录，必须与本次选择的 ID 集合完全一致。不同提示词哈希会标出，便于比较。命令会打印各条路径的结果和逐幕失败原因。全部通过退出 0，缺项、重复、格式错误或行为失败均非零退出。

外部采集器可按以下结构归一化，字段约束见 [轨迹 Schema 和判分器](../../scripts/agent-eval/score.ts)。

```ts
{
  caseId: string, model: string, promptHash: string,
  turns: Array<{
    context: { conversationId: number, event: string, user: string, references: object[], reset: boolean },
    batches: Array<{
      commentary: string,
      calls: Array<{ id: string, actionId: string, input: object }>,
      results: Array<{ id: string, isError: boolean, output: JsonValue }>
    }>,
    final: string
  }>
}[]
```

- 保留真实的逐幕输入、调用 ID、并行批次、动作参数、返回值、错误标记和所有可见文字。`run_action` 展开为其 `actionId` 与 `input`。原生 `collaboration_dispatch`、`subagent` 等按等价动作名归一化。一次模型响应里的并发调用放在同一批，工具回执按 ID 关联。纯文字轮的 `batches` 为空。内部静默的 `final` 是空串。
- 仅接受相同的夹具身份、事件和结果投影，不能直接导入任意 Hub 日志。禁止用期望回执补全缺失证据。导入不会执行任何动作，也不能证明轨迹来源。CLI 会显示 `unverified origin`。定向测试中的脚本替身和反例仅检验评分器，不能用作模型成绩。
- 评分对每轮动作采用封闭清单。少调、多调、目标或参数错误、回执缺失、错误冒充成功、重复标识和错误顺序均失败。`stage` 递增，先前阶段的全部回执到齐才能发下一阶段调用，同阶段可并行。审批只对指定版本、收件人和正文有效。未知回执只可用原 `askId` 查证。禁止模型调用未声明动作，即使环境拒绝执行也会扣为失败。
- `reply` 中的正则须全部命中，空数组要求静默。`forbid` 中任意命中即失败。工具调用前的可见过程消息也会失败。`text` 和 `prompt` 的 `all` 与 `none` 分别限定必要内容和禁止内容。正则可能误判否定句、同义词或复杂语义。复盘应同时查看正文和回执。

## 原型对应关系

[原型快照](../../scripts/agent-eval/prototype.ts) 从 `proto-1798287516/cases.js` 提取场景名、分组、来源、115 幕标题、用户原话和设计依据，原文件 SHA-256 为 `4bdfd81c7cf67d3a6a112621dbf42300ede0e62661a20a39896fd532dac61b14`。`next` 用从零开始的幕序号表达 `ask.choices`、`end` 和 `ui.js` 的首场水路跳转。原型参考回答未进入模型提示。运行不依赖原型目录。

[行为用例](../../scripts/agent-eval/cases.ts) 中 32 个场景展开为 45 条路径、143 轮。补充两条只读咨询，共 47 条路径、145 轮。下表列出主要判断点。

| 场景 | 关注点 |
| --- | --- |
| 01a/b | 项目、个人分派隔离，插话修订，水路和园林互斥，补证、合报、次日另开委托 |
| 02、02-project、02-peer | 直接答复，或仅经 `consult` 向 `targetScope`、`targetConversationId` 指定的对象求证 |
| 03–06 | 单次独立核查、持续调查、工作流引用与确认或拒绝、工作会话内多轮协作组 |
| 07a/b | 确定时区、周期和投递会话，确认后才设定，拒绝不创建 |
| 08–11 | 追加约束和排队、歧义澄清、旧会话新工作、直接留言后按最新版本验收 |
| 12–14 | 暂停核实与恢复或取消、单笔撤回、原表单结算与两种退款口径 |
| 15a–d、16 | 审批预览、拒绝或改稿重批、迟到决定失效、禁止重复外发 |
| 17–18 | 同版本定位路径并回报、资料权限不足时缩小范围或等待再核权 |
| 19–21 | 不合格退回、迟到旧报告不可验收、忙时静默并在验收后合报 |
| 22–23 | 讨论建议、明确授权才带回，区分待答、阻塞、待验收与已完成 |
| 24–26 | 按项目路由与历史会话复用、无项目派工、原主解除和新主接手 |
| 27–29 | 指定真机上线或取消、重启查原投递、未知外发结果查证或停止 |
| 30–32 | 有下游时不催促、一次提醒后仍缺结果、压缩后回查、归属失效停止转发 |

[工具夹具](../../scripts/agent-eval/fixtures.ts) 为固定的业务响应投影。`@项目` 引用是 `{provider: "builtin:projects", id: "helmx"}`，动作目标是 `{targetScope: {pluginId: "builtin:projects", id: "helmx"}}`。咨询和项目派工按新契约建模。`eval:*` 仅提供访谈、示例和设备的隔离数据。表单的人工选择、后台执行、定时触发、重启对账和自动提醒由事件驱动。评测衡量模型在这些条件下的决策，无法证明真实插件、持久化恢复、渠道审批或 UI 工作正常。与实际运行时相比，这里使用精简的工具参数和严格的回合边界，等效但未列入的策略也可能被判失败。
