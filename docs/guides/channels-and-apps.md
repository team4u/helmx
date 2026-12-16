# 外部聊天渠道、交互卡片与全栈微应用指南

Helmx 不只是一个浏览器里的单窗口问答框。你可以把微信、飞书、Telegram、Discord 等聊天终端接入为「人类交互渠道」，让助手直接在回复中画出可点击的交互卡片和矢量图表，甚至让助手用一句话为你造出一个能持久化存数据、随时打开复用的全栈微应用。

> 想看卡片和定时任务怎么配合：[周五的周报草稿](../scenarios/weekly-report.md)。

---

## 一、在微信 / 飞书 / Telegram / Discord 中直接对话（人类交互渠道）

### 1. 解决什么问题

出门在外、在手机上办公，或者团队日常都在聊天软件里沟通时，不需要切回浏览器即可把聊天终端连到指定的 Helmx 角色会话：你在聊天软件里发的话直接进入对应会话，助手的最终回复原路送回聊天窗口。

### 2. 如何识别与授权交互渠道

只有通过 `ctx.humanChannel` 声明自己的外部插件，才能作为受认可的**「人类交互渠道」**工作：

- **一眼识别权限**：打开左侧边栏**「设置 -> 插件中心」**，此类插件的卡片与详情抽屉会醒目标出**「人类交互渠道」**徽章与风险说明。
- **启用即授权，停用即吊销**：当你点击开关**启用**该渠道插件时，即明确授权它代表你本人向人类会话投递消息与控制操作；一旦**停用**，其渠道句柄立即失效，无法再写入或控制任何人类会话。
- **消息来源可信、渠道边界清晰**：经渠道发来的每一条消息，在 Helmx 时间线气泡上方都会带**「来自 `<渠道名称> · <发送者>`」**标签（`origin: 'human'` 与 `input.channel` 均由系统宿主统一盖章，任何插件都无法伪造或冒充人类渠道）。同时，`HumanChannelHandle` 句柄仅面向人类会话，不会误操作定时任务、Webhook 等自动化会话。

### 3. 在聊天软件里能执行哪些操作

接入人类交互渠道后，你在外部聊天窗口里除了普通文字、图片/文件多轮对话之外，还可以直接使用常见会话控制与提问审批能力：

| 常见操作 | 说明 |
| --- | --- |
| 发送普通消息 / 附件 | 以人类本人身份进入绑定的会话，支持排队与防重放去重 |
| `/new` | 新建一条人类归属的新话题会话 |
| `/clear` | 重置当前会话上下文（保留历史条目记录，从干净上下文继续） |
| `/compact` | 触发一次后台上下文精简 |
| `/fork` | 基于当前节点分叉出一条新会话 |
| `/stop` | 中止当前正在运行中的助手回合 |
| `/retry` | 回合出错或中断后，基于已有进度原地继续 |
| 回答 `ask_user` 提问 | 当模型提出结构化确认或选择题时，直接在聊天软件里回复选项即可完成审批 |

> **如何接入自己的渠道插件**：如果你或团队要对接微信、飞书、Telegram、Discord 等机器人网关，只需编写一个外部插件并在 `definePlugin(ctx)` 内调用 `ctx.humanChannel({ label, icon?, description? })`，配合 `onTurnSettled` 事件中的 `assistantText` 把完整回答回传给对应聊天会话即可。完整代码模板与安全边界见 [插件开发实战](../plugins/plugin-development.md)。

---

## 二、对话内的即时卡片与图表（L1 形态）

当你只需要在当前对话里更直观地看指标、点按钮、做对比，而不需要单独保存一个长期独立页面时，Helmx 默认内置了两种即时渲染能力（均可在「插件中心」按需停用）：

### 1. 交互式 UI 卡片（`builtin:json-render` + ```` ```ui ````）

直接在对话里让助手「用交互卡片总结结果」或「给我一个带按钮/表单的检查卡」，助手会自动按受管技能 `generative-ui` 输出一段 ` ```ui `（或 ` ```json-render `）JSON 描述，前端即刻渲染成交互组件：

- **支持的 29 种原语**：
  - 展示与布局：`Card`、`Stack`、`Text`、`Badge`、`Markdown`、`MetricGrid`、`MetricCard`、`KeyValueList`、`Callout`、`Steps`、`BarList`、`Table`（排序/即时搜索/列筛选/外部联动/跨页多选/批量动作/分页/汇总行/行展开/导出/行操作）、`Accordion`、`Slot`；
  - 交互与表单：`TextInput`（支持密文输入与数字预算输入）、`Select`、`Switch`、`CheckboxGroup`、`SchemaForm`、`Button`、`ActionBar`、`Tabs`；
  - 图表：`LineChart`、`BarChart`、`DonutChart`、`Sparkline`、`Progress`、`Heatmap`、`Trend`，点击数据点可写入卡片状态并与表格筛选联动。
- **卡片有状态、刷新靠点击**：根 `data` 是不可变快照，根 `state` 配合 `bind` 让筛选/开关/草稿在卡片内闭环；根 `refresh` 声明后工具栏出现刷新按钮，结果原位替换并盖时间戳，历史卡片重开永远是快照、不会自动执行任何动作。卡片可固定到右侧「JSON 卡片」工作台按会话复用。
- **安全且仅支持受控动作**：卡片内不运行任何任意 JavaScript 或 `eval`，动作只在用户点击/提交后触发——调用插件动作（`helmx:action`，可用 `resultKey` 把结果写回卡片）、跳转视图/会话/预览产物（`helmx:open`，支持在右屏打开）、向当前会话发指令（`helmx:send`），以及卡片内本地处理的 `state:set` / `state:reset` / `data:export`。模型可用 `builtin:json-render.validate_spec` 在回复前用与渲染同一份校验器检查 Spec。

更多原语字段与示例见 [JSON Render 插件](../plugins/json-render.md)。

### 2. Mermaid 矢量图表（`builtin:mermaid` + ```` ```mermaid ````）

助手输出的 ` ```mermaid ` 代码块会自动渲染为流程图、时序图、状态图、甘特图等，并自动适配浅色与暗色主题：

- **全屏缩放预览**：点击图表右上角「放大」，可进入全屏灯箱（支持 25%–800% 缩放、鼠标滚轮缩放、双指捏合、拖拽平移、一键重置、切换「图表 / 源码」及复制源码）。
- **语法小贴士**：在 Mermaid 节点文本中若包含英文括号 `()`、方括号 `[]` 或冒号 `:`，请使用双引号包住节点文案，例如：

```mermaid
flowchart LR
    A["拉取代码 (main)"] --> B{"静态体检通过?"}
    B -->|"是"| C["安装并启用微应用"]
    B -->|"否"| D["查看错误定位"]
```

更多说明见 [Mermaid 插件](../plugins/mermaid.md)。

---

## 三、用对话造一个「全栈微应用」（L2 形态）

### 1. 临时卡片 vs 全栈微应用，怎么选？

- **选临时卡片（L1）**：只看这一次结果（例如某次构建对比表、一次确认表单），不需要跨会话持久化数据。
- **选全栈微应用（L2）**：想要一个**可以存下来、自己有后台数据存储和独立界面、明天还能点开用**的小工具台（例如「家庭账单看板」「发布检查台」「接口 Mock 管理器」）。

在 Helmx 中，全栈微应用并不是一套受限的玩具机制，而是一个**声明了独立界面视图的标准外部插件**，拥有自己的数据文件、后端动作、定时服务和前端界面，且在浏览器和 CLI 下具备同源接口能力。

### 2. 一句话让助手生成、校验并安装

内核内置的自包含 **`plugin-dev`** 技能统一承接微应用与外部插件开发。想让助手给你写一个微应用，直接在对话里描述清楚你要解决的问题和数据需求即可：

```text
/skill:plugin-dev 帮我做一个全栈微应用「release-checklist」：记录每次发版的版本号、检查项勾选状态和备注，带列表、筛选和新增表单，通过体检后直接安装启用。
```

助手会自动按四步完成交付：

1. **生成标准脚手架**（不手写样板文件）：执行 `helmx plugins init <app-id> --dir <parentDir> --template app`，自动生成 `plugin.json`、`index.ts`、`client/index.tsx`、`tsconfig.json` 与离线类型提示 `.helmx/types/`。
2. **编写前后端代码**：后端用 `ctx.doc` / `ctx.sessionDoc` 持久化状态并用 `ctx.action` 暴露带 Schema 校验的动作；前端遵循 Helmx Quiet Surface 界面规范（`32/28/22px` 三档高度、零 Emoji、复用 `@helmx/ui` 与 `@helmx/plugin-client`）。默认不抢占左侧常驻导航栏空间，安装后即可在插件中心打开。
3. **强制静态与编译四阶段体检**：运行 `helmx plugins doctor <absDir> --json`，依次检查清单、后端加载、定义注册和前端编译，必须全部通过才会交付。
4. **安装或原地热更新**：运行 `helmx plugins install <absDir> --enable --json`（本地安装会把源码**复制**到 `<dataDir>/installed-plugins/<id>` 而非软链接；修改原工作区目录后，再次运行 `helmx plugins install <absDir> --enable` 或 `helmx plugins update <id>` 即可原地热更新并**保留已有 `ctx.doc` 业务数据**；如果是直接编辑 `<dataDir>/installed-plugins/<id>` 目录内的文件，则执行 `helmx plugins reload <id>` 热重载）。

### 3. 打开、更新与卸载微应用

- **在 Web 打开使用**：打开左侧边栏**「设置 -> 插件中心」**，切换到工具栏的**「应用视图」**筛选标签，就能集中看到所有带界面的微应用与视图插件：
  - 点击卡片上的**「打开视图」**直接全屏进入；
  - 点击**「右屏打开」**（或在详情抽屉点击「在右侧分屏并排打开」），把微应用固定在右侧分屏里边聊边操作。
- **安装外部来源插件/微应用**：点击插件中心右上角**「安装插件」**（或运行 `helmx plugins install <来源>`），支持三种来源：
  - npm 包：`npm:<package-spec>`
  - Git 仓库：`git:<repo>@<ref>` 或 HTTPS Git URL
  - 本机路径：`/absolute/path/to/plugin`（注意：路径在 **Hub 宿主机** 上解析，而非当前浏览器所在电脑）
- **更新与卸载**：受管安装的外部插件可在详情抽屉或列表顶部点击「更新」/「全部更新（N）」，也可以在详情抽屉「包管理」中点击「卸载插件」（会移除安装目录与注册记录，你在工作区保留的源码不受影响）。

> **安全边界提醒**：插件与全栈微应用在 Hub 进程内运行，拥有宿主机权限，**并非沙箱隔离**。请仅安装来自可信来源、或由你亲自审阅过代码的插件与微应用。

---

## 四、管理插件与查看「内核能力」

### 1. 扩展插件管理

在「扩展插件中心」中：

- **即时启停**：停用某插件后，它声明的工具、动作、CLI 命令、受管技能和前端 UI 入口会**立刻全部下线**，不留无效选项或幻影提示词。如果该插件当前还有在途任务，系统会拒绝停用并提示等待任务结束；如果插件正被其他插件依赖或持有持久资源，会列出受影响清单供你确认是否「强制停用」。
- **动态表单配置**：点开任意插件卡片进入详情抽屉，可直接在「配置项」卡片中填写开关、字符串、密钥（保存后脱敏隐藏，留空保持不变）、模型、节点或角色选择器。
- **一个入口只通向一处**：需要打开插件自己的管理页时，只用详情抽屉顶部的「打开视图 / 右屏打开」；摘要式的「设置面板」若只是再放一个跳转按钮，就不再单独注册。例如模型档位、端口映射、触发器与外部 ACP 代理都只保留管理页本身（端口映射另在「节点中心 -> 节点详情抽屉」直接可管；模型档位在「模型中心」搜索可达）。
- **扩展嵌入槽位**：部分插件会把能力无缝嵌入现有界面。例如启用 `builtin:magpie` 后，网关连通状态、诊断与实时配额只出现在**「模型与凭证中心 -> `magpie` 供应商详情抽屉」**一处（插件抽屉状态卡提供「模型中心：Magpie」直达链接），输入区状态栏只保留安静的配额入口（详情见 [Magpie 插件](../plugins/magpie.md)）。

### 2. 「内核能力」只读视图

在扩展插件中心顶部点击次级的**「内核能力」**按钮（也可在全局搜索中直接检索某个内核动作，或经 `#/settings/plugins/core` 深链、技能中心的「打开所属内核能力」进入），可以只读查阅 Helmx 内核本身提供的各领域能力（如 `core:conversations`、`core:profiles`、`core:nodes`、`core:plugins`、`core:skills`、`core:models`、`core:asks`、`core:host`）：

- 点开任意内核能力卡片，右侧抽屉会列出该域下所有内置 Action、是否幂等、对应的 `helmx` CLI 命令、完整的输入输出 JSON Schema，以及一键直达「技能中心」查看对应受管技能的入口；工具栏「返回插件列表」回到插件目录。

### 3. 命令行与触发器常用配合

- **定时与 Webhook 联动**：如果想让某个微应用或对话流程定时跑起来，可配合 [Triggers 插件](../plugins/triggers.md)。创建 Webhook 请在终端或 Web 界面进行（对话内禁止创建，以防密钥落入对话历史），调用 Webhook 时需携带三个请求头：`x-helmx-timestamp`（5 分钟防重放窗口）、`x-helmx-delivery-id`（用于投递幂等去重）和 `x-helmx-signature`（`sha256=<hex>`）。
- **常用插件 CLI**：

```bash
# 查看已安装插件与状态
helmx plugins list

# 开发微应用或插件常用闭环
helmx plugins init my-app --dir ~/my-plugins --template app
helmx plugins types ~/my-plugins/my-app
helmx plugins doctor ~/my-plugins/my-app
helmx plugins install ~/my-plugins/my-app --enable

# 修改工作区源码后，先体检再原地热更新（或执行 helmx plugins update my-app）
helmx plugins doctor ~/my-plugins/my-app
helmx plugins install ~/my-plugins/my-app --enable

# 若直接编辑 <dataDir>/installed-plugins/my-app 内的文件，则用 reload 热重载
helmx plugins reload my-app
```

完整的扩展机制与开发参考，见 [插件生态总览](../plugins/overview.md) 与 [插件开发实战](../plugins/plugin-development.md)。
