# JSON 卡片渲染（`builtin:json-render`）

`builtin:json-render` 接管聊天回复中的 ```` ```ui ```` 与 ```` ```json-render ```` 代码块，把安全的声明式 JSON Spec 实时渲染为指标卡、可筛选表格、图表与操作表单卡片，并自举 `generative-ui` 技能教导模型在合适场景产出标准 Spec。模型可用插件自带的 `validate_spec` 动作在回复前用**同一份校验器**检查 Spec。

## 为什么好用 / 适用场景

- **让多维数据与操作按钮直接落在对话里**：指标总览卡（`MetricGrid`）、可排序/筛选/多选的 `Table`、趋势与占比图表（`LineChart` / `BarChart` / `DonutChart` 等 7 种）让巡检结果、任务清单与配额报表一目了然，图表点击可联动表格筛选。
- **卡片有状态但不会自己动**：根 `state` + `bind` 让筛选、开关与草稿在卡片内闭环；根 `refresh` 声明后工具栏出现显式刷新按钮，结果原位替换快照并盖时间戳。所有动作都只在用户点击或提交时触发，历史消息永远是快照，不自动重跑。
- **流式渐进、安全零任意代码执行**：输出未闭合时显示紧凑只读占位（标题、指标、表格完整行逐步出现，可查看源码），完整闭合后才切换为可交互卡片；表达式求值器仅解析安全数据路径，绝不执行 `eval` 或任意脚本。
- **可固定复用**：卡片可固定到右侧「JSON 卡片」工作台，按会话保留并带参数重开，不保存动作结果与机密输入。

## 快速上手

在对话中直接让模型「用 `ui` 卡片展示」，模型会自动按 `generative-ui` 技能产出 ```` ```ui ```` 代码块（以下示例均可直接复制测试）。

### 示例 1：指标卡总览 + 一键后续动作

````markdown
```ui
{
  "component": "Card",
  "title": "发布前验收概览",
  "subtitle": "最近一次全量检查结果",
  "children": [
    {
      "component": "MetricGrid",
      "cols": 3,
      "children": [
        { "component": "MetricCard", "label": "构建与类型检查", "value": "通过", "tone": "ok" },
        { "component": "MetricCard", "label": "单元测试", "value": "142 / 142", "tone": "ok" },
        { "component": "MetricCard", "label": "待处理提醒", "value": "1", "hint": "仅文档链接校验", "tone": "warn" }
      ]
    },
    {
      "component": "ActionBar",
      "actions": [
        {
          "label": "继续检查文档链接",
          "icon": "search",
          "variant": "primary",
          "action": { "type": "helmx:send", "target": "current", "text": "请检查 docs/ 下所有相对链接是否有效" }
        },
        {
          "label": "打开工作流库",
          "icon": "layers",
          "action": { "type": "helmx:open", "target": "screen:builtin:workflow/library", "split": true }
        }
      ]
    }
  ]
}
```
````

### 示例 2：图表点击联动表格筛选

卡片带根 `data`（不可变快照）与根 `state`（可变筛选）。点击柱状图某根柱子把地区写入 `$state.region`，表格 `filter` 读取它只保留对应行；「显示全部」用 `state:reset` 复位。

````markdown
```ui
{
  "component": "Card",
  "title": "各地区错误数",
  "data": {
    "points": [
      { "region": "eu", "errors": 12 }, { "region": "us", "errors": 4 }, { "region": "ap", "errors": 0 }
    ],
    "rows": [
      { "service": "api", "region": "eu", "errors": 9 }, { "service": "web", "region": "eu", "errors": 3 },
      { "service": "api", "region": "us", "errors": 4 }, { "service": "web", "region": "ap", "errors": 0 }
    ]
  },
  "state": { "region": "all" },
  "children": [
    {
      "component": "BarChart",
      "data": "{$data.points}",
      "x": "region",
      "series": [{ "field": "errors", "label": "错误数" }],
      "onSelect": { "type": "state:set", "key": "region", "value": "{$category}" }
    },
    {
      "component": "Table",
      "rows": "{$data.rows}",
      "rowKey": "service",
      "filter": { "field": "region", "value": "{$state.region}", "allValue": "all" },
      "columns": [
        { "key": "service", "label": "服务" },
        { "key": "region", "label": "地区" },
        { "key": "errors", "label": "错误数", "format": "number" }
      ],
      "summary": [{ "key": "errors", "agg": "sum", "label": "合计" }]
    },
    {
      "component": "ActionBar",
      "actions": [{ "label": "显示全部地区", "icon": "rotate-ccw", "action": { "type": "state:reset", "key": "region" } }]
    }
  ]
}
```
````

### 示例 3：手动刷新——真实只读动作 `core:nodes.list`

根 `result` 用与刷新返回同形的数据填充 `$result`（`core:nodes.list` 返回节点数组，字段 `id` / `online` / `platform` / `version` / `health.*`；注意 `health.uptimeSec` 是**秒**而 `format:"duration"` 以**毫秒**解释，故该列用整数并标注单位，避免时长缩小 1000 倍；若要用 `duration` 显示，先用计算值换算 `{ "op": "mul", "args": [{ "$ref": "$row.health.uptimeSec" }, 1000] }`），表格绑定 `{$result.nodes}`；根 `refresh` 声明让工具栏出现刷新按钮。首次点击前显示快照；点击后以 `intent: 'query'` 发起，宿主在服务端核验目标动作确为 `readOnly`（否则 `403 action_not_read_only`），成功后原位替换并盖时间戳；失败内联可重试且保留上次结果。

````markdown
```ui
{
  "component": "Card",
  "title": "节点状态",
  "refresh": { "type": "helmx:action", "pluginId": "core:nodes", "actionId": "list", "input": {}, "resultKey": "nodes" },
  "data": { "generatedAt": "2025-01-01T00:00:00Z" },
  "result": { "nodes": [
    { "id": "local", "online": true, "platform": "linux", "version": "0.12.0", "health": { "uptimeSec": 86400, "diskFreeBytes": 137438953472 } },
    { "id": "build-01", "online": false, "platform": "darwin", "version": "0.12.0" }
  ] },
  "children": [
    { "component": "Text", "variant": "muted", "text": "快照时间：{$data.generatedAt}" },
    {
      "component": "Table",
      "rows": "{$result.nodes}",
      "rowKey": "id",
      "exportable": ["csv", "json"],
      "columns": [
        { "key": "id", "label": "节点", "monospace": true },
        { "key": "online", "label": "在线", "badge": true },
        { "key": "platform", "label": "平台" },
        { "key": "version", "label": "版本" },
        { "key": "health.uptimeSec", "label": "运行时长（秒）", "format": "integer" },
        { "key": "health.diskFreeBytes", "label": "剩余磁盘", "format": "bytes" }
      ]
    }
  ]
}
```
````

### 示例 4：JSON Schema 表单（`SchemaForm`）收集结构化参数

表单复用 Helmx 的共享 `SchemaForm`。`object.properties` 自动分组，数组可增删和排序，简单字典可编辑键值。`format: "date"` 产生日期控件，`"date-time"` 和 `"time"` 保留时区偏移。内联和绑定的 Schema 都限制字段总数和嵌套深度。 日期、时间和日期时间范围可用对应的 `x-helmx.widget` 组合两个端点。`timezone` 提供可搜索的时区列表。标准 `if`、`then` 和 `else` 的简单分支可控制同组字段的必填和可用状态。

````markdown
```ui
{
  "component": "SchemaForm",
  "title": "发起发布检查",
  "description": "选择目标环境、仓库目录与评审模型，提交后自动继续执行",
  "browseNodeId": "local",
  "schema": {
    "type": "object",
    "required": ["env", "repoDir"],
    "properties": {
      "env": { "type": "string", "title": "环境", "enum": ["staging", "prod"], "default": "staging" },
      "repoDir": { "type": "string", "format": "directory", "title": "仓库目录" },
      "model": { "type": "string", "format": "model", "title": "评审模型" },
      "retries": { "type": "integer", "title": "重试次数", "minimum": 1, "maximum": 5, "default": 2 },
      "dryRun": { "type": "boolean", "title": "演练模式", "default": true }
    }
  },
  "submitLabel": "开始检查",
  "action": {
    "type": "helmx:send",
    "target": "current",
    "text": "请对目录 {$form.repoDir} 的 {$form.env} 环境执行发布检查（retries={$form.retries}, dryRun={$form.dryRun}）"
  }
}
```
````

## 核心能力与工作机制

本插件遵循**机制与策略分离**：内核仅提供 `markdown.codeBlock` 扩展点，所有 JSON Spec 规范化、同源校验、安全求值、状态运行时与交互原语均由本插件负责，宿主核心零声明式 JSON 渲染轨道。

### 1. 双形态 Spec、根对象与资源限额

渲染器支持两种等价的 JSON Spec（限单层 JSON 对象）：

- **树状简写（推荐）**：`{ "component": "Card", "title": "...", "children": [...] }`，其中 `children` 可混放子节点对象或纯字符串（纯字符串自动转为 `Text` 正文）。
- **扁平形态**：`{ "root": "id", "elements": { "id": { "type": "Card", "props": {}, "children": ["childId"] } } }`，适合深层结构化生成；规范化阶段检测循环引用与节点复用，发现环或缺失节点即在该位置显式降级，不影响有效兄弟节点。

两种形态都接受根级 `data`（不可变快照，`$data`）、`state`（可变初始状态，`$state`）、`result`（`$result` 初值，供刷新前展示快照）与 `refresh`（工具栏刷新按钮的 `helmx:action` + `resultKey` 声明）。聊天里的 `ui` 块是独立 Spec，不绑定所属插件，也不注入插件私有的文档订阅。

所有 Spec 受固定规模防线约束（客户端与 `validate_spec` 共用同一份校验器）：嵌套深度 `MAX_SPEC_DEPTH = 32`、单卡 `MAX_SPEC_NODES = 1000` 节点、表格 `MAX_TABLE_ROWS = 500` / `MAX_TABLE_COLUMNS = 32`、图表 `MAX_CHART_POINTS = 500` / `MAX_CHART_SERIES = 12`；超限一律显式 Callout（截断说明），绝不静默丢弃。

### 2. 29 个标准原语

| 分类 | 原语清单 |
| :--- | :--- |
| 布局与展示（14 个） | `Stack`、`Card`、`Text`、`Badge`、`Markdown`、`MetricGrid`、`MetricCard`、`KeyValueList`、`Callout`、`Steps`、`BarList`、`Table`（排序/即时搜索/列筛选/外部联动 `filter`/跨页多选/批量动作/分页/汇总行/行展开/导出/`rowActions`）、`Accordion`、`Slot`（插件视图专用子插槽） |
| 表单与交互（8 个） | `TextInput`（`inputType:"number"` 预算输入；密码用 `secret:true`，`inputType` 仅 `text|number`）、`Select`、`Switch`、`CheckboxGroup`、`SchemaForm`、`Button`、`ActionBar`、`Tabs` |
| 图表（7 个） | `LineChart`、`BarChart`、`DonutChart`、`Sparkline`、`Progress`、`Heatmap`、`Trend`（`onSelect` 点击联动写入状态） |

所有原语支持通用 `visible`（布尔或表达式）；表单控件支持 `bind` 读写 `$state`；金额、百分比、日期、字节、耗时等格式化在表格、图表与指标卡之间共用同一实现。完整 Props 契约由受管技能随需展开：`load_skill({ skillId: "generative-ui", path: "references/components.md" })`。

### 3. 状态、刷新与结果生命周期

- **作用域**：`$data`（根 `data`，不可变）、`$state`（根 `state`，经 `bind` / `state:set` / `state:reset` 读写，键为安全顶层名 `^[A-Za-z_][A-Za-z0-9_-]{0,63}$` 且禁 `__proto__` / `constructor` / `prototype`）、`$result`（根 `result` 初值，`helmx:action resultKey` 成功后原位写入并更新快照时间）、`$row` / `$selection` / `$rows`（表格）、`$value` / `$form`（表单）、`$category` / `$series` / `$item`（图表点击）。
- **手动刷新**：只有声明了根 `refresh` 的卡片才有工具栏刷新按钮；点击后以 `intent: 'query'` 发起、`refreshing` 在途、成功写 `$result.<resultKey>` 并更新 `snapshotAt`、失败内联报错可重试并保留上次结果。**只读由服务端保证**：内核在 `prepareAction` 单点核验委派后的最终动作确为 `readOnly: true`（声明 `readOnly` 必须同时 `idempotent`，否则注册即 400），非只读返回 `403 action_not_read_only`；`intent` 只能由 HTTP `?intent=query` 携带（插件与 `run_action` 无法设置），且严格三态：缺省为普通调用、恰好一个 `query` 为查询、空值（`?intent=` / `?intent`）/ 重复（任意顺序）/ 其他值（`Query`、`mutation`、`1`…）一律 `400` 并在进入 handler 前拒绝；参数名区分大小写（`?INTENT=query` 是无关参数，走普通路径），`intent` 放进 body 会被严格 Schema 拒绝（它是传输控制参数，不是动作 input）。客户端 `callAction(..., { intent: 'query' })` 只会产生合法 URL，以上仅针对手工 HTTP（`curl`）；Spec 里没有任何字段能「自证」只读。核心只读动作包括 `core:nodes.list` 与 `core:conversations` 的读取和检索动作；普通带 `resultKey` 的按钮动作语义不变。
- **初始与结果衔接**：`result` 初值与运行结果分离——刷新结果不会回写进 Spec 初值，也不会被固定保存。
- **历史与固定**：重开会话只还原 Spec 中的 `data` / `state` / `result` 初值。「固定」是一次**显式**点击（卡片没有所属会话时按钮直接隐藏，不会只在内存里假装固定），把卡片保存到右侧「JSON 卡片」工作台（`usePersistedState`，`tier: 'local'`，`scopeKey: 'conv:<id>'`，随会话删除回收）。保存内容为 `{ id, title, code, params, createdAt, conversationId }`：`code` 是**原文** Spec 源码（静态 `data` 快照自然随源码保留），`params` **只收本 Spec 中作为 `bind` 目标的安全顶层标量 `$state` 值**——由 `state:set` 从 `$row` / `$category` / `$selection` 派生的运行时状态不落盘；对象/数组丢弃，`secret`/`password`/`token`/`credential`/`api_key` 等键名与 `sk-`/`Bearer` 等值一律过滤；上限 20 条 / 28 KiB，单条超预算直接拒绝。**不保存** `$result`、运行时刷新结果或任何动作产物；重开时以 `params` 作为 `initialState` 挂载，不自动执行任何动作。工作台可查看、编辑参数（只能改已有键）后保存、重开（带 `entryId` 深链）与经危险确认删除；切换会话立即关闭详情，列表按会话隔离。尚无固定卡片时工作台只显示标题与固定提示，不出计数工具条。卡片身份由源码哈希 + 会话决定，同一会话中内容完全相同的两个 `ui` 块共享一个固定条目。**如实边界**：固定层只过滤 `params`，不消毒源码——若模型把密钥写进 Spec 文本本身，固定会连同源码保存，这是 Spec 问题而非固定层泄漏。

### 4. 安全表达式求值器

属性值支持数据绑定表达式，求值器是**纯路径解析器**——不使用 `eval`、`Function` 或任意 JS 执行：

- **三种等价路径语法**：花括号点路径 `{$docs.index.items}` / `{$row.conversationId}` / `{$form.env}` / `{$value}`；花括号方括号字符串键 `{$docs["cron-jobs"].items[0]}`；斜杠 JSON Pointer `/$docs/status/summaryText`。
- **求值作用域与类型保留**：仅读取对象自有属性，天然阻断 `__proto__`、`constructor`、`prototype` 等原型链逃逸；整个属性值恰为单个表达式时保持原始 JS 类型，嵌入长字符串则转为插值；缺失路径渲染为 `--` 而非报错。
- **机密边界**：`secret` 输入值只进入该控件附带动作的 `input`，不进入 `bind`、`$state`、`$result`、通知、导出与失败文案；失败报错使用不含原始载荷的安全错误。

### 5. 声明式动作指令

`action` 字段的值是**单个**指令对象（不支持数组链式执行），动作只在用户显式点击或提交时触发：

| 指令 | 结构 | 说明 |
| :--- | :--- | :--- |
| `helmx:action` | `{ "type": "helmx:action", "pluginId", "actionId", "input", "resultKey?" }` | 调用已启用插件的后端动作（先用 `helmx actions list` 或 `run_action describe` 确认清单与 Schema）；`resultKey` 把返回值写入 `$result.<key>` |
| `helmx:open` | `{ "type": "helmx:open", "target", "split" }` | 打开目标会话（`conversation:<id>`）、插件视图（`screen:<pluginId>/<screenId>`）或产物弹窗（`artifact:<id>`）；`split: true` 在右侧舞台打开 |
| `helmx:send` | `{ "type": "helmx:send", "target": "current", "text", "whenBusy?" }` | 以人类来源向会话提交输入；仅当 `target` 省略或显式 `"current"` / `"conversation:current"` 时指向当前会话，显式表达式求值失败直接报错，绝不静默误发 |
| `state:set` | `{ "type": "state:set", "key", "value" }` | 卡片内写 `$state.<key>`（本地处理，不经宿主） |
| `state:reset` | `{ "type": "state:reset", "key?" }` | 重置单键或整个 `$state` 到 Spec 初值（本地处理） |
| `data:export` | `{ "type": "data:export", "data", "format": "csv" \| "json" \| "markdown", "filename?" }` | 浏览器内生成文件下载（CSV 公式注入防护、安全文件名），不上传服务端 |

每个控件有独立在途锁（在途重复点击丢弃），结果按派发序号写回，迟到响应不覆盖更新的状态；只读预览与流式占位下所有动作入口一律拒绝。

### 6. `validate_spec`：与渲染同源的校验

`builtin:json-render.validate_spec` 是插件注册的只读公共动作，服务端运行与客户端渲染**同一份**纯 TS 校验器（不引 React）：两种形态、未知组件、Props 类型、`bind` 键合法性、表达式作用域、循环/缺失节点、Tabs 子树统一限额、表格行列/图表点数与数据预算，以及无效局部显式降级、危险输入阻断。

- **Agent**：`run_action({ actionId: "builtin:json-render.validate_spec", input: { spec: <对象> } })` 或 `input: { specJson: "<JSON 文本>" }`（二选一；JSON 解析失败作为 issue 返回而非报错）。返回 `{ ok, issues: [{ path, code, message, severity }], stats, limits, components, actionTypes }`，`ok: true` 表示无 error 级诊断，warning 级仍会渲染但应修正。
- **CLI**：由 `inputSchema` 自动映射为动态命令（`helmx actions list --json` 查看命令路径与标志，`helmx <组> <子命令> --help` 查看完整选项），同样支持 `--input '<json>'`；服务端只接受 JSON 对象或 JSON 文本，不读取文件路径。
- **Web**：工作台「JSON 卡片」面板在固定/重开卡片时展示同一份诊断；无效 Spec 在卡片内显示降级 Callout 并保留有效兄弟节点。
- **对根 `refresh` 的只读前置反馈（仅提示，不自证）**：`validate_spec` 从真实宿主动作目录读取 `readOnly`，目标为只读动作（当前仅 `core:nodes.list`）零提示；目标非只读 → warning `action_not_read_only @ /refresh/actionId`（`ok` 仍为 `true`，服务端门控才是权威，运行时会以 `403 action_not_read_only` 拒绝并原位显示）；未注册或缺 `pluginId` → warning `path_not_found`；`checkActions: false` 为纯结构检查，不做存在性 / internal / 只读任何提示。普通 `helmx:action` 按钮不受此检查影响，Spec 也没有 `readOnly` / `intent` 自证字段。

### 7. 流式渐进与统一工具栏

- **流式**：宿主在 `MarkdownCodeBlockProps` 上通用传递 `streaming` / `interrupted`（零插件 ID 特判；按 remark position 判定围栏是否闭合，容器内围栏同样识别）。未闭合时渲染紧凑只读占位：已完整的标题、指标、子树与表格行随生成逐步出现，未闭合叶子以 `…` 标记，整个预览容器 `inert` 并带 `aria-busy`，运行时上下文为只读（`runAction` 不派发）；「查看源码」原地展开且跨帧保留开关状态。两种状态文案明确区分——生成中「正在生成卡片… · N 项已就绪」与中断「输出已中断，卡片未完成，源码已保留」；中断后即使 JSON 恰好完整也不挂载可交互卡片。增量扫描器只扫描新增后缀，不反复重解析整个缓冲。
- **工具栏**：每张卡片统一提供查看源码、复制数据、固定到工作台、全屏（源码与全屏为可停靠弹窗，只改布局不改只读语义）；高度超过 560px 的长卡片自动折叠并提供展开条；窄屏下工具栏换行、MetricGrid / ActionBar / 表单网格自动折行。刷新按钮仅在 Spec 声明了合法根 `refresh` 且运行时就绪后出现。

### 8. 受管技能 `generative-ui`

服务启动时通过 `ctx.host.skills.ensureSkill` 自举 `generative-ui`（`managedByPlugin: builtin:json-render`）：主 `SKILL.md` 保持简短（适用范围、形态、作用域、红线、校验流程与下钻索引），细节随需展开——`references/components.md`（29 原语契约）、`references/state-and-actions.md`（状态、动作、刷新、固定、导出、错误）、`references/examples.md`（分类可直接用示例），并保留 `references/primitives.md` 与 `references/actions.md` 作为 22 经典原语与三条宿主动作的速查。技能要求文本零 Emoji（图标使用 `lucide` 图标名）。

## 动作、工具与 CLI 速查

| 入口 | 用法 |
| :--- | :--- |
| `run_action` | `builtin:json-render.validate_spec`（只读、无副作用），`describe: true` 查看 Schema |
| CLI | `helmx actions list --json` 查看动态命令路径；`helmx <组> <子命令> --input '{"spec":{...}}'` 或 `--input '{"specJson":"..."}'` |
| HTTP | 与其他 `ctx.action` 一致自动映射（见「插件中心」核心能力目录） |
| 模型工具 | 不注册 `ctx.tool`；校验经 `run_action` 调用 |

前端扩展：`ctx.ui.markdownCodeBlock({ id: 'json-cards', languages: ['ui', 'json-render'], client: ... })`（组件 `JsonRenderCodeBlock`）与 `ctx.ui.workbenchPanel`（「JSON 卡片」工作台面板）。

## 配置、数据边界、L1 演进红线与停用语义

- **无配置与无后端持久状态**：不声明 `ctx.configSchema`、`ctx.doc` 或 `ctx.kv`；渲染、求值与状态全部在浏览器端完成，动作经宿主受控上下文代理。固定卡片是浏览器本地视图态（`usePersistedState`，`conv:<id>` 作用域），不是业务数据。
- **L1 边界与单真源收敛**：本插件定位为**对话内 L1 轻量临时卡片**——**冻结 DSL 语法与重组件能力**（不扩充 `repeat` 循环、多步动作链、Watcher、自定义表达式算子或 BI 级图表/表格交互）；需要持久业务状态、复杂交互或专属屏幕时一律走 L2 `client.tsx` 插件。所有 29 个原语 Props、动作指令、格式枚举与资源预算以 `spec-contract.ts` + `data-contract.ts` 为**唯一真源**，同时驱动：① 服务端/客户端 `validate_spec`；② 客户端 `prop-resolver.ts` 渲染期求值与统一动作/确认门控；③ `skill-contract-gen.ts` 自动生成的 `generative-ui` 技能参考段（由 `json-render-examples.test.ts` 锁定零漂移）。
- **失败与流式语义**：流式未闭合显示只读占位；闭合后若遇未知组件、循环引用、超限或非法动作字段，在卡片内或通知栏给出显式诊断，绝不静默留空。
- **停用语义**：停用后 `generative-ui` 技能、`validate_spec` 动作与工作台面板立即消失（下一回合模型不再看到该技能，显式 `load_skill` 返回 `403 skill_not_available`），消息中的 ```` ```ui ```` / ```` ```json-render ```` 平滑回退为普通代码块，不留幻影提示词。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 插件入口（代码块注册、工作台、`validate_spec` 与技能自举） | `packages/plugins/src/json-render.ts` |
| 单真源契约、规则校验与 Skill 契约段生成 | `packages/plugins/src/json-render/spec-contract.ts`、`data-contract.ts`、`skill-contract-gen.ts`、`client/spec-normalize.ts` |
| 卡片运行时、契约驱动求值与渲染上下文 | `json-render/client/prop-resolver.ts`、`primitive-context.ts`、`card-runtime.ts`、`card-view.tsx`、`spec-action.ts`、`evaluator.ts` |
| 原语、表格与图表 | `json-render/client/primitives-*.tsx`、`primitive-schema-form.tsx`、`spec-primitives.tsx`、`table*.ts(x)`、`chart*.ts(x)` |
| 流式渐进与工作台壳 | `json-render/client/stream*.ts(x)`、`card-shell.tsx`、`workspace/` |
| 受管技能与参考文档 | `packages/plugins/src/json-render/skill/`（`SKILL.md`、`references/*.md`） |
| 测试 | `packages/plugins/test/json-render-*.test.ts`（含 `json-render-examples.test.ts`：技能与文档示例全部经真实校验器）、`packages/web/test/json-render-action-feedback.test.ts`、`packages/web/test/markdown-codeblock-plugins.test.ts` |

## 相关文档

- [渠道与微应用指南](../guides/channels-and-apps.md)：交互式卡片与对话体验实践
- [Mermaid 图表](mermaid.md)：同属 `markdownCodeBlock` 扩展点的图表渲染插件
- [插件系统设计与契约](overview.md)：`ctx.ui.markdownCodeBlock`、`ctx.ui.workbenchPanel` 与受管技能机制
