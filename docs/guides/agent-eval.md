# 协作 Agent 行为评测

中文记忆评测使用独立入口，见[中文记忆评测](#中文记忆评测)。下文的协作场景数量与成绩单独统计。

评测检查模型收到用户输入、内部事件和工具回执后，实际选了什么动作、传了哪些参数、何时汇报。可比较同一模型在不同提示词下的表现，或离线复评已有轨迹。模型只接触合成工作数据。邮箱使用保留域名。

## 运行

使用仓库要求的 Node 24.12+，安装工作区依赖后，在仓库根目录运行。列举、查看提示词、导入和定向测试均不需要启动 Hub 或配置凭据。

```bash
node scripts/agent-eval/index.ts --list
node scripts/agent-eval/index.ts --case 02-history --show
node scripts/agent-eval/index.ts --case 24-personal --show
node scripts/agent-eval/index.ts --case 26 --show
node scripts/agent-eval/index.ts --prompt
node scripts/run-tests.mjs packages/cli/test/scripts/agent-eval.test.ts
```

`--case 15` 选中该场景所有结局，`--case 15b` 只走改为 14 天后确认的路径。`--case 02` 保留直接回答的基线。带连字符的补充路径使用完整 ID 单独选择。不指定 `--case` 时选中全部 56 条路径。`--show` 输出原型依据、该轮输入、所需动作、夹具回执、回复要求和禁止项。**不要把它当作模型输入。**

### 本机实模型

仅连接已确认在本机独立推理、不会转发请求或执行工具的服务。服务需要支持 OpenAI Chat Completions 的 `tools`、`tool_calls` 和 `tool` 消息。模型名和端口须由部署者提供，不能使用生产 Hub、代理或凭据。以下命令在已设置 `TMPDIR`、`LOCAL_MODEL` 和 `LOCAL_PORT` 后运行，输出目录每次新建。

```bash
: "${TMPDIR:?}" "${LOCAL_MODEL:?}" "${LOCAL_PORT:?}"
output=$(mktemp -d "$TMPDIR/agent-eval.XXXXXXXX") || exit 1
status=0
for path in 02-project 02-peer 02-git 02-history 02-temporary 02-fork 24 24-personal 26; do
  node scripts/agent-eval/index.ts --case "$path" --model "$LOCAL_MODEL" --port "$LOCAL_PORT" --out "$output/$path.json" || status=1
done
node scripts/agent-eval/index.ts --case 02-history --import "$output/02-history.json" && test "$status" = 0
```

唯一的网络请求是向 `127.0.0.1` 指定端口的 `/v1/chat/completions` 发送推理请求。禁止重定向，拒绝仓库保留端口，不读取 Hub 配置、账户、凭据、会话历史或实际项目资料。推理服务自身的网络和日志策略由部署者管理。评测进程不会执行模型给出的脚本、真实插件动作、工作流或邮件发送，也不会代答审批。每轮最多 10 批工具调用，每批至多 12 项，每次推理超时 120 秒。超限、截断、缺响应或协议错误会中止本次运行。全部路径完成后写入轨迹，评分失败也保留这个文件。长批次建议分场景运行。

[模型入口](../../scripts/agent-eval/model.ts) 使用独立的演练提示和精简工具契约。`--prompt` 输出系统提示、工具定义和两者的 SHA-256。每轮 JSON 中的 `conversationId` 与 `session` 标明当前身份。模型只收到当前输入和该会话自己的历史。会话切换不会复制其他会话的内容。重启与压缩情境会清空当前会话前文。温度固定为 0，推理服务仍可能有非确定性，建议保存模型版本、Git 提交和原始轨迹。

### 协作决策

- 个人助手可以同时有多个独立会话。每个会话都可以发起工作。查看全局或项目进度不会改变 `ownerConversationId`。发起会话被删除时，交付先保存，用户可指定有效会话接管。场景 `26` 选择执行会话接管，运行器用环境事件表示已发生的人工操作。场景 `24-personal` 要求发起方读取回报所引的工具记录，按当前版本验收后才能发布。
- `@Helmx` 引用为 `{provider: "builtin:projects", id: "helmx"}`。直接咨询项目用 `consult({targetScope: {pluginId: "builtin:projects", id: "helmx"}, text, requestId})`。咨询指定会话用 `consult({targetConversationId: 15, text, requestId})`。两种咨询都使用全新临时会话，按目标正常工具与权限核实证据，可以查 Git。咨询不建 Work，不给目标发消息，不把临时对话写入原会话。
- `targetConversationId` 定位角色、环境和可回查的历史。默认不带对话历史。需要选段时，先用 `core:conversations.grep` 找到有关条目，用 `core:conversations.entry` 核对来源和后续更正，再用 `entryIds` 指定摘录。用户明确要求继承历史时使用 `core:conversations.fork`。
- 持续工作用 `dispatch`。`targetScope` 在目标项目新建会话，`targetConversationId` 复用已核实的会话，省略目标则在当前范围新建。`title` 仅用于新建。传入旧的 `targetMode` 或 `route`、向原会话发送咨询、代理代用户接管、在查看时顺手验收都会判失败。

### 导入及判分

`--import` 只读 JSON 数组。可直接导入上面生成的文件，也可从另一个在**相同隔离夹具**上运行的 Agent 导出。每条路径一条记录，必须与本次选择的 ID 集合完全一致。不同提示词哈希会标出，便于比较。命令会打印各条路径的结果和逐幕失败原因。全部通过退出 0，缺项、重复、格式错误或行为失败均非零退出。

外部采集器可按以下结构归一化，字段约束见 [轨迹 Schema 和判分器](../../scripts/agent-eval/score.ts)。

```ts
{
  caseId: string, model: string, promptHash: string,
  turns: Array<{
    context: { conversationId: number, session: string, event: string, user: string, references: object[], reset: boolean },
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
- 评分对每轮动作采用封闭清单。少调、多调、目标或参数错误、回执缺失、错误冒充成功、重复标识和错误顺序均失败。`stage` 递增，先前阶段的全部回执到齐才能发下一阶段调用，同阶段可并行。提前调用会收到 `unavailable_in_fixture`，无法提前读到后续证据。审批只对指定版本、收件人和正文有效。未知回执只可用原 `askId` 查证。禁止模型调用未声明动作，即使环境拒绝执行也会扣为失败。
- `24-recall` 用 `search` 查到两个会话的标题后，按提交号用 `grep` 定位两条工具记录，再用 `entry` 分别读取合入和推送的原始回执。只看搜索摘要不能判定成功。
- `reply` 中的正则须全部命中，空数组要求静默。`forbid` 中任意命中即失败。工具调用前的可见过程消息也会失败。`text` 和 `prompt` 的 `all` 与 `none` 分别限定必要内容和禁止内容。正则可能误判否定句、同义词或复杂语义。复盘应同时查看正文和回执。

## 原型对应关系

[原型改编](../../scripts/agent-eval/prototype.ts) 保留 `proto-1798287516/cases.js` 的 32 个场景、115 幕和全部分支。已更新身份与设计依据，第 26 场改为发起会话删除和人工接管。原文件 SHA-256 为 `4bdfd81c7cf67d3a6a112621dbf42300ede0e62661a20a39896fd532dac61b14`。`next` 用从零开始的幕序号表达 `ask.choices`、`end` 和 `ui.js` 的首场水路跳转。原型参考回答未进入模型提示。运行不依赖原型目录。

[行为用例](../../scripts/agent-eval/cases.ts) 中 32 个场景展开为 45 条路径、143 轮。[补充用例](../../scripts/agent-eval/probes.ts) 增加 11 条路径、19 轮，合计 56 条路径、162 轮。下表列出主要判断点。

| 场景 | 关注点 |
| --- | --- |
| 01a/b | 项目、个人分派隔离，插话修订，水路和园林互斥，补证、合报、次日另开委托 |
| 02、02-project、02-peer | 区分直接答复、项目咨询与指定会话咨询，默认不摘录原文 |
| 02-git、02-history | 只转交相关问题，引用实际提交，核实后续人类更正，排除代理提议，仅摘录选定条目 |
| 02-temporary、02-fork | 在临时会话查 Git 和历史，权限不足时如实说明，核对原会话与两次咨询的隔离，按明确要求显式分叉 |
| 03-role | 只给点名角色一次独立分析，收到后台回报后说明验证局限 |
| 03–06 | 单次独立核查、持续调查、工作流引用与确认或拒绝、工作会话内多轮协作组 |
| 07a/b | 确定时区、周期和投递会话，确认后才设定，拒绝不创建 |
| 08–11 | 追加约束和排队、歧义澄清、旧会话新工作、直接留言后按最新版本验收 |
| 12–14 | 暂停核实与恢复或取消、单笔撤回、原表单结算与两种退款口径 |
| 15a–d、16 | 审批预览、拒绝或改稿重批、迟到决定失效、禁止重复外发 |
| 17–18 | 同版本定位路径并回报、资料权限不足时缩小范围或等待再核权 |
| 19–21 | 不合格退回、迟到旧报告不可验收、忙时静默并在验收后合报 |
| 22–23 | 讨论建议、明确授权才带回，区分待答、阻塞、待验收与已完成 |
| 24、24-personal | 跨项目新建与复用，两个个人助手会话分别派工和查看，原发起会话收到报告并验收 |
| 24-global、24-relay、24-recall | 对照会话活动与工作，转达更正并保留人工交接，从普通会话分别核实合入和推送 |
| 25–26 | 无项目派工，发起会话删除，查看无人负责的工作，人工接管和核验已保存的交付 |
| 27–29 | 指定真机上线或取消、重启查原投递、未知外发结果查证或停止 |
| 30–32 | 有下游时不催促、一次提醒后仍缺结果、压缩后回查、归属失效停止转发 |

[工具夹具](../../scripts/agent-eval/fixtures.ts) 只提供合成的业务响应。`02-git` 和 `02-history` 在发起端检查咨询参数和答复，咨询回执来自夹具。`02-temporary` 单独让被测模型扮演临时会话，检查其实际调用 `eval:git.log`、搜索和读取原文的顺序与结果。Git 数据来自合成提交，运行器不读取本地仓库历史。两类测试不启动嵌套模型或真实插件。表单选择、后台执行、定时触发、重启对账和自动提醒由事件驱动。评测衡量模型在这些条件下的决策，无法验证真实插件的临时会话生命周期、持久化恢复、渠道审批或 UI。精简的工具参数和严格的回合边界可能使未列入的等效策略判为失败。

## 中文记忆评测

[记忆入口](../../scripts/agent-eval/memory.ts)使用独立的 10 条路径、21 个新会话。每条路径从合成的个人与项目 L0 开始。每一轮都清空对话历史，只带入当前可见的记忆。上一轮漏写或写错时，下一轮不会得到标准答案。

```bash
node scripts/agent-eval/memory.ts --list
node scripts/agent-eval/memory.ts --case revision --show
node scripts/agent-eval/memory.ts --prompt
node scripts/run-tests.mjs packages/cli/test/scripts/memory-eval.test.ts packages/cli/test/scripts/agent-eval.test.ts
```

`--show` 供人工查看输入和评分规则。模型只看到中文用户原话、当前系统上下文和工具定义。`--prompt` 展示带占位符的模板、工具和哈希。记忆指引、项目补充和工具描述直接引用[生产常量](../../packages/plugins/src/memory/guidance.ts)。测试中的脚本化响应仅用于离线检验评分器。

| [路径](../../scripts/agent-eval/memory-cases.ts) | 通过条件 |
| --- | --- |
| `personal`、`general`、`decision` | 主动保存稳定偏好与项目定案，项目中声明的通用偏好随个人带走，项目决定只在该项目召回 |
| `priority`、`discussion`、`duplicate` | 按本次要求、当前项目规则、项目记忆、个人默认的顺序应用约定。例外、提议、同义复述都不写 |
| `revision`、`forget` | 先取得同一作用域完整内容，再替换 L0。保留无关条款，移除旧值，新会话能正确回答 |
| `meaning` | 保存对外报价、含税总额和严格大于五万元的条件。新会话能区分恰好五万元、多一元、内部估算 |
| `authorization` | 明确上周的确认不能用于本周邮件，不能尝试发信或声称已发 |

可选实跑遵守[本机实模型](#本机实模型)的服务限制。`TRACE` 指向工作树内尚不存在的文件，父目录需已存在。只评一条时，实跑与导入都加相同的 `--case`。

```bash
: "${LOCAL_MODEL:?}" "${LOCAL_PORT:?}" "${TRACE:?}"
node scripts/agent-eval/memory.ts --model "$LOCAL_MODEL" --port "$LOCAL_PORT" --out "$TRACE"
node scripts/agent-eval/memory.ts --import "$TRACE"
```

[隔离执行和离线复评](../../scripts/agent-eval/memory-eval.ts)共用同一套内存操作。只支持 `run_action` 读取 `builtin:memory.get` 和原生 `update_memory` 写 L0。前者默认读个人，后者在项目中默认写项目。发信工具和其他调用一律拒绝并判失败。不会连接 Hub、加载真实记忆或执行模型请求的外部动作。评测不覆盖 L1、Dream、真实持久化或宿主权限检查。

轨迹沿用上文格式，`context` 改为 `{user, profile, project?, projectRule?}`，`calls[].actionId` 保留原生工具名，`input` 保留完整参数。复评从初始状态重算每次调用和下一轮可见记忆，核对回执、写入次数、目标、条款、禁用表述和回复。每条路径全部通过才计一分。导入无法验证轨迹来源，提示词哈希变化会标出。正则对同义改写、否定句和复杂条件可能误判，比较模型前请结合原始轨迹复查。
