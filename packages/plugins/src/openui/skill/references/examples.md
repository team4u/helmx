# Interactive cards

## Choose tasks and see a live total

```ui
root = Card([tasks, total], "建议执行的任务")
$picked = ["tests", "mobile"]
tasks = ChoiceGroup([{label:"补充测试", value:"tests", description:"验证边界条件"}, {label:"优化移动端", value:"mobile", description:"检查窄屏布局"}], $picked, true)
total = Text("已选择 " + @Count($picked) + " 项", "muted")
```

## Select a bar to filter a table

```ui
root = Card([chart, reset, detail], "构建耗时")
$day = "all"
rows = [{day:"周一",seconds:54},{day:"周二",seconds:39},{day:"周三",seconds:42}]
chart = BarChart(rows, "day", [{field:"seconds",label:"秒"}], {onSelect:@Set($day, @Event("category"))})
reset = Button("全部日期", @Reset($day))
detail = Table(rows, [{key:"day",label:"日期"},{key:"seconds",label:"耗时",format:"integer"}], {rowKey:"day",filter:{field:"day", value:$day,allValue:"all"},sortable:true,searchable:true,exportable:true})
```

## Derive a label and its bar from one sample

```ui
root = Card([readout, progress], "存储用量 · 示例数据")
used = 68.1
total = 100
readout = Metric("占用率", used / total, {format:"percent",decimals:1})
progress = Progress(used, total, {label:"已用空间（GiB）"})
```

## Reopen a snapshot, then refresh explicitly

```ui
root = Card([summary], "节点", @Refresh("core:nodes.list", {}, "snapshot"))
$snapshot = []
summary = Table($snapshot, [{key:"id",label:"节点"}], {empty:"点击刷新获取节点"})
```

## Submit a validated draft to the conversation

```ui
root = Card([form], "讨论主题")
form = SchemaForm({type:"object",properties:{topic:{type:"string",title:"主题"}},required:["topic"]}, @Send(@Event("form.topic")), {submitLabel:"发送到会话"})
```

`@Event` reads a field supplied by the gesture. Buttons and `@Refresh` supply no event fields. Use a declared variable, a literal or an `@Each` iterator in their inputs. Use `value` for controls, `form` for schema submissions, `row.id` for row actions, `selection.keys` and `selection.rows` for batch actions, `filter.search` for table search, and `category`, `value`, `series`, `item`, `index` for chart selections. For category hits on a line or bar chart, `series` is the field name and `value` is its number when only one series is visible. Both are null when several series are visible. Use `@Event("item")` for the full row. Use `@Event` only as a direct argument or as an object or array value. Missing fields stop dispatch. Selection and filter callbacks accept local actions only.
