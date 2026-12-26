# JavaScript 工作流 DSL 手册

> [!NOTE]
> **Quick Overview / 何时使用**
> - **一句话定位**：Helmx 的工作流引擎在独立的 `worker_threads` + `node:vm` 沙盒中执行确定性 JavaScript 脚本，并将每一次 `agent()`、`goal()` 与 `action()` 调用记入可重放账本。
> - **何时使用 DSL 工作流**：需要固定阶段流水线、大规模并发扇出（`parallel` / `pipeline`）、带代码隔离与命令门禁的修改任务（`isolation: 'worktree'` + `gate`）、严格 JSON Schema 校验或自动重试闭环，且需要支持中断后零重复副作用续跑。
> - **何时换用其它方式**：单次轻量派工直接调用内置 `subagent` 工具；需要角色间自由讨论、接力修正或动态改派时，使用 [Swarm 多角色协作](../plugins/swarm.md)。
> - **运行入口**：独立脚本默认无会话直接运行（CLI 执行 `helmx workflows run <file> --wait --result-only`，或指定 `--node-id` / `--cwd` / `--profile-id`）；需要关联对话上下文时传 `--current` / `conversationId`，或由模型通过 `SubagentWorkflow` / `run_action` 发起；恢复失败运行传 `resumeFromRunId`。

---

## 一、脚本结构与静态元数据 `meta`

每个工作流脚本由两部分组成：**顶层静态元数据 `export const meta = { ... }`** 与 **顶层异步执行体**（引擎将正文包装在 `(async () => { ... })()` 中执行，支持顶层 `await` 与顶层 `return`）。

```js
export const meta = {
  name: 'cross-review',
  description: '同一目标由两个模型独立实现，再由第三个模型对比汇总',
  whenToUse: '高风险修改需要多模型交叉验证时使用',
  phases: [
    { title: '并行实现', detail: '模型 A 与模型 B 在各自 worktree 独立实现' },
    { title: '交叉评审', detail: '对比两套方案并给出最终合入结论' },
  ],
}

phase('并行实现')
const [a, b] = await parallel([
  () => agent.withMeta(`实现目标：${args.task}`, { model: args.modelA, isolation: 'worktree', gate: 'pnpm test' }),
  () => agent.withMeta(`实现目标：${args.task}`, { model: args.modelB, isolation: 'worktree', gate: 'pnpm test' }),
])

phase('交叉评审')
const summary = await agent(`对比方案 A 与方案 B，选出更优实现并说明原因`, { model: args.reviewer })
return { summary, aOk: a?.ok ?? false, bOk: b?.ok ?? false }
```

### `meta` 提取与纯字面量约束

工作流保存（`workflows.save`）与启动前都会调用词法级 `extractMeta(source)` 提取并校验 `meta`：

1. **必须为顶层纯对象字面量**：引擎在注释、字符串与正则之外扫描真实的 `export const meta = { ... }` 声明（不会误抓注释中的示例），且 `=` 后必须紧接 `{`。
2. **禁止动态求值**：严禁模板插值 `${...}`、变量引用、函数调用、展开运算符（`...`）及非常量成员访问；在独立 VM 上下文中以 `DETERMINISM_PRELUDE` + `codeGeneration: { strings: false, wasm: false }` 求值，**求值超时上限 `100 ms`**。
3. **支持字段**（对应 `WorkflowMeta`）：
   - `name`（必填，非空字符串）：工作流定义标识；通过 `workflows.save` 保存为跨会话资产时默认以此命名。
   - `description`（必填，非空字符串）：用途说明。
   - `runtime`（可选，`'workflow' | 'node'`，缺省 `'workflow'`）：`'workflow'` 运行于 Hub 确定性 `node:vm` 编排沙盒；`'node'` 下发至目标节点 `(nodeId, cwd)` 由真实 Node.js 22+ 进程作为标准 ES Module（`export default async function ({ args, cwd, platform, signal, log, exec, sh, poll })`）跨平台原生执行，支持实时流式日志输出与结构化 JSON 返回值分离。
   - `idempotent`（可选，布尔值，仅 `runtime: 'node'`）：声明该节点脚本是否为只读幂等探测，供父编排器调用时决定账本恢复语义。
   - `timeoutMs`（可选，整数 `1_000 .. 1_800_000`，仅 `runtime: 'node'`）：目标节点脚本超时上限（缺省 `600_000` ms）。
   - `whenToUse`（可选，字符串）：面向模型与操作者的选用指引。
   - `phases`（可选，`Array<{ title: string; detail?: string; model?: string }>`）：声明预期阶段列表，驱动时间线进度面板渲染。
   - `inputSchema`（可选，纯字面量 JSON Schema 对象）：须声明 `type: 'object'` 且序列化体积不超过 `64 KiB`（保存与运行前预编译校验，同时校验各属性 `default` 自身合法性，含 `items.properties` 内的嵌套 `default`）。声明后，`workflows.run` 入口及嵌套 `workflow()` 会对传入的 `args` 执行统一默认值补全与严格校验：若省略 `args` 则按 `{}` 处理；对象中缺失或为 `undefined` 的属性按声明的 `default` 深拷贝补全（仅对调用方已传入或自身声明 `default` 的嵌套对象递归；已传入数组中的对象元素同样按 `items.properties` 逐个补全；绝不凭空实例化可选子对象或新增数组元素）。`workflows.list` / `get` / `save` 返回的 `canRunWithoutArgs` 按此同一路径判定（空参数补全 `default` 后能否通过校验；未声明 `inputSchema` 恒为 `true`，`metadataError` 条目恒为 `false`），工作流库一键运行与 `⌘K` 全局搜索直跑均只消费该投影，不在前端重算。工作流库抽屉会据此渲染结构化表单：`boolean`（开关）、`enum`（单选下拉）、`array(items: string + enum)`（多选下拉）、`array(items: string)`（多行列表）、`number`/`integer`（带 `minimum`/`maximum`）、以及 `string` + `format: 'model' | 'node' | 'profile' | 'directory' | 'file'`（宿主模型 / 节点 / Profile / 按当前目标节点浏览目录或文件的选择器）。

### 参数 `args` 传入与边界检查

- `args` 可在运行发起时传任意可 JSON 序列化的值（如 CLI `--args '{"task":"..."}'`、`--args-file path/to/args.json`、`--args-file -` 从管道 stdin 读取，或嵌套 `workflow(ref, args)` 传参）。
- 启动前由 `normalizeWorkflowArgs` 处理（若声明 `meta.inputSchema` 则同步完成 `default` 补全与校验）；进入沙盒后通过 `sandbox.args` 以纯对象形式注入。
- 以 `preset` 启动且同时传入 `args` 时，本次输入与预设保存的参数按 `meta.inputSchema.properties` 合并：仅显式声明且自带 `properties` 的对象属性递归合并（只改嵌套对象的个别字段即可），数组、未声明键、无 `properties` 的对象与 `null`（Schema 合法值，非「缺省」）整体替换；合并结果再统一补全 `default` 并校验。`resumeFromRunId`、`rerunFromRunId` 和进程重启恢复沿用已保存的参数快照，校验时跳过默认值补全。显式向 `resumeFromRunId` 或 `rerunFromRunId` 传入 `args` 会整体替换快照，按当前 Schema 补全默认值并校验。
- 严格禁止传入不可 JSON 序列化值（如函数、`Symbol`、`BigInt`、`NaN`、`Infinity`、循环引用、带自定义原型的对象，或 `__proto__` / `constructor` / `prototype` 原型污染键）；仅根级 `args` 在未声明 `meta.inputSchema` 时允许为 `undefined`。

### 启动时解析相对日期

在 `meta.inputSchema` 的 `properties` 中把日期端点声明为 `{ type: 'string', format: 'date' }`。`dateRules` 的 `start` 和 `end` 使用 JSON Pointer，可指向根对象字段（如 `/startDate`）或固定嵌套对象字段（如 `/range/endDate`）。字段名中的 `~` 和 `/` 分别写成 `~0` 和 `~1`。规则只沿显式声明的对象属性定位，数组元素和动态字典键不可作为端点。整组规则的端点必须各不相同。

```json
{
  "dateRules": [
    { "preset": "lastNDays", "days": 7, "timezone": "Asia/Shanghai", "start": "/startDate", "end": "/endDate" }
  ]
}
```

- `today` 和 `yesterday` 分别填入时区内的当天和前一天，两个端点取同一天。
- `thisWeek` 和 `lastWeek` 取完整的周一至周日。`thisMonth` 和 `lastMonth` 取完整的自然月。起止日期都包含在区间内。
- `lastNDays` 需要正整数 `days`，天数包含今天。其余规则省略 `days`。每条规则都要提供 IANA 时区名，例如 `Asia/Shanghai`、`America/New_York` 或 `UTC`。

每次新启动使用同一个服务端时间点解析所有规则，合并预设与本次输入后填入 `YYYY-MM-DD`，再补全默认值、校验和保存实际 `args`。DSL 和节点脚本直接读取参数。嵌套 `workflow()` 可接收父脚本传入的具体日期。重跑和续跑拒绝 `dateRules`，并按上方规则处理参数快照或显式替换。参见[快捷预设与单次覆盖](../plugins/workflow.md#相对日期规则)。

## 条件启动参数

工作流表单识别同一对象内一个布尔或枚举选择条件。`if.properties` 使用 `const` 匹配，`if.required` 同时列出选择字段。`then` 和 `else` 可通过 `required` 声明必填字段，也可用 `properties: { 字段名: false }` 禁止另一分支的字段。表单保留未提交草稿，提交时只发送活动字段。

运行预设时，如果本次选择切换了分支，宿主丢弃继承的失活值和对应的相对日期规则。显式提交失活值或将新的日期规则绑定到失活字段时，宿主返回字段路径和错误原因。失活字段不补默认值。折叠和搜索过滤只改变展示。

---

## 二、沙盒可用确定性 API

沙盒启动时通过 `vm.createContext` 构造纯净全局作用域，仅注入下述 10 个核心全局绑定与标准内置构造器（并附带 `DETERMINISM_PRELUDE` 限制）：

| 全局符号 | 用途 | 核心返回 / 行为 |
| --- | --- | --- |
| `args` | 工作流运行入参 | JSON 反序列化后的纯值（未传时为 `undefined`） |
| `agent(prompt, opts?)` | 派发子代理并等待文本结论 | 成功返回子代理文本响应 `string`；失败（错误/门禁/Schema/超时）抛异常 |
| `agent.withMeta(prompt, opts?)` | 派发子代理并返回完整元数据 | **不因任务/门禁/Schema 失败抛异常**，返回 `AgentWithMetaResult` |
| `goal(spec)` | 目标函数驱动闭环（默认最多 3 次） | 内部复用 `agent.withMeta`，返回 `AgentWithMetaResult` |
| `parallel(thunks)` | 并发执行多个无参函数 `() => Promise<T>` | 等待全部 settled；单分支普通失败返回 `null`，致命错误直接上抛 |
| `pipeline(items, ...stages)` | 多元素并发按阶段串行处理 | 每个 `stage(val, item, index)` 顺序推进；单条分支普通失败返回 `null` |
| `phase(title)` | 切换当前作用域的环境阶段标题 | 向事件流与详情页发送 `workflow_phase` 进度更新 |
| `workflow(nameOrRef, args?, opts?)` | 调用已保存工作流、内联脚本、跨节点文件或 Skill 伴生脚本 | 四源互斥（`name` / `script` / `scriptPath` / `skill`），最大嵌套深度 `2` 层；若目标脚本为 `runtime: 'node'`，以单条原子账本步骤派发至目标节点并支持 `opts: { nodeId?, cwd?, timeoutMs?, idempotent?, label?, phase? }` |
| `action(actionId, input?, opts?)` | 调用 Helmx 插件或核心受控动作 | 失败默认抛错（`parallel`/`pipeline` 自动吸收为 `null`）；`action.withMeta()` 不抛错并返回 `{ ok, output, error }`；默认非幂等（需 `{ idempotent: true }` 显式标注） |
| `sleep(ms, opts?)` | 确定性持久化计时器（`0 .. 3_600_000` ms） | 返回 `undefined`（零墙钟泄漏）；Hub 重启 `inPlaceResume` 按剩余时间续等，断点重放 `resumeFromRunId` 已完成行 `0ms` 跳过，中止立即唤醒 |
| `log(msg)` / `console` | 写入运行实时日志 | 支持 `console.log` / `info` / `warn` / `error` / `debug`（带层级作用域前缀） |

### 1. `agent(prompt, opts?)` 与 `agent.withMeta(prompt, opts?)`

`agent()` 与 `agent.withMeta()` 共用统一的参数校验与调度通道，受全部支持选项表（`AGENT_OPTION_KEYS`）约束，传未知键名会抛出 `ScriptCallOptionError`（非致命，脚本可 `try/catch`）：

| 选项 | 类型 / 约束 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `label` | `string`（非空） | 截取 `prompt` 首行 | 节点展示名，同时作为当前 `workflowRootPath` 内的续跑登记键 |
| `phase` | `string`（非空） | 继承当前 `phase()` | 仅对本次调用覆盖所属阶段标题 |
| `model` | `string` | 继承 Profile/Hub 默认 | 显式模型 `provider/model` 或语义分层 `tier/<id>` |
| `agentType` | `string` | 默认子代理类型 | 指定子代理类型标签（校验合法标识语法） |
| `effort` | `'off' \| 'minimal' \| 'low' \| 'medium' \| 'high' \| 'xhigh' \| 'max'` | 继承模型默认 | 推理思考深度 |
| `nodeId` | `string`（符合节点 ID 规范） | 继承 Profile / 父会话 / `'local'` | 指定子代理运行节点；**v0.8.0 强校验节点在线，离线直接报错** |
| `cwd` | `string`（非空） | 继承 Profile / 父会话 / 主机默认 | 目标节点上的工作目录；**v0.8.0 spawn 前跨节点校验目录存在** |
| `isolation` | `'worktree'` | 无隔离 | 在目标节点 Git 仓库上创建受管独立工作树执行本次任务 |
| `gate` | `string`（非空命令字符串） | 无门禁 | 子代理完成后在生效工作目录（含 worktree）执行的验收命令 |
| `gateTimeoutMs` | 整数 `1_000 .. 1_800_000` ms | `120_000`（2 分钟） | 门禁命令超时时间，**上限 30 分钟（`1_800_000` ms）**；必须配合 `gate` 使用 |
| `timeoutMs` | 整数 `1_000 .. 3_600_000` ms | 不额外覆盖 | 单次子代理 turn 最大等待时长（1 秒至 60 分钟） |
| `maxAttempts` | 整数 `1 .. 10` | `1`（`goal()` 默认 `3`） | 失败/门禁/Schema 不通过时的最大尝试次数；自动携带失败上下文重试 |
| `maxSubagentDepth` | 整数 `1 .. 5` | 继承插件配置（默认 `1`） | 限制该子代理内部还能再派生几层子代理或嵌套工作流 |
| `schema` | JSON Schema 对象 | 无结构化约束 | 根必须是 `type: 'object'`、序列化 `<= 64 KiB`；校验子代理输出 JSON |
| `attachments` | `string[]`（非空产物 ID 数组） | `[]` | 作为首轮附件挂载给子代理 |
| `resume` | `string`（同作用域前置 `label`） | 新建子会话 | 在原会话与原 Worktree 上原地继续执行（不可改换节点/目录/模型/隔离模式） |

> [!IMPORTANT]
> **互斥规则**：当指定 `resume` 时，**禁止**同时传 `agentType`、`model`、`isolation`、`nodeId`、`cwd`、`effort`——续跑会话必须沿用原会话创建时的运行环境和模型配置。`gateTimeoutMs` 必须与 `gate` 同时使用。

#### `agent.withMeta` 返回值结构（`AgentWithMetaResult`）

```ts
interface AgentWithMetaResult<T = unknown> {
  ok: boolean                 // 子代理执行、Schema 校验与 gate 均通过时为 true
  output: T | null            // 传入 opts.schema 时为校验后的对象，否则为文本 string；失败时为 null
  attempts: number            // 本次（含跨断点累积）已执行的尝试次数
  error?: string              // 失败摘要（超时、错误、门禁退出码、Schema 违例原因等）
  timedOut?: boolean          // 是否因 timeoutMs 或门禁超时失败
  execution?: {
    nodeId?: string           // 实际执行节点
    conversationId?: number   // 底层子会话 ID（含 resume / reattach 复用后）
    executionId?: string      // 单次执行 ID
    effectiveCwd?: string     // 实际工作目录（启用 worktree 时为新工作树路径）
    worktree?: WorktreeExecutionDescriptor // worktreeId / path / branch / baseCommit / repoRoot 等
  }
  gate?: {
    command: string           // 实际执行的门禁命令
    passed: boolean           // exitCode === 0 && !timedOut
    exitCode: number | null
    timedOut: boolean
    output: string            // 门禁输出摘要
  }
}
```

#### Spawn 前强校验与零静默回退（v0.8.0）

在创建任何子会话或 Worktree 之前，内核按 `request > profile > parent > default` 解析目标 `(nodeId, cwd)` 并执行两步强校验（详见 [Worktree 分配时序](worktree-and-gate.md) 与 [EnvFabric 架构](../architecture/envfabric.md)）：

1. **节点在线检查（`assertNodeAvailable`）**：若目标 `nodeId` 离线，直接抛出 `409 node_offline`，**绝不静默回退到 `local` 节点**。
2. **目录平台标准化与存在性探测（`assertSpawnTargetDirExists`）**：按目标节点的操作系统规范校验路径格式（如阻止将不可映射的 POSIX 路径发往 Windows 节点），并通过节点目录探测确认该目录真实存在且为可访问目录。目录不存在报 `cwd_not_found`，权限受阻或非目录均显式失败。

### 2. `goal(spec)`：目标函数驱动循环

`goal(spec)` 把 `agent.withMeta` 封装为面向验收标准的重试循环：

- `spec` 接受 `{ objective, ...AGENT_OPTION_KEYS }`，其中 `objective` 为必填目标描述。
- 若未显式传 `maxAttempts`，默认设为 **`3`**。
- 若某次尝试因 `agent` 失败、`opts.schema` 校验未通过或 `opts.gate` 返回非零退出码而未过关，引擎自动构造带 `[attempt N failed]` 失败摘要的重试提示词，在原配置基础上再次尝试直至成功或耗尽 `maxAttempts`。
- 原生子代理报告模型额度耗尽时，引擎结束该节点的自动尝试并保留执行句柄。额度恢复后可显式续接，也可根据任务策略选择其他模型。
- 返回结构与 `agent.withMeta()` 完全一致（失败不抛异常，由 `result.ok` 与 `result.gate` 判定）。

```js
const check = await goal({
  objective: '修复 parser 对转义引号的边界处理并补齐单元测试',
  isolation: 'worktree',
  gate: 'node scripts/run-tests.mjs packages/parser/test/escape.test.ts',
  gateTimeoutMs: 300_000, // 5 分钟（默认 120_000 ms，最高 1_800_000 ms）
  maxAttempts: 4,
})
if (!check.ok) {
  log(`未在 4 次内过门禁：${check.error}`)
}
```

### 3. `parallel(thunks)` 与 `pipeline(items, ...stages)`

- **`parallel(thunks)`**：传入无参函数数组 `Array<() => Promise<T>>`，在统一并发信号量 `maxConcurrentAgents` 控制下并发执行，按输入顺序返回结果数组。每条分支获得独立账本路径 `scopePath/<branchIndex>`。
- **`pipeline(items, ...stages)`**：对 `items` 并发执行多阶段流水线；每个元素依次经过 `stage(currentVal, origItem, itemIndex)`，上阶段返回值传给下一阶段。
- **局部容错 vs 致命中断**：任一分支抛出普通脚本文法错误、子代理业务失败时，`parallel` / `pipeline` 在该下标位置返回 **`null`**（其余分支继续执行，便于实现「部分失败可降级汇总」）；但若触发宿主机配额超限（`WORKFLOW_AGENT_CAP` 等）、运行时中止（abort）或账本损坏等致命错误（`isFatal`），整批立即中断并上抛异常。

### 4. `workflow(nameOrRef, args?)`：多级嵌套工作流

- **调用方式（四选一互斥）**：
  - 已保存工作流：`workflow('sub-name', args)` 或 `workflow({ name: 'sub-name' }, args)`；
  - 内联脚本：`workflow({ script: 'export const meta = ...\nreturn ...' }, args)`；
  - 跨节点脚本文件：`workflow({ scriptPath: '/path/to/sub.js' }, args)`（相对路径按父运行的 `(nodeId, cwd)` 解析并经 EnvFabric 跨节点读取；远端离线报 `node_offline`，绝不回退本机磁盘）；
  - Skill 伴生脚本：`workflow({ skill: { skillId: 'my-skill', path: 'workflows/sub.js' } }, args)`（复用宿主 Skill 端口，严守 `Profile.skills` 白名单、插件启停与 [技能来源优先级](../guides/profiles-skills-memory.md#2-技能来源优先级与目录继承)）。
- **入参校验与深度限制**：子工作流启动前自动按其 `meta.inputSchema` 补全默认值并校验 `args`。`MAX_WORKFLOW_NESTING_DEPTH = 2`（即根工作流 `depth = 0` -> 一级子工作流 `depth = 1` -> 二级子工作流 `depth = 2`；超过 2 层立即拒接提示内联调用 `agent()`）。
- **作用域隔离**：每次进入子工作流会分配递增 `workflowRootPath`（根为 `'root'`，依次为 `'root/0'`、`'root/0/1'` 等）。所有 `label` 与 `resume` 均按 `scopedResumeKey(workflowRootPath, label) = "${workflowRootPath}:${label}"` 登记，彻底隔离父/子或并发工作流间的同名 `label`；子工作流在独立 AsyncLocalStorage 上下文中记录自身 `scopePath` 与顺序号。

### 5. `action(actionId, input?, opts?)`：调用插件与内核受控动作

```js
// 非幂等写动作（默认 idempotent: false）：未完成或中断时恢复阶段会拒绝盲目重跑
await action('builtin:worktree.cleanup_worktree', {
  worktreeId: res.execution.worktree.worktreeId,
  deleteBranch: true,
})

// 只读/确定性幂等动作：显式传 { idempotent: true }
const execRes = await action(
  'env.exec',
  { command: 'pnpm typecheck:only', nodeId: 'local', cwd: repoRoot, timeoutMs: 300_000 },
  { idempotent: true, label: 'typecheck' },
)
```

- `input` 省略或为 `undefined` 时规范化为 `{}`；必须为纯 JSON 对象且通过边界校验。
- `opts` 仅允许 `{ idempotent?: boolean; label?: string; phase?: string }`。
- **跨节点命令超时口径**：无论在 DSL 内部通过 `action('env.exec', { timeoutMs })` 还是使用模型 `bash` 工具或 `agent({ gate, gateTimeoutMs })`，命令执行的超时配置统一受 `ENV_EXEC_MAX_TIMEOUT_MS` 约束：**默认 `120_000` ms（2 分钟），上限 `1_800_000` ms（30 分钟）**。
- **重要恢复语义**：未标记 `idempotent: true` 的动作在运行中途失败、失联或断点续跑发生分叉时**不会自动重新执行**，详见 [运行记录、断点续跑与重启恢复](journaling-recovery.md)。

---

## 三、确定性禁止清单与严格 JSON 边界

工作流能实现精确的重放与断点续跑，前提是脚本逻辑对输入 `args` 与账本返回保持决定性（Deterministic）。因此沙盒实施三层强制边界：

### 1. 禁止的非确定性与外部 I/O API

| 类别 | 明确禁止 | 替代做法 / 例外说明 |
| --- | --- | --- |
| 非确定性时间 | `Date.now()`、无参 `new Date()` | 由调用方通过 `args` 传入固定时间戳；允许带参 `new Date(fixedMsOrIso)` |
| 伪随机数 | `Math.random()` | 通过 `args` 传入固定种子或索引计算 |
| 动态代码生成 | `eval()`、`new Function()`、`WebAssembly` | VM 创建时已关闭 `codeGeneration: { strings: false, wasm: false }` |
| Node / 宿主模块 | `require()`、`import()`、`process`、`fs`、`fetch`、`Buffer` | 文件读写与命令执行委托给 `agent()` 或 `action()` |
| 异步定时器 | `setTimeout`、`setInterval`、`setImmediate` | 沙盒未注入任何计时器全局对象 |

### 2. 严格 JSON 边界检查（`assertBoundarySafe`）

跨越宿主与 VM 边界的所有数据（`meta`、`args`、分支返回值、`action()` 入参、`opts.schema`、嵌套 `workflow()` 传参与返回值、根工作流最终返回值）均强制满足纯 JSON 契约：

- **允许值**：`string`、`boolean`、有限 `number`（非 `NaN`/`Infinity`）、`null`、无空洞数组（dense array）、普通对象（原型仅为 `Object.prototype` 或 `null`）。
- **根级 `undefined`**：仅工作流入参 `args` 与最终返回值（以及嵌套 `workflow()` 返回值）允许为 `undefined`；对象属性和数组元素中的 `undefined`（除 `input` 省略转 `{}` 外）会触发 `WorkflowRuntimeError`。
- **明确拒绝**：`function`、`symbol`、`BigInt`、`NaN` / `±Infinity`、稀疏数组、循环引用、带 Symbol 键的对象、以及任何类实例（包括 `Date` 实例、`RegExp`、`Map`、`Set`、`Error` 等非纯对象）。

### 3. `agent(..., { schema })` 结构化输出边界

- `opts.schema` 顶层必须为 `{ type: 'object', ... }`（非 object 根被 `compileJsonSchema` 直接拒绝，因为模型结构化输出需要具名对象契约）。
- `JSON.stringify(schema).length` 不得超过 **`65_536` 字节（64 KiB）**，且须通过协议层 `assertSchemaCompilable` 与 AJV 编译校验。
- 子代理最后一条回复须为有效 JSON 对象文本（引擎兼容剥离标准 Markdown JSON 代码围栏后解析）并通过 schema 校验；校验失败视为一次失败尝试，可结合 `maxAttempts` 自动纠正重试。

---

## 四、引擎配额与运行时配置

### 硬编码运行配额（每次 `runId` 及全链路约束）

| 配额常量 | 上限 / 范围 | 触发行为 |
| --- | --- | --- |
| `MAX_SCRIPT_LENGTH` | `524_288` 字节（512 KiB） | 脚本正文超限拒绝启动（`validation_error`） |
| `WORKFLOW_AGENT_CAP` | `1000` 次 `agent()`/`goal()` 调用 | 超限置 `workflowFatal`，中止整次运行 |
| `WORKFLOW_ACTION_CAP` | `4096` 次 `action()` 调用 | 超限置 `workflowFatal`，中止整次运行 |
| `WORKFLOW_NESTED_CAP` | `256` 次嵌套 `workflow()` 调用 | 超限置 `workflowFatal`，中止整次运行 |
| `WORKFLOW_TIMELINE_CAP` | `1000` 条时间线节点 | 超限不再追加明细节点并截断提示 |
| `WORKFLOW_ITEM_CAP` | `4096` 条进度记录条目 | 超限裁剪保留有界历史 |
| `MAX_AGENT_ATTEMPTS` | `1 .. 10`（单次调用 `maxAttempts`） | 断点续跑开启 `retryFailedCalls` 时，允许追加预算至 `previousAttempts + maxAttempts` |
| `MAX_WORKFLOW_NESTING_DEPTH` | `2` 层嵌套 | 第 3 层调用 `workflow()` 抛出非致命错误阻止无限递归 |
| `MAX_SCHEMA_BYTES` | `65_536` 字节（64 KiB） | `opts.schema` 超限直接抛出 `ScriptCallOptionError` |
| `META_EVAL_TIMEOUT_MS` | `2_000` ms | `export const meta` 字面量求值超时即拒 |
| `ENV_EXEC_MAX_TIMEOUT_MS` | `1_800_000` ms（30 分钟，默认 `120_000` ms） | `gateTimeoutMs` 与 `env.exec` `timeoutMs` 超限拒绝 |
| 子代理 turn `timeoutMs` | `1_000 .. 3_600_000` ms（1s ~ 60m） | 越界或非整数抛出 `ScriptCallOptionError` |

### `builtin:workflow` 插件可调配置

通过 `helmx plugins config builtin:workflow` 可查看或调整：

- `maxConcurrentAgents`：整数 `1 .. 128`，默认 `Math.max(2, Math.min(32, cpuCount * 2))`（每次运行独立计数，供子代理与动作调用共享）。
- `maxSubagentDepth`：整数 `1 .. 5`，默认 `1`（父代理与工作流最大派生深度）。
- `autoRecoverOnRestart`：布尔值，默认 `true`；也可通过环境变量 `HELMX_AUTO_RECOVER=0` 或 `false` 在重启时关闭自动续跑。

---

## 五、内置示例与进阶阅读

- **完整参考脚本**（`docs/workflows/examples/` 与 `demo/`）：
  - [cross-review.js](examples/cross-review.js)：多模型并行实现 + 交叉评审汇总。
  - [module-dev.js](examples/module-dev.js)：嵌套子工作流 + 阶段推进模式。
  - [arch-master.js](examples/arch-master.js)：大型架构设计与多阶段门禁流水线。
  - [hello-orchestra.workflow.js](../../demo/hello-orchestra.workflow.js)：快速入门双并行翻译示例。
- **相关专题**：
  - [Git Worktree、测试门禁与清理](worktree-and-gate.md)：隔离树分配、6 道安全校验与门禁交互。
  - [运行记录、断点续跑与重启恢复](journaling-recovery.md)：账本重放、非幂等保护与 Hub 重启恢复规则。
  - [builtin:workflow 插件说明](../plugins/workflow.md)：工作流存储、详情投影与 `helmx workflows` 管理命令。
