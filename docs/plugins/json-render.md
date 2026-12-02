# JSON 卡片渲染（`builtin:json-render`）

`builtin:json-render` 接管聊天回复中的 ```` ```ui ```` 与 ```` ```json-render ```` 代码块，把安全的声明式 JSON Spec 实时渲染为指标卡、交互表格、进度条与操作表单卡片，并自举 `generative-ui` 技能教导模型在合适场景产出标准 Spec。

## 为什么好用 / 适用场景

- **让多维数据与操作按钮直接落在对话里**：比起密密麻麻的纯文本或 Markdown 表格，指标总览卡（`MetricGrid`）和带行级操作按钮的 `Table` 让巡检结果、任务清单、节点状态一目了然。
- **点按钮即可继续推进工作**：卡片内的按钮、开关、下拉与表单均只由用户显式点击或提交触发，可直接打开关联会话/产物（支持分屏）、向当前会话发送后续指令，或调用已启用插件的后端动作。
- **流式不闪烁、安全零任意代码执行**：流式输出尚未闭合时平滑展示为源码块，完整闭合后切换为交互卡片；表达式求值器仅解析安全数据路径，绝不执行 `eval` 或任意脚本。

## 快速上手

在对话中直接让模型「用 `ui` 卡片展示」，模型会自动按 `generative-ui` 技能产出如下规范的 ```` ```ui ```` 代码块（以下两个示例均可直接复制测试）。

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

### 示例 2：带行级操作（`rowActions`）的交互表格

在 `Table` 的 `rowActions` 中可以通过 `{$row.<字段名>}` 引用当前行的真实数据：

````markdown
```ui
{
  "component": "Card",
  "title": "活跃协作会话",
  "children": [
    {
      "component": "Table",
      "columns": [
        { "key": "conversationId", "label": "会话" },
        { "key": "role", "label": "角色" },
        { "key": "status", "label": "状态" }
      ],
      "rows": [
        { "conversationId": 12, "role": "coder", "status": "等待评审" },
        { "conversationId": 15, "role": "reviewer", "status": "已完成" }
      ],
      "rowActions": [
        {
          "label": "分屏查看",
          "action": { "type": "helmx:open", "target": "conversation:{$row.conversationId}", "split": true }
        },
        {
          "label": "触发复核",
          "tone": "primary",
          "action": { "type": "helmx:send", "target": "current", "text": "请复核会话 #{$row.conversationId}（{$row.role}）的产出" }
        }
      ]
    }
  ]
}
```
````

### 示例 3：JSON Schema 表单（`SchemaForm`）收集结构化参数

使用 `SchemaForm` 可直接从标准 JSON Schema（`type: "object"`）渲染多字段表单（复用 `@helmx/plugin-client` 共享控件：`enum`、`multi-enum`、`string-list`、`number`/`integer`、`boolean`、`model`、`node`、`profile`、`directory`、`file` 及 JSON 兜底），校验通过后把类型化结果注入 `{$form.<字段>}` 与 `{$value}`：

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

本插件遵循**机制与策略分离**：内核仅提供 `markdown.codeBlock` 扩展点，所有 JSON Spec 规范化、安全求值与交互原语均由本插件负责，宿主核心零声明式 JSON 渲染轨道。

### 1. 双形态 Spec 与安全限额

渲染器支持两种等价的 JSON Spec（限单层 JSON 对象）：

- **树状简写（推荐）**：`{ "component": "Card", "title": "...", "children": [...] }`，其中 `children` 可混放子节点对象或纯字符串（纯字符串自动转为 `Text` 正文）。
- **扁平形态**：`{ "root": "id", "elements": { "id": { "type": "Card", "props": {}, "children": ["childId"] } } }`，适合深层结构化生成；规范化阶段会检测循环引用与节点复用，一旦发现环或缺失节点即退化为明确告警卡片。

所有 Spec 均受固定规模防线约束：`MAX_SPEC_DEPTH = 32`、单卡最多 `MAX_SPEC_NODES = 1000` 节点；聊天里的 `ui` 块是独立 Spec，不绑定所属插件，也不注入插件私有的文档订阅或表单 store。

### 2. 22 个标准原语

| 分类 | 原语清单 |
| :--- | :--- |
| 布局与展示（14 个） | `Stack`、`Card`、`Text`、`Badge`、`Markdown`、`MetricGrid`、`MetricCard`、`KeyValueList`、`Callout`、`Steps`、`BarList`、`Table`（支持 `rowActions` 注入 `{$row.field}`）、`Accordion`、`Slot`（插件视图专用子插槽） |
| 表单与交互（8 个） | `TextInput`（支持 `secret` 密码样式）、`Select`、`Switch`、`CheckboxGroup`、`SchemaForm`（基于标准 JSON Schema `type: "object"` 渲染多字段表单并校验，提交注入 `{$form.xxx}` / `{$value}`）、`Button`、`ActionBar`、`Tabs` |

完整 Props 契约由受管技能随需展开：`load_skill({ skillId: "generative-ui", path: "references/primitives.md" })`。

### 3. 安全表达式求值器

属性值支持数据绑定表达式，求值器是**纯路径解析器**——不使用 `eval`、`Function` 或任意 JS 执行：

- **三种等价路径语法**：
  1. 花括号点路径：`{$docs.index.items}`、`{$row.conversationId}`、`{$form.env}`、`{$value}`；
  2. 花括号方括号字符串键：`{$docs["cron-jobs"].items[0]}`；
  3. 斜杠 JSON Pointer：`/$docs/status/summaryText`。
- **求值作用域与类型保留**：作用域限定 `$docs`（插件公开文档）、`$sessionDocs`、`$data`、`$row`、`$value`、`$form`；仅读取对象自有属性，天然阻断 `__proto__`、`constructor`、`prototype` 等原型链逃逸。当整个属性值恰为单个表达式时保持原始 JS 类型（数字/布尔/数组/对象）；嵌入长字符串中则转为插值；花括号内不以 `$` 开头的内容原样保留为普通文本。

### 4. 三大声明式动作指令

动作只在用户显式点击按钮或提交表单控件时触发（纯展示原语禁止自动触发），单输入控件通过 `{$value}` 传值，`SchemaForm` 校验通过后同时通过 `{$form.<字段>}` 与 `{$value}` 传值：

| 指令 | 结构 | 说明 |
| :--- | :--- | :--- |
| `helmx:action` | `{ "type": "helmx:action", "pluginId", "actionId", "input" }` | 调用已启用插件的后端动作（使用前应先通过 `helmx actions list` 或 `run_action` 确认动作清单与 Schema） |
| `helmx:open` | `{ "type": "helmx:open", "target", "split" }` | 打开目标会话（`conversation:<id>`）、插件视图（`screen:<pluginId>/<screenId>`）或产物弹窗（`artifact:<id>`）；`split: true` 在分屏面板打开 |
| `helmx:send` | `{ "type": "helmx:send", "target": "current", "text", "whenBusy?" }` | 以人类来源向会话提交输入；仅当 `target` 省略或显式写为 `"current"` / `"conversation:current"` 时指向当前会话，显式传入表达式求值失败时直接报错提示，绝不静默误发到当前会话 |

完整动作细节随技能下钻：`load_skill({ skillId: "generative-ui", path: "references/actions.md" })`。

### 5. 受管技能 `generative-ui`

服务启动时通过 `ctx.host.skills.ensureSkill` 自举 `generative-ui`（含 `SKILL.md`、`references/primitives.md` 与 `references/actions.md`，`managedByPlugin: builtin:json-render`），指导模型何时该使用、何时保持普通 Markdown，并要求文本零 Emoji（图标使用 `lucide` 图标名）。

## 动作、工具与 CLI 速查

本插件不注册 `ctx.action`、模型工具或 CLI 命令，仅通过以下前端扩展与服务集成：

- **代码块渲染扩展**：`ctx.ui.markdownCodeBlock({ id: 'json-cards', languages: ['ui', 'json-render'], client: ... })`（组件 `JsonRenderCodeBlock`）。
- **受管技能**：`generative-ui`（随插件服务启停自动加入/移出可用技能目录）。

## 配置、数据边界与停用语义

- **无配置与无后端状态**：不声明 `ctx.configSchema`、不声明持久 `ctx.doc` 或 `ctx.kv`，渲染与表达式求值全部在浏览器端完成，动作执行通过宿主受控上下文代理。
- **失败与流式语义**：流式输出途中未完整闭合的 JSON 自动降级展示为标准带复制按钮的代码块；闭合后若遇到未知组件、循环引用、超节点上限或非法动作字段，会在卡片内或通知栏给出显式诊断，绝不静默留空。
- **停用语义**：停用后 `generative-ui` 技能立即从可用技能目录消失（下一回合模型不再看到该技能，显式 `load_skill` 返回 `403 skill_not_available`），消息中的 ```` ```ui ```` / ```` ```json-render ```` 自动平滑回退为普通代码块展示，不留幻影提示词。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 插件入口（代码块注册与技能自举） | `packages/plugins/src/json-render.ts` |
| 受管技能与参考文档 | `packages/plugins/src/json-render/skill/`（`SKILL.md`、`references/primitives.md`、`references/actions.md`） |
| 前端规范化、求值、动作解析与原语 | `packages/plugins/src/json-render/client/`（`index.tsx`、`spec-normalize.ts`、`evaluator.ts`、`spec-action.ts`、`primitives-display.tsx`、`primitives-interactive.tsx`、`primitive-schema-form.tsx`） |
| 测试 | `packages/plugins/test/json-render-dsl.test.ts`、`packages/plugins/test/json-render-evaluator.test.ts`、`packages/plugins/test/json-render-send-target.test.ts`、`packages/plugins/test/json-render-schema-form.test.ts`、`packages/web/test/json-render-action-feedback.test.ts`、`packages/web/test/markdown-codeblock-plugins.test.ts` |

## 相关文档

- [渠道与微应用指南](../guides/channels-and-apps.md)：交互式卡片与对话体验实践
- [Mermaid 图表](mermaid.md)：同属 `markdownCodeBlock` 扩展点的图表渲染插件
- [插件系统设计与契约](overview.md)：`ctx.ui.markdownCodeBlock` 与受管技能机制
