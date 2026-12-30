# 在回复中使用交互卡片（`builtin:openui`）

需要选择、计算、筛选或提交时，可以让助手“用交互卡片展示”。助手使用受管技能 `generative-ui`，在 `ui` 围栏内写 OpenUI Lang。卡片使用 Helmx 的主题、原生控件、表格和图表。只想看一张示意图时，可以让助手画[视觉卡片](visual.md)。

在 Web 对话中，助手可以调用 `present_ui`，把 `language` 设为 `ui`，用 `code` 提交一次完整程序。校验通过后，回答区使用工具记录中的同一份源码，无需再输出一遍。失败的尝试留在过程区，助手根据诊断修正。也可继续用围栏把卡片插在段落之间。

直接交付时，回执中的 SHA-256 摘要绑定语言和完整源码。源码含已登记机密时会被拒绝。回放时，如果源码被修改、截断或无法核对，卡片会提示不可用。ACP 会优先保留带回执的原文，超过会话记录预算时可能无法恢复。

卡片内的更多菜单可打开“检查布局”，切换 280 和 900 像素宽的只读实例。预览使用初始输入，保留原卡的编辑状态，不派发业务动作。发现溢出或小字时，可以核对原始源码与测量结果，确认后向当前会话请求调整。失败时默认收起源码，可复制诊断或主动请求助手在当前会话重新生成。界面不会自动发送错误或重放失败动作。

## 改变参数，立即看到结果

把下面的程序放进 `ui` 围栏。修改预算时，金额和进度条会一起变化。重置只改变这张卡片中的值。

```ui
root = Card([budget, remaining, used, reset], "本月预算")
$budget = 5000
spent = 3200
budget = TextInput("预算（元）", $budget, null, {inputType:"number", min:1, step:1})
remaining = Metric("剩余", $budget - spent, {format:"number", prefix:"¥"})
used = Progress(spent, $budget, {label:"已使用"})
reset = Button("重置", @Reset($budget))
```

## 点击刷新后读取真实数据

```ui
root = Card([table], "节点状态", @Refresh("core:nodes.list", {}, "nodes"))
$nodes = []
table = Table($nodes, [{key:"id",label:"节点"},{key:"online",label:"在线"}], {searchable:true,sortable:true,rowKey:"id",empty:"请从更多菜单刷新"})
```

在卡片的更多菜单点「刷新数据」。宿主以 `intent: query` 调用动作，服务端核验最终执行目标的 `readOnly` 声明。结果写入 `$nodes`，失败时保留原快照并显示原因。历史消息、切换标签和重新打开固定卡片均不会自动调用动作。

## 按内容选择组件

| 需求 | 可用组件 |
|---|---|
| 排版与信息层次 | `Card`、`Box`、`Grid`、`Row`、`Column`、`Divider`、`Text`、`Icon`、`Badge`、`Markdown` |
| 图文列表与分组 | `Tile`、`ListItem`、`KeyValue`、`Callout`、`Steps`、`Tabs`、`Accordion` |
| 输入与选择 | `ChoiceGroup`、`TextInput`、`Switch`、`CheckboxGroup`、`Select`、`Button`、`SchemaForm` |
| 比较与联动 | `Table`、`Metric`、`BarList`、`BarChart`、`LineChart`、`DonutChart`、`Sparkline`、`Progress`、`Heatmap`、`Trend` |

`Progress` 的分段必须非负且合计等于 `value`。如果合计超出 `max`，色块与无障碍表格均按实际合计归一化，进度提示标明已限制在上限。

表格支持搜索、三态排序、列筛选、跨页选择、分页、行展开、汇总、行操作、批量操作和导出。窄栏会把表头控件换行排列。点击图表中的数据点可以用 `@Set` 把分类写入筛选变量。完整的[联动、选择和表单示例](../../packages/plugins/src/openui/skill/references/examples.md)可直接复制。

## 生成与校验

先写 `root = Card([...])`，再逐行定义引用。用 `$变量` 声明本地初值，控件直接绑定变量。`@Each` 需要能在执行前确定最大长度的输入，例如静态列表或对静态列表的筛选。可在筛选条件中使用用户变量。相等比较写 `"=="`。从动作返回的动态行集可交给 `Table`。

模型可以调用 `builtin:openui.validate_spec`，输入 `code` 为不带围栏的源码。CLI 使用同一动作。

```sh
helmx openui validate 'root = Card([Text("Hello")])' --json
```

校验器返回 `ok`、`issues`、`stats`、`limits`、`components` 和 `actionTypes`。`checkActions` 默认为真，核对当前动作目录、可见性和刷新权限。传 `false` 只允许普通动作暂时缺失。已知动作仍会检查可见性、刷新权限和可确定的输入约束。机密接收字段始终要通过校验。助手直接提交 `present` 时始终核对目录。卡片在浏览器内重新检查，派发前再次核对动作。校验不执行任何业务动作。技能参考文件 `components.md` 由组件注册表生成。

## 动作与数据边界

`validate_spec` 和 `present` 都支持只读查询。`present_ui` 只返回校验回执，不创建独立资源，也不授予后续操作权限。用户点击时，`@Call` 和 `@Refresh` 通过宿主 `callAction` 传递卡片所属会话，刷新额外指定 `intent: query`。`@Send` 通过宿主 `submitInput` 提交到目标会话。宿主按当时的权限判断，目标动作停用或权限被撤销后，已通过校验的卡片也无法继续调用该动作。

`@Call` 和 `@Refresh` 使用与 `run_action` 相同的 `pluginId.actionId`。直接复制动作发现结果的 `actionId`，例如 `core:nodes.list` 或 `builtin:openui.validate_spec`。插件标识中的冒号保留，插件和动作之间用点号分隔。校验失败时不会尝试其他写法或自动派发。

- `@Call("插件标识.动作名", 输入对象, "结果变量名")` 在用户操作后调用已注册的动作。结果变量要预先声明。输入与授权由宿主再次检查。危险按钮会请求确认，同一控件在途防重，迟到回复不能覆盖较新的结果。
- `@Open` 打开 Helmx 目标，`@Send` 向当前会话或指定会话发送文本，`@Export` 在本地导出 CSV、JSON 或 Markdown。`@Set` 和 `@Reset` 只更新当前卡片。
- 用 `@Event("row.id")`、`@Event("selection.keys")`、`@Event("form")` 或 `@Event("value")` 读取本次操作的数据。按钮和刷新动作没有事件字段，使用字面值或已声明的变量。校验器会拒绝控件无法提供的事件来源。实际数据缺失时停止派发。表格筛选、选择变化只允许本地动作。
- 用 `TextInput` 的 `secret:true` 收集机密。接收动作的输入 Schema 必须在顶层字符串字段上声明 `x-helmx.secret: true`。只能在 `@Call` 的输入对象中直接用一次 `@Event("value")` 给该字段赋值，不能有预填值、状态绑定或结果变量。含嵌套或条件机密字段的动作不能用于交互卡片。未声明接收字段时，请使用凭据设置页。不要把凭据放入源码。`SchemaForm` 拒绝声明机密的字段。
- 卡片只执行允许的 OpenUI 语句。禁用自动查询、轮询、任意脚本和多步宿主动作。单卡最多 128 KiB、展开后最多 1000 个组件、结构深度最多 32 层，另有计算与数据预算。未闭合时只预览，输出中断保留源码。

## 固定与重开

有标题的卡片在标题行右侧显示更多菜单。无标题时，桌面端移入卡片或用键盘聚焦即可显示，触屏设备在卡片下方靠右显示。在菜单中可以查看源码、复制、放大、固定或取消固定。固定后在当前会话的「交互卡片」工作台重开，支持改名、编辑参数和删除。只保存源码、标题、必要元数据及允许恢复的标量输入，排除机密和动作结果。每个会话最多 20 张卡片，总预算 28 KiB。固定新卡时按最近使用顺序保留能容纳的条目。

`ui` 围栏只读取 OpenUI Lang。旧 JSON 声明和旧固定记录不再加载。停用插件后，渲染入口、工作台、校验动作、CLI 子命令和技能一并撤下，普通代码块仍可阅读。
