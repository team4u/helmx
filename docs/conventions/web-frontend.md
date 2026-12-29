# Web 前端工程规范（Quiet Surface 与样式约束）

> **读者、解决的问题与核心速览**
> - **适用读者**：`@helmx/ui`、`@helmx/plugin-client`、`@helmx/web` 维护者及开发前端扩展的插件作者。
> - **解决的问题**：统一控制台与全部插件 UI 的视觉密度、组件原语、模态层级与响应式触控规范，防止样式权重失控、原生控件混用或破坏 Fast Refresh。
> - **核心速览**：
>   - **Quiet Surface 单一真源**：CSS 固定 6 层 `@layer`；零 Emoji（统一 `HelmxIcon`）；三档高度 `32/28/22px`、`Button` 5 变体默认 `secondary`；全仓禁原生 `<select>` 与手写浮层。
>   - **弹窗导航与 3 档阅读标尺**：详情弹窗沿用页面路由，预览深链使用 `modal` 参数。命令面板等宿主瞬态弹窗和目录选择器等局部弹窗由各自的状态控制。
>   - **工程硬门禁**：所有 `:hover` 必须包在 `@media (hover: hover)` 内；6 项静态门禁（`focus-ring-erasure`、`ellipsis-vertical-clip`、`no-positive-tabindex`、`no-nested-interactive`、`no-unconditional-keydown-stop`、`no-raw-global-keydown-in-plugin`）在 `pnpm check:hygiene` 与 `helmx plugins doctor` 双端 1:1 强制拦截；单行文本省略统一用 `.truncate` 或 `overflow-x: clip; min-width: 0; white-space: nowrap; text-overflow: ellipsis`（禁 `overflow: hidden` 与 `< 1.35` 行高裁切字母上下伸部）；`.tsx` 严守 Fast Refresh 只导组件与 TS 类型；全量设置写用 `PUT`，局部修改用 `PATCH`。

---

## 1. 架构分工与样式层级真源

Web 前端视觉体系以 [`.helmx/skills/helmx-ui/SKILL.md`](../../.helmx/skills/helmx-ui/SKILL.md) 为设计语言规范，按单向包职责拆分：

| 包名 | 职责与边界 |
| :--- | :--- |
| **`@helmx/ui`** | Quiet Surface 设计令牌（[tokens.css](../../packages/ui/src/tokens.css)）、基础排版与 Radix UI 封装原语；零插件或业务状态依赖。 |
| **`@helmx/plugin-client`** | 插件 `client.tsx` 唯一允许引用的运行时 SDK（导出 `usePluginContext`、`usePluginDoc`、`useTimelineToolCalls`、`ModelPickerControl`、`MarkdownView`、`PluginSlot` 等；`ScreenFrame` 属于宿主 `@helmx/ui` 而不向插件导出）；**严禁反向依赖 `@helmx/web`**。 |
| **`@helmx/web`** | 主控制台布局、会话引擎客户端、导航状态树与弹窗编排；通过 `window.__HELMX_SHARED__` 向异步加载插件暴露共享原语实例。 |

`@helmx/ui` 的 `TreeSelect` 支持树形单选和多选。默认选择叶子节点，`selectionMode="nodes"` 时可以直接勾选带 `value` 的分支，包括空分支。调用方传入 `nodes`、当前 `value`、稳定的 `getId`、`onChange` 和无障碍标签。开启 `multiple` 后，默认勾选父项会选中可选后代。节点模式下，勾选父项只返回该父项，已选后代由它覆盖。筛选时传 `filterKey` 和匹配子树，保留完整 `value`，清空搜索可恢复浏览时的展开状态。已选祖先位于树外时，用 `included` 标记其覆盖的节点，这些节点显示为已勾选且不能重复添加。需要选择笔记时可直接使用 [Notes 选择器](../plugins/notes.md#在其他插件里选择笔记)。

[styles.css](../../packages/web/src/styles.css) 通过显式 CSS Cascade Layers 锁定全局样式覆盖关系：

```css
@layer reset, base, tokens, primitives, app, overrides;
```

任何业务组件样式处于 `app` 层，需要微调基础原语外观时无需堆砌高优先级选择器或滥用 `!important`。

---

## 2. 视觉令牌、控件标尺与零 Emoji 规范

### 2.1 零 Emoji 与原生控件禁令

- **严格零 Emoji**：所有导航项、按钮、徽章、空状态、错误信息及插件 `ctx.ui` 注册文案**一律禁止出现任何 Emoji**。图标统一使用 `@helmx/ui` 导出的 `HelmxIcon`（底层映射 `lucide-react`），无合适图标时直接保留清晰文本。
- **禁原生离散控件与手写浮层**：全仓与插件前端**禁止使用原生 `<select>`、原生 `<input type="search">` 以及手写 `position: fixed/absolute` 浮层**。必须使用 `@helmx/ui` 提供的 Radix 封装组件：`<Select>`、`<SearchBox>`、`<DropdownMenu>`、`<Popover>`、`<Tooltip>`、`<ModalDialog>` 与 `<ConfirmDialog>`。
- **输入框菜单**。`+` 从上到下分为上传附件、引用、提示模板、输入历史一组，临时问、单独讨论、计划模式一组，最后是全部命令。按场景和插件启用状态隐藏不可用项及空分组。普通插件命令只进命令面板。会话管理放在右上角「···」，发送区保留执行控制和按需出现的长文展开按钮。
- **输入区附属列表浮层唯一原语与工具栏同阶对齐**：所有挂载于输入区（会话 Composer、`MarkdownEditor`、Notes `[[`、Terminal `SendBox` 等）的命令、引用/补全及可搜索历史列表浮层，**一律使用 `@helmx/ui` `<CompletionPopoverShell>` + `<PopoverHeader>` + `<PopoverItem icon? badge? meta? trailing?>` + `useListKeyboardNav`**（需内嵌搜索时通过 `header` + `search={{ value, onChange, ... }}` + `triggerRef` + `onReturnFocus` 交由原语统一托管 `surface="subtle"` 搜索栏、触控免弹软键盘、IME 两段式 `Esc` 与回焦；行尾微动作使用 `.helmx-completion-row` + `.helmx-completion-row-actions` 单停点 Tab），**严禁退回裸 `<PopoverRoot>/<PopoverContent>` 手写平行壳子或私有宽高/行样式**。输入区工具栏并排图标触发器（`+`、长文展开；`@`、`/`、提示模板与输入历史统一收进 `+` 菜单，所有屏一致，历史浮层以 `+` 为触发器）严格统一 `size="sm"`（`28px`），并以中性 `data-state="open"`（`--bg-muted`）表达菜单/浮层展开态，禁止将 `--accent` 的 `active` 用于瞬态浮层开关。

### 2.2 控件尺寸、Button 变体与 Z-Index 阶梯

1. **三档密度令牌**（[tokens.css](../../packages/ui/src/tokens.css)）：
   - **`md`（标准表单）**：`--control-h-md: 32px`、`--control-font-md: 13px`
   - **`sm`（工具栏、紧凑面板与编辑操作栏）**：`--control-h-sm: 28px`、`--control-font-sm: 12px`
   - **`xs`（行内标签与轻量触发器）**：`--control-h-xs: 22px`、`--control-font-xs: 11px`
2. **5 变体 `Button` 与 `ToggleChip`**：`Button` 默认变体为 **`secondary`**；`primary` 严格限定为当前视图最核心的单一主行动，其余操作按需选用 `ghost`、`danger` 或 `inline`（无边框紧凑行内微动作）。行内可切换/多选高亮标签统一使用 `@helmx/ui` 的 **`<ToggleChip>`** + **`<ToggleChipGroup>`**（对齐 `sm 28px` / `xs 22px` / `md 32px` 三档高度，仅以 `--accent` 描边/底色/字色高亮表达选中，严禁渲染冗余勾选框或 `+` 图标，自带语义图标选中时保持原图标）。
3. **Z-Index 分层**：所有浮层严禁写死任意魔数 `z-index`，统一消费语义令牌：
   - 常规内容与局部浮层：`--z-base`（`1`）-> `--z-composer-popover`（`40`）-> `--z-pane-popover`（`50`）
   - 状态横幅与移动端侧栏：`--z-banner`（`65`）-> `--z-mobile-nav`（`70`）-> `--z-mobile-backdrop`（`71`）-> `--z-mobile-drawer`（`72`）
   - 页面浮层依次使用 `--z-popover`（`80`）、`--z-toast`（`90`）、`--z-loading-overlay`（`95`）、`--z-modal` / `--z-tooltip`（`100`）、`--z-error-overlay`（`105`）和 `--z-dialog-top`（`120`）。
   - 打开的模态由共享浮层栈分配层级。每层从遮罩到窗口，再到所属菜单或提示依次升高。新一层遮罩覆盖前一层窗口及其附属浮层。
4. **双令牌轻柔焦点环、四档焦点语言与键盘可达容器**：
   - **焦点令牌**：[tokens.css](../../packages/ui/src/tokens.css) 仅保留两枚键盘焦点环令牌（旧的重黑框 `--focus-ring` 已彻底移除，由 `host-styles-boundary.test.ts` 的 `var(--token)` 闭合门禁防止回流）：浅色主题 `--border-focus: #c4c4ce`、`--focus-ring-soft: rgba(28, 28, 33, 0.03)`；深色主题 `--border-focus: #4c4c56`、`--focus-ring-soft: rgba(255, 255, 255, 0.04)`（略强于 `--border-strong` 一档的极轻发丝提示）；另设输入框聚焦边令牌 `--field-border-focus`（浅色 `#727280`、深色 `#8c8c9a`），专供文本输入类容器（composer、`Input`、`SearchBox`、`Select` 触发器、`MarkdownEditor`、终端发送框）的聚焦边框——键盘发丝环保持轻声，输入框聚焦必须一眼可辨；并在 [base.css](../../packages/ui/src/base.css) 中通过 `@media (forced-colors: active)` 锁定 `outline: 2px solid CanvasText !important` 保障系统高对比度模式永不被覆盖。
   - **四档焦点视觉语言**：① 平面/无边框触发器与复合行整行委托统一使用 `1px` 发丝环（独立元素 `box-shadow: 0 0 0 1px var(--border-focus)`；紧贴容器或位于 `overflow: hidden` 内时用 `inset 0 0 0 1px var(--border-focus)`），自定义裸 `<button>` 必须设置圆角；② 自带 `1px` 边框的描边按钮与卡片（`Button(secondary)`、`SelectCard`、`ToggleChip`）统一使用 `border-color: var(--border-focus)` + `box-shadow: 0 0 0 2px var(--focus-ring-soft)`；文本输入类容器（`Input`、`SearchBox`、`Select` 触发器、composer、`MarkdownEditor`）的聚焦边改用 `border-color: var(--field-border-focus)`，柔光环不变（无自身边框、以 `1px` 阴影模拟选中描边时为 `0 0 0 1px var(--accent), 0 0 0 3px var(--focus-ring-soft)`）；③ 实心主色/危险色按钮（`Button(primary|danger)`、`SplitButton(primary|contrast)`）使用间隙环 `box-shadow: 0 0 0 1.5px var(--bg-elevated), 0 0 0 2.5px var(--border-focus | --err-border)`；④ 全屏只读长滚动容器（`.timeline-scroll`、`.workbench-body`、`.preview-modal-body`、`.skill-reader-scroll`）设置 `tabIndex={0}` 与 `role="region"`，仅在左侧绘制 `2px` 边缘竖条（`inset 2px 0 0 0 var(--border-focus)` 或 `::before` `2px` 左竖条），禁止四周包围黑框，弹窗关闭通过 `<ModalDialog>` / `useDialogFocusReturn` 自动避免将回焦落到被动滚动容器上。
   - **复合行委托与嵌套输入框铁律**：凡「外层圆角容器 + 内层主 `<button>` + 兄弟次级按钮」的复合行/卡片，内层主按钮必须设 `outline: none; box-shadow: none;` 并委托给外层 `:has(<inner>:focus-visible)` 画整行 `inset 0 0 0 1px var(--border-focus)`——**内层擦除规则选择器须与 `:has(...)` 内参数归一化精确一致**（标准写法：`.foo-row:has(.foo-row-main:focus-visible) { box-shadow: inset 0 0 0 1px var(--border-focus); }` 配 `.foo-row-main:focus-visible { outline: none; box-shadow: none; }`，切勿加祖先前缀写成 `.foo-row .foo-row-main:focus-visible` 导致被 `focus-ring-erasure` 门禁拒绝）。当外层圆角容器通过 `:focus-within` 表达聚焦态时，内层 `<input>` / `<textarea>` 必须显式 `box-shadow: none;`（[base.css](../../packages/ui/src/base.css) 已对 `[role="combobox"]:focus-visible` 排除 `input`/`textarea`）。
   - **可缩放平移舞台（`<ZoomPanStage>`）**：舞台根节点内置 `tabIndex={0}`、`role="region"`（`box-shadow: inset 0 0 0 1px var(--border-focus)`）与容器级 `onKeyDown`，聚焦后支持四向方向键平移画布以及 `+`/`-`/`0` 缩放与重置。

---

## 3. 页面骨架、导航抽屉与弹窗

### 3.1 页面骨架、工作台与详情弹窗

**配置界面**按 [helmx-ui §4](../../.helmx/skills/helmx-ui/SKILL.md#organizing-settings-and-management) 选型。同一操作在桌面、手机和工作台沿用相同的顺序、文案和反馈。

| 场景 | 布局 | 保存行为 |
|---|---|---|
| 单个对象 | `ModalDialog` 内编辑，标题只出现一次 | `EditorActions` 放在 `footer`，取消退出编辑 |
| 独立设置 | `Screen` 内单列滚动，按用户任务分组 | `EditorActions sticky` 位于内容末尾，取消恢复已保存值 |
| 局部设置 | 放在所属对象或面板内 | 独立提交时在分区末尾保存，即时开关省去操作栏 |

- **字段与分组**。短表单用 `Stack gap="md"`。多组配置需要视觉分隔时用 `Card variant="subtle"`。表单、列表和折叠区混排的设置页可统一使用同级 `ScreenSection`，用 `count` 显示数量，`actions` 放右侧操作，避免卡片套卡片。标签在控件上方，复用 `Field` 的 `hint`、`error` 和 `HelperText`。列表或按需展开的内容用 `ScreenSection`，收起保留草稿并提示未保存状态。窄屏优先单列，控件组允许换行。
- **操作**。列表顶栏用 `plus` 新建，分区标题右侧用 `plus` 添加。条目右侧编辑用 `pencil`。设置、更多、关闭分别用 `settings`、`more-horizontal`、`x`。操作栏左侧放 `trash-2` 删除，右侧依次为取消和 `check` 保存。中英文按钮和菜单在当前对象明确时只写动词，如「删除」「归档」「恢复」「保存」。多个操作对象或独立保存范围容易混淆时才补充对象名。确认框标题或正文写清对象和影响，图标按钮保留可区分的无障碍名称。省略无用操作。归档、删除放到底部，不可逆操作用 `ConfirmDialog danger` 确认。
- **状态**。未修改时禁用保存，快捷键与点击共用校验。提交中阻止重复提交和冲突操作。成功后只清除已提交的修改并简短反馈，失败时保留输入并就近显示错误。刷新不能覆盖草稿。关闭前确认放弃或保留草稿。运行、安装、阅读和自动保存延续各自的任务语义。

- **唯一主工具栏与紧凑二级工具条分工**：宿主功能页面通过 `<ScreenFrame>` 与 `<Screen>` 承载，插件独立 `screen` 复用 `@helmx/ui` 的 `<Screen>` 与 `<ScreenToolbar>`；每个功能页面只保留一个主工具栏（`<ScreenToolbar>` 仅用于全屏 `<Screen toolbar>` 的左筛右搜条），禁止在内容区再次叠放冗余页面级标题条。所有二级区域、阅读器、预览面、弹窗工具条（`<ModalDialog toolbar>`）与工作台面板统一使用 `@helmx/ui` 的 **`<PaneToolbar start meta actions surface? border? density? label? />`**，禁止各页面手写平行工具条样式或 JS `ResizeObserver`。
- **文本选区浮动操作栏标准（`<SelectionAskBar>` + `useSelectionAsk`）**：所有只读正文、Markdown / 文件 / 产物预览面及 Git 变更 Diff 视图的划词问 AI 交互统一使用 `@helmx/ui` 的 **`<SelectionAskBar>` + `useSelectionAsk`**（**严禁在正文顶部插入会顶动排版的文档流选区通栏条**）。浮层按钮统一使用 `sm`（28px）`ghost`，间距 2px。会话操作与「问 AI」保留图标和文字，编辑器格式工具仅显示图标并标示激活状态。桌面端以 Quiet Surface 浮层锚定在首个可见选区行片段上方（贴顶自动下翻、按实测尺寸防视口溢出、鼠标拖拽期抑制闪现、祖先滚动自动收起、按下保选区不丢、栈感知 `Esc` 在不误关外层 `<ModalDialog>` 且不抢上层 Popover/Menu/分屏的前提下收起并清选区）；触屏或 `<= 680px` 视口优先在选区下方浮动，空间不足或软键盘打开时停靠底部，提供关闭按钮。
- **工作台与自适应容器（`RightStageShell`）**。插件面板、子代理会话和对照页面共用一个工作台。宽屏在主内容右侧的 `.helmx-right-pane` 内并排显示（内联门槛 **`>= 1024px`**，`RIGHT_STAGE_INLINE_MIN_WIDTH = 1024`），并由 `.helmx-pane-toolbar`、`.helmx-pane`、`.helmx-right-pane`、`.helmx-workbench-view`、`.helmx-modal` 共同建立 **`container-type: inline-size`** 容器查询上下文；插件 `workbenchPanel` 可声明 `layout?: 'padded' | 'full-bleed'` 与 `preferredWidth?: 'compact' | 'wide'`，宿主在未落库自定义分割比例时为紧凑工作台启用 `0.58`（42% 右侧），为宽工作台（如 `builtin:changes`）、右侧会话与独立页面启用 `0.5`（50% 对半并可按需自动扩宽），并禁止在右侧舞台内再叠加第二套并排分屏按键。
- **临时详情、单项编辑表单与独立选择器**统一使用 `<ModalDialog>`。短表单和简单详情用默认的 `md`（600px），复杂表单和阅读面用 `lg`（960px）。桌面默认居中。视口宽度不超过 680px 时自动采用 `MobileSheet` 的底部布局。短内容按需收高，长内容最多占 `88dvh`，跨断点保留表单与阅读状态。标题区可用 `titleExtra`、`meta` 和 `headerDetails`，正文独立滚动，`footer` 固定在正文下方。表单字段使用 32px 控件，页脚使用 28px 按钮。管理目录留在 `<Screen>` 或 `<MasterDetail>`。
- **动态标签栏**。`TabStrip` 统一渲染一个「更多」。`renderMenuItems` 提供目标标签操作，`containerMenuItems` 提供容器操作，批量关闭由组件排在最后。右键和 `Shift+F10` 仅作用于目标标签及其相对位置。布局切换等直接操作放 `beforeMenu`，窗口控制放 `trailing`。
- **桌面 PWA 沉浸式标题栏（Window Controls Overlay）**。工作区标签栏与系统窗口按钮共享同一行。宿主读取 `titlebar-area-*`，`useWindowHeader` 按每条顶栏的实际位置计算左右避让。`ScreenFrame`、`TabStrip`、`PaneToolbar`、`ModalDialog` 内置该行为。自定义的贴顶顶栏可复用同一 Hook。顶栏空白处可拖动窗口，交互元素保留点击和输入。菜单和浮动工具条继续使用共享碰撞边界。运行 `node packages/web/test/browser/window-viewport.mjs` 可用 `agent-browser` 验证左右系统按钮布局、单行标题栏及浮层操作。
- **全局通知区**。窗口顶部由 `WorkspaceHeader` 统一排布，工作区标签栏与系统按钮共享首行。连接状态、前端刷新、Hub 升级和升级结果统一进入标签栏下方的 `GlobalNotices`。没有标签栏时，通知区从窗口控件底边以下开始。通知区同时显示一条，优先级依次为连接状态、切换中或异常、前端刷新、升级结果、待升级。低优先级通知继续跟踪状态。通知条使用浅色背景和底部分隔线，可关闭的通知提供带可访问名称的 `×`，窄屏可换行。局部业务反馈由所属页面承载。

- **浮动提示**。与回答后的讨论建议共用 `<ActionCard>`，由宿主管理弹出位置、队列和关闭行为。桌面在可见顶部工具栏下方靠右，手机在工具栏下方居中。同一动作从不同入口执行时使用相同的结果反馈。普通成功用一句话显示对象或数量。提交、排队与处理中用信息级别。警告写明部分失败或跳过的原因，错误保留可用的诊断。弹窗保持打开时，在弹窗内显示操作结果，表单校验错误优先就地显示。操作完成后关闭弹窗时，可以用全局提示展示结果。简短反馈用随内容收宽的单行胶囊，正文、多个动作和警错用紧凑卡片。桌面默认显示两条，手机显示一条。「还有 N 条」依次查看其余提示。全局提示在普通模态打开期间保留在原队列中，暂停显示、操作、读屏播报和计时。移动导航抽屉、窄屏右侧舞台可在自身位于模态栈顶时承载提示。模态退出后，提示恢复显示并继续累计剩余时间。提示排队、裁出滚动区、悬停、聚焦或执行动作时也暂停计时。限时撤销和需要处理的警错先于普通反馈。

### 3.2 响应式弹窗（`ModalDialog`）与路由归属

`<ModalDialog>` 提供四档尺寸：**`sm`（`440px`）、`md`（`600px`，默认）、`lg`（`960px`）、`fullscreen`（铺满应用可用区域）**；需要工具条的预览/检视弹窗通过 `<ModalDialog toolbar={<PaneToolbar surface="transparent" border="none" ... />} />` 零双重边框集成（`.helmx-modal-toolbar > .helmx-pane-toolbar` 自动剥离外层底色、边框与多余留白）。文件 / 产物预览工具条按 `PaneToolbar` P0–P3 收纳：模式切换与大纲为 `start`，复制 / 引用 / 下载 / 插件槽 / 返回 / `[N]` 内联，次级动作（刷新文件）进「更多」菜单，文件体积不再常驻为徽标（折进标题与下载按钮 `title`），状态徽标（工作区外 / 节点 / 行范围 / 同步失败）留在 `meta` 按需退行；无工具条的弹窗（图片等）头部同样只留状态徽标；产物拖拽手柄为「引用」按钮 `draggable`。

阅读预览通过 `allowFullscreen` 原位全屏和还原，保持同一实例的阅读位置、缩放和平移状态。`mobilePreview` 允许在宽度不超过 860px 时挂起预览，之后可在任意宽度恢复。路由管理的预览使用 `suspended` 与 `onSuspendedChange` 同步状态。HTML 预览一旦离屏就撤销脚本运行授权，恢复时先显示静态内容。

文件、产物和支持对照的引用可在预览内容里提供「在工作台打开」。通用弹窗不默认添加这个按钮。工具详情使用 `TimelineDetail`。工具与变更详情在窄栏传 `sheet`，即使桌面视口较宽也从底部打开。

手机端点击遮罩、右上角关闭按钮或从标题栏非交互区域下滑可关闭弹层。路由和本地弹窗分别沿用原有的返回处理。图片灯箱、放大的表格和沉浸式画布可直接用 `size="fullscreen"`。`ConfirmDialog` 保持居中。标签切换等依赖自定义头部、搜索区或触发器的导航弹层继续使用 `MobileSheet`，沿用 860px 导航断点。

弹窗按导航归属分为四类。

| 类别 | 组件名与用途 | 触发与路由归属 |
| :--- | :--- | :--- |
| **URL 持久化深链弹窗** | `PreviewShell`（产物预览与下载、工作区文件浏览与行范围定位）、`SkillPreviewModal`（Hub 或会话节点上的技能定义与参考文件） | 前台预览写入 Hash 参数 `modal=artifact`、`modal=file` 或 `modal=skill`。关闭与历史回退见 [Web 导航规范](./web-navigation.md)。 |
| **页面详情弹窗** | 设置中心的对象详情与创建表单，插件 Screen 的工作流、终端等详情与表单 | 使用设置子路径或 Screen 的 `sp.*` / `ssp.*` 参数。 |
| **宿主瞬态 `ActiveModal`** | `OmniboxModal`（命令面板与联合搜索）、`ShortcutsModal`（快捷键总览）、`HubChangelogModal`（版本更新日志） | 由顶层 `ActiveModal` 驱动，不写入 URL。桌面全局活动直接使用 Omnibox 的「活动」范围，窄屏使用底部标签切换器。 |
| **局部 `<ModalDialog>` 浮层** | **`DirectoryPickerModal`**：跨节点工作目录选择器（`max-width: 560px`，对接 `/api/nodes/:id/dirs`）<br>**`ImageLightboxModal`**：图片灯箱（封装 `@helmx/ui` **`<ZoomPanStage>`** 缩放平移舞台） | 由所属触发组件局部管理开关状态，独立于全局路由树。 |

---

## 4. 阅读档排版标尺与模型选择器术语

### 4.1 内容宽度与排版层级

- **主时间线读取宽度**：`--conversation-max-width: 960px`，两侧基准留白 `--conversation-gutter: 24px`。笔记阅读 / 编辑纸面与笔记流复用同一组宽度与留白令牌，不另设正文宽度。
- **阅读与输入字号对齐**：
  - AI 回复正文与产物 Markdown 预览（`:is(.msg-ai-block, .artifact-markdown-preview) .msg-ai-body`）：**`15px / 1.7`**，标题阶梯 `1.48em / 1.26em / 1.12em / 1.02em / 0.94em / 0.88em`，行内代码 `0.88em`；
  - 人类消息气泡（`.msg-human-pill`）与待命/会话共用输入框（`.composer-textarea`）：**`15px / 1.55`**（外部接入渠道的消息附注正文为 `13.5px`），发送前后字号零跳变；
  - 折叠思考正文（`.thinking-expanded-body .msg-ai-body`）与上下文分隔展开体（`.context-divider-expanded .msg-ai-body`）：**`13.5px / 1.6`**；表格正文 `13.5px` 配 `font-variant-numeric: tabular-nums`。

### 4.2 模型选择器覆盖作用域术语

[ModelPicker.tsx](../../packages/web/src/conversation/ModelPicker.tsx) 中的模型切换覆盖维度统一使用标准术语 **"会话 / 临时"**（英文 **`"Session / Temp"`**）：

- **会话（Conversation）**：将所选模型与思考等级持久化更新到当前会话配置，跨回合与跨终端持续生效。
- **临时（Temporary）**：用于下一条发送的消息。运行中可以预选，空闲且队列为空时可以发送。

---

## 5. 响应式断点、触控规范与 `:hover` 门禁

1. **核心布局断点与容器查询优先原则**：
   - **`<= 680px`（`COMPACT_MOBILE_MAX_WIDTH`）**：紧凑移动端与窄容器统一阈值（`@container (max-width: 680px)` 优先、`@media (max-width: 680px)` 兜底），普通弹窗从底部全宽打开，`Kbd` 按键提示自动隐藏。
   - **`<= 860px`**：主导航侧栏收起为 off-canvas 抽屉遮罩层。
   - **`>= 1024px`（`RIGHT_STAGE_INLINE_MIN_WIDTH`）**：右侧统一舞台切换为非模态内联分栏（`.helmx-right-pane`），工作台与会话视图均按容器查询 `@container` 随实际分配宽度自适应排版；`< 1024px` 时统一降级为单层叠加对话框（`.right-stage-overlay-dialog`）。
2. **统一紧凑工具条与响应式控件标准（`<PaneToolbar>`、P0–P3 收缩优先级）**：
   - **纯 CSS `@container (max-width: 680px)` 驱动，零 JS `ResizeObserver`**：宽容器（`> 680px`）单行 `[start]` `[meta]` --- `[actions]`；窄容器（`<= 680px`）严格遵循四档收缩优先级：
     - **P0（`start`）**：模式切换（`<SegmentedControl>` / `Tabs(variant="segmented")` 默认锁定 `flex-shrink: 0; max-width: 100%` 防压扁）、大纲开关与文件选择器，始终稳居首行左侧；
     - **P1（`actions`）**：操作按钮与 `PluginSlot` 固定首行右侧（`margin-left: auto; flex-shrink: 0`，极窄屏整组折行而不裁切 `start`）；`sm (28px)` 按钮将文字包入 `<span className="pane-action-label">`（保留按钮 `aria-label` / `title`），`<CopyButton label="..." responsiveLabel />` 同源接入（单复制与多选项菜单均支持），在 `<= 680px` 下由 `@helmx/ui` `Button.css` 自动隐藏标签并收敛单图标按钮为 `28×28` 正方图标钮（带兄弟 `<Badge>`、双图标下拉箭头或 `.helmx-copy-menu-trigger` 的按钮自动豁免挤压，保持可读宽度）；
     - **P2（`.helmx-pane-toolbar-title`）**：位于 `meta` 内的路径或标题单行截断（`text-overflow: ellipsis; min-width: 0`）；
     - **P3（`meta` 只读徽标与统计）**：尺寸/状态 `<Badge>` 等只读上下文在 `<= 680px` 且存在非空 `start` 时自动退让至第二行全宽展示；无 `start` 时保留在首行左侧与 `actions` 同行；省略 `meta` 时绝不生成第二行 DOM。
3. **触控设备可达性**：在 `(max-width: 680px), (pointer: coarse)` 下增大高频按钮点击热区（如抽屉关闭按钮保障 `44px x 44px`），不把关键操作按钮藏在仅桌面端鼠标悬停才触发的隐式面板中。
4. **`:hover` 媒介门禁（CI 强制检查）**：全部 CSS 中的 `:hover` 规则**必须置于 `@media (hover: hover) { ... }` 内**（或配套 `@media (hover: none)` 显式覆盖），杜绝移动端点击后持续粘滞悬停底色。
5. **全键盘与焦点静态卫生门禁（`pnpm check:hygiene` 与 `helmx plugins doctor` 1:1 强制拦截）**：
   - **`focus-ring-erasure`**（CSS）：禁止 `:focus-visible` 规则同时擦除 `outline`（`none`/`0`）与 `box-shadow: none` 且既无显式焦点边框/令牌（`border-color`、`border`、`--border-focus`、`--accent`、`--focus-ring-soft`），又无同样式表内的 `:has(<selector>)` 委托焦点环（`<selector>` 须与内层擦除规则选择器归一化精确匹配）或 `<selector>::after`/`::before` 焦点指示条（`:focus:not(:focus-visible)` 不受限）；
   - **`no-positive-tabindex`**（TSX）：禁止任何大于 `0` 的静态正整数 `tabIndex`（仅允许 `0` 或 `-1` 维持自然 DOM Tab 序）；
   - **`no-nested-interactive`**（TSX）：禁止在 JSX 子树中静态嵌套交互元素（`button`、`a`、`Button`、`IconButton`），行内次级动作必须采用兄弟槽位；
   - **`no-unconditional-keydown-stop`**（TSX）：禁止 `onKeyDown` 箭头/函数表达式无条件调用 `*.stopPropagation()` / `*.stopImmediatePropagation()`（必须按具体按键或条件门控，以免阻断全局快捷键与 `<List>`/`<CardGrid>` 方向键漫游）；
   - **`no-raw-global-keydown-in-plugin`**（TSX，插件客户端专用）：禁止插件客户端代码直挂裸 `window`/`document`/`globalThis.addEventListener('keydown'|'keyup', ...)`，应改用 `ctx.ui.command` + `usePluginCommand` 或容器级 `onKeyDown`；仅当捕获期按键录制或非聚焦浮层确无法在容器层完成时，允许在同行或上一行附带带非空原因的窄豁免注释 `// helmx-hygiene-allow(no-raw-global-keydown-in-plugin): <原因>`（且处理器内必须门控 `screenActive`、DOM 可见性与 IME）。

---

## 6. 工程纪律：Fast Refresh、API 动词与 Trace 渲染

- **Fast Refresh 单一导出约束**：凡 `.tsx` 组件文件**只允许导出 React 组件与 TypeScript 类型**；任何纯工具函数、数据转换器或常量定义必须独立拆入 `.ts`（如 `*-model.ts`）模块。
- **客户端视图态统一持久化**：宿主视图与插件统一经 `@helmx/ui` 的 `usePersistedState` 或可折叠 `<ScreenSection collapsible persistKey>` 持久化前端视图态（持久筛选、折叠态与展示模式用 `'local'`，每标签页瞬态检索词、树展开与工作台选中态用 `'session'`；`'hybrid'` 专用于宿主 `WorkspaceScene` 工作区场景；按会话隔离传 `scopeKey: 'conv:<id>'` 自动随会话删除 GC，登出统一清理），**严禁直接读写裸 `window.localStorage` / `window.sessionStorage`**。
- **REST 动词约定**：整份配置替换（如 `PUT /api/profiles/:id`、`PUT /api/providers`、`PUT /api/credentials/:id`、`PUT /api/models/default`、`PUT /api/models/filter`、`PUT /api/plugins/:id/config`）统一采用 **`PUT`**；增量补丁更新（如 `PATCH /api/conversations/:id`）采用 **`PATCH`**。
- **时间线单行统一组件与工作台执行卡片**：时间线内的小型单行状态/折叠卡统一使用 `@helmx/ui` 的 `<TimelineRow>`，宿主与插件共用同一套布局语言 **Leading / Content / Result / Actions / Rightmost StatusLight**（DOM 顺序固定：折叠 chevron + 业务图标 → 标题 / 徽标 / 次要元信息 / 摘要 → 耗时 / 结果徽标（`trailing` / `status`）→ 跳转 `↗` → 动作 → 最右 `statusLight` 状态灯）。插槽只提供语义内容，不得自行决定外层几何、不得重画行头或依赖宿主 `.trace-row*` 类。组件支持纯展示、仅折叠、仅导航和折叠 + 独立导航；跳转目标一律经 `navigation` 表达（禁止把裸 `external-link` 按钮塞进 `actions`），复制与 `PluginSlot` 注入动作各自包在 `<TimelineRowAction>` 内以共享统一尺寸、热区与焦点环；不得嵌套按钮或把折叠和跳转合并成同一点击动作。工作台中的子代理、Swarm 成员、工作流容器与子节点统一使用 `@helmx/ui` 的 `<ExecutionCard>` 与 `<ModelBadge>`（同时展示短模型名与有效 `thinkingLevel`、`off`/空省略），共享四层骨架（Header / Meta / Live / Body）、单左沿 `disclosure` 折叠开关、`@container (max-width: 420px)` 窄栏折行与 `@media (pointer: coarse)` 32px 实体触控热区，头部右侧「耗时 → 打开 `↗` → 动作 → 最右状态灯」按图标边缘等距（桌面 8px、触屏 10px），状态灯统一贴最右确保纵向垂直对齐，打开图标与动作图标同色；卡片头部与输入框 `DockTrayRow` 严禁挂中止按钮防移动端误触（原生子代理/成员在详情会话抽屉内停止，多步工作流与无活跃子回合的兜底在展开详情底部或运行抽屉底部提供 `<ConfirmDialog danger>` 二次确认）。插件不得重画行头、卡片壳或依赖宿主 `.trace-row*` 类。
- **状态灯全局对齐不变量（双轨规则）**：同一纵向列表或卡片组内，所有 `<StatusLight>` 中心距容器右边界的距离必须跨行恒定，严禁在状态灯右侧放置数量随行变化的动态按钮：① **动态执行流（`ExecutionCard`、`TimelineRow`）**：状态灯固定在整行/卡片头最右（`actions` 之后），点击灯槽委托给主按钮且无 hover 截断；② **管理目录、侧栏与选择器（`ListRow`、`SelectCard`、侧栏、`TabSwitcherDialog`、`OmniboxRow`）**：保留行尾终结动作（`...` / `×` / 删除 / 主操作）贴右并锁定灯右侧宽度恒定（`<List>` 内 `actions` 跨行等宽、常驻 `<Switch>` 放 `trailing`；`SelectCard` 头部至多 1 个固定 `...` 菜单；主侧栏与终端侧栏行尾统一为单个 `...` 菜单；`TabSwitcherDialog` 将 `[Pin]` 置于灯左侧并保留固定单关闭槽；`OmniboxRow` 行尾预留固定 `14px` 灯槽）。
- **会话顶栏**。主栏和工作台的顶层会话在 `ConversationPaneActions` 中依次显示「关联」和「大纲」。两个按钮独立操作，均用 `sm` 和 `.pane-action-label`。有时间线内容或可分页历史时显示「大纲」，空会话保留「关联」。窄栏同排显示图标，数量用角标。宽度不超过 450px 时省略环境副标题，保留可点击的会话标题和插件的「带回」入口。视口不超过 360px 且标签数占用顶栏时，将「恢复工作台」放入「更多」，保留工作台按钮。讨论插件通过 `header` 注册消息和工具调用锚点，通过 `inline` 在时间线展示关联讨论。
- **会话总览**。进行中的卡片显示插件贡献的步骤进度和一行当前执行动态，优先显示正在运行的调用。动态沿用时间线的工具标题规则，显示紧凑的目标和可用的操作耗时。卡片底部显示执行环境和本轮耗时。主会话结束后，活跃子会话继续提供后台运行状态。子会话的审批和失败进入「需处理」，执行树详情可在会话预览中查看。未读卡片按需从结果尾部读取一行摘要。
- **会话时间线**。执行过程使用 `TimelineRow.disclosure`，标题行显示状态、耗时与调用数。当前步骤由输入框上方的清单展示。标题和每一条记录都是独立操作。每次调用独立成行。默认显示最近四条记录，优先保留运行中的命令。收起时命令输出不占行。展开后共用同一套动态行，按执行顺序逐条展示，命令下方显示实时输出，只有标题一层开关。点击记录直接打开详情。翻阅时暂停跟随，回到底部恢复。主会话和后台任务各自选择数据源，后台活动只在底部任务横幅展示。完成时保留手动展开状态。收起时预览按实际行数占高，过程只剩摘要时仅显示标题。重新进入历史默认只显示标题。异步派工随执行记录折叠，点击详情进入子会话或工作台。模型回复按完成状态和工具调用语义归属。思考只进入执行过程。正文、复制和大纲共享同一份回答。回答图文按生成顺序常显，后续操作留在本段回答末尾。可见的智能体消息和触发器输入各占一条一级记录。图标、标题与执行过程标题对齐。连续记录间距为 2px。排队时在同行显示状态和操作。命令、派工与思考在执行过程内缩进。插件按[内容用途](../plugins/plugin-development.md)声明位置和分组，宿主处理折叠、键盘操作和阅读定位。
- **工具追踪渲染边界**：`replaceRow: true` 的单行视图把 `props.detail` 传给 `<TimelineRow>`。`placement: 'after-answer'` 的讨论建议用 `<ActionCard>`，单条建议由文字区打开 `props.detail`，多条建议由组标题统一打开。短标题和单个操作同排。带说明或原会话信息时，宽栏操作区与整块文字垂直居中，窄栏操作区另起一行靠右。宿主维护同一个 `TimelineDetail` 容器，统一管理移动端面板、连续浏览、焦点、错误、原始数据、产物及截断结果的取回。`toolView.detailClient` 可提供业务正文，使用 `ToolDetailProps` 中的 `input` 和 `presentationMeta`，跳转时先调用 `onClose()`。标准工具和未声明 `detailClient` 的工具使用宿主详情，通用文本自然换行，完整且在格式化限额内的 JSON 缩进展示，输出复制使用原文。插件时间线行加载失败时，宿主行仍可打开详情。业务正文采用 `ToolDetailSection`、`ToolDetailText`、`KvGrid` 和 `MarkdownView` 等共享组件。独立汇报与已结算的用户决定共用 `TimelineDetailRow`。默认只显示短标题、任务名和已知的模型、强度及耗时。复制、原文、来源跳转和工作台入口放入详情。按时间线顺序翻阅时保留插件作用域，关闭后回到原触发位置。组内展开使用 `TimelineRow.disclosure`，行内跳转使用 `TimelineRow.navigation`。
- **TimelineRow 响应式规则（单行静音轨迹，按容器宽度自适应）**：桌面与窄栏统一保持单行布局（桌面 `26px`，触屏 `32px` 行高及 `32px` 真实实体按钮热区，不靠伪元素）；公共 wrapper `.helmx-timeline-row-container` 是容器查询边界（行不能作为自己的容器），按行自身可用宽度触发。行内 Leading（chevron 与柔和淡色 `--fg-muted` 图标，错误态恢复 `--err`）、Content、Result 之间统一保留 `--timeline-row-gap` 间隙；**标题 / 工具名、状态徽标与耗时**保持单行不收缩、不隐藏；**只有摘要可以省略**，且行内唯一 `text-overflow: ellipsis` 归 summary。容器 `<= 450px` 时收紧边距并隐藏次要元信息（`secondary`），保持单行不折成两行。信息密集型卡片（汇报 / 纠偏 / 切换模型）通过 `stacked` 选择堆叠：容器 `<= 450px` 时首行保留标题 + 徽标 + 状态 / 耗时，次要元信息与摘要各占一整行（标题可换行、仅摘要省略）；标题、元信息与摘要共用一条左边，状态灯与打开图标固定在首行；汇报 / 纠偏卡的会话号在窄屏不单独占行，桌面仍为单行；普通工具行不传 `stacked`，窄栏保持单行。带双动作的行让 disclosure 按钮容纳 chevron 与业务图标，导航按钮拥有标题起的区域，二者为兄弟按钮。右侧「结果 → 打开 `↗` → 动作 → 最右状态灯」按图标边缘等距（桌面 8px、触屏 10px），打开图标与动作图标同色，折叠箭头展开后保持灰色。
- **工具失败只保留左侧红叉、不向上传播、不自动展开**：单笔工具调用失败时 `<TimelineRow icon="x" error errorLabel="…">`——只有 Leading 图标着 `--err`，`errorLabel` 以 `title` Tooltip 与 `.helmx-sr-only` 文案经 `aria-labelledby` 并入可访问名称（图标本身 `aria-hidden` 防重复朗读）；摘要（可保留错误首行）与耗时保持中性色，不再渲染「失败」徽标与失败状态灯（失败时省略 `statusLight`），展开体的原始输入 / 输出 / 诊断不变。宿主 `TraceRow`、`ask_user` 和插件自定义行共用同一契约。异步派工按工具回执结算，后台执行结果只更新任务详情和独立汇报。执行过程标题保持中性，失败不触发自动展开。大纲也只在左侧标出单次工具失败，读屏播报「失败」。回合失败由助手行的状态徽标表示。
- **从插件控制工作台**使用 `useWorkbenchNavigation(panelId)` 读取 `active` 和 `canCompare`。首次引导用 `openIfEmpty()`，用户主动切换用 `toggle()`。由宿主检查当前会话、布局与右侧占用。插件通过 `useConversationLink()` 跳转到会话或原文。需要根据布局调整按钮时用 `useConversationComparison()`。两者均无需注册工作台面板。跨会话查阅成果时用 `ctx.openArtifact(id, { conversationId, mode })` 指明来源。
- **工作台面板头不重复面板名**：右侧舞台标签已承载 `workbenchPanel` 名称，面板头部统一用 `<PaneToolbar label>`（`label` 仅供读屏）只留真实数字徽章与面板动作，不再渲染面板标题（工作流 / 执行计划已收敛，终端 / 交互卡片 / 改动检视本就不重复）；默认折叠的运行卡在卡头直接露出失败 / 中止原因，展开后由详情错误提示承接，详情只在运行自身状态与子树有效状态不同时保留「状态」行；已批准计划历史默认收起为一行摘要并按会话记忆展开态；成员卡只为非缺省权限（只读审阅）出徽章，可由卡片直接读出的「执行中 / 待命 / 空闲」名单不再单独渲染态势摘要。
- **时间线消息页脚**。已发送的输入与已完成的回复共用 `TimelineMessageActions`，依次显示复制、分叉。没有文本时隐藏复制。可编辑的用户消息末尾追加编辑并重发，可重新生成的最新回复末尾追加重新生成。桌面端悬停或聚焦时显示，触屏常驻。右键和长按菜单与按钮顺序一致。直接发送的用户消息可撤回、编辑、丢弃或转为插话。其他来源的排队消息展示投递状态，可以查看和复制原文。自动编辑和重新生成按当前回合选取输入，分叉会话只编辑新分支上的消息。AI 回合常驻行为「耗时 Xs · 重试 N 次」，时钟时间只在 `title` 与元信息浮层，模型标签只在「首个已知模型回合」常驻（分隔线后重新计数，切换仍由 `AssistantModelBoundary` 标出，完整模型在元信息浮层）；长按 / 右键菜单只在 `data-msg-menu-surface`（页脚、来源标签、等待 / 生成指示）上认领，指针事件不 `preventDefault`，正文长按交给原生选字，已有选区时让位划词问 AI，`Shift+`右键放行原生，同一触摸手势的平台重复 `contextmenu` 按认领触摸点（≤12px / 350ms）消费并阻止原生菜单。
- **审批卡单卡可切与短屏收窄**：`AskDock` 多请求一次只显示一张卡（其余卡片保持挂载仅切 `hidden`），上方 `Tabs(variant="pills", size="sm", scrollable)` 页签（`aria-label`「请求 i/n：标题（来自会话 #id）」），答案 / 步进位置 / `409` 冲突锁跨切换不丢；用户停留的请求被结算后交接给下一张，手动切页签不抢焦点，页签条因远端结算卸载时回焦请求绑定到当时唯一保留的 `askId`（粗指针落到收起 / 展开按钮）。每张卡可「收起」看上文（纯 UI，`data-collapsed`，收起后 `form` 与 `window` 两条键盘路径及提交全部短路，`Enter` / `Space` 原生展开，焦点在表单内时移到收起按钮，请求集合变化自动重新展开）；「取消」/「跳过」的 `title` 说明只作用于该请求、不停止执行。短屏 `(max-height: 500px)` 且本会话子树有待决卡、草稿与附件皆空、输入框未聚焦时，`.composer-collapse[data-collapsed]` 把 `.composer-box` 收成单行（隐藏模型选择器、插件工具栏槽、固定模板条与状态行；`+` 与停止 / 插话控件留在行内，`+` 供 `Ctrl+;` 认领）；`pointerdown` 只在命中 `.composer-box` 内且不在 `.composer-toolbar` 的 textarea 行才 `preventDefault` 并聚焦展开，审批输入 / 页签 / 环境条 / 插件托盘保留原生指针。Composer 状态行不再重复等待计时（`AssistantTurn` 按会话保留秒表），也去掉与占位提示 / `SplitButton` 重复的「运行中」徽标；首发后的环境行显示非默认节点、离线状态和非默认目录。插件可通过 `COMPOSER_ENV_SLOT` 贡献只读徽标，宿主同时显示目录。
- **输入区状态行与插件设置入口**。`COMPOSER_STATUS_SLOT` 直接显示输出速率、上下文占用、Magpie 配额和 ACP 占用。速率用纯文本，回合成功结算后显示该回合的速率。可点击指标用 `22px` `.helmx-toolbar-pill` 显示读数，点击查看详情。接近上限、耗尽或异常时使用对应的状态色或状态点。短屏收窄时整行隐藏，`+` 与停止控件保留。插件 `settingsPanel` 只放真正的设置，不重复「打开视图」导航；供应商插件详情卡的「模型中心」链接按激活态门控，激活态翻转 / 重载 / 快测共用同一清单代次重读；插件中心「内核能力」为次级子页（`shield` 按钮 + 返回），`#/settings/plugins/core` 深链与 Omnibox 直达不变。
- **Omnibox 领域自治与交互不变量**：[OmniboxModal.tsx](../../packages/web/src/omnibox/OmniboxModal.tsx) 采用纯函数领域模块装配（[domain-registry.ts](../../packages/web/src/omnibox/domain-registry.ts) 汇总 `conversation` / `overview` / `profiles` / `models` / `skills` / `nodes` / `plugins` / `shell` 各自的 `omnibox-contributor.ts`，零插件 ID 硬编码与零全局可变注册表）；顶部的「全部」「活动」「标签页」「会话」「页面与设置」「命令」六个范围搭配可移除的当前界面 **Context Pill**（`contextOnly`，支持 `Backspace` / `Esc` 分层清除，且被 `>` / `#` 前缀挂起）；输入检索期间由 [use-omnibox-selection.ts](../../packages/web/src/omnibox/use-omnibox-selection.ts) 启用**首帧锚点（First-Paint Anchor）**锁定首个同步命中行，确保迟到的异步上下文结果插入上方时绝不劫持盲按 `Enter`。
