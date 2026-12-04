# Web 导航与状态路由规范

> **读者、解决的问题与核心速览**
> - **适用读者**：Web 前端开发者、状态管理维护者与开发独立 Screen 或右侧工作台的插件作者。
> - **解决的问题**：保证地址栏 Hash、浏览历史栈、统一右侧舞台（会话 / 工作台 / 分屏页面）与深链弹窗之间始终单源同步，防止新建草稿产生脏会话、前后退错乱或面板嵌套串台。
> - **核心速览**：
>   - **唯一 Hash 真相源**：所有导航态收口于 [url-hash-model.ts](../../packages/web/src/lib/url-hash-model.ts) 与 Store；禁止平行路由或直调 `window.history.*`。
>   - **待命首发落库 + `sp.*` / `ssp.*` 参数隔离**：新建会话先进入 `#/a/<profileId>` 待命页，发出首条消息才原子落库切换为 `#/c/<id>`；主舞台与右侧舞台参数分别隔离在 `sp.*` 与 `ssp.*` 命名空间。
>   - **统一右侧舞台（`?right=` / `rightStage`）**：所有分屏视图、子代理会话、扁平化工作台面板及文件/产物预览标签页统一收敛为平级标签页组 `rightStage`（VS Code 风格斜体预览复用 + 有界 MRU 保活）；`>= 1024px` 在 `.helmx-right-pane` 内联分栏展示，`< 1024px` 降级为单层全/窄屏叠加对话框（`.right-stage-overlay-dialog`），禁止抽屉套抽屉。

---

## 1. 唯一 Hash 路由真源

Web 前端采用基于 `location.hash` 的单轨导航架构，全部解析、归一化、序列化与历史操作集中在 [url-hash-model.ts](../../packages/web/src/lib/url-hash-model.ts)、[HelmxStoreProvider.tsx](../../packages/web/src/lib/HelmxStoreProvider.tsx) 与 `nav-actions.ts`：

- 任意页面跳转、分屏切换、抽屉推入或关闭弹窗均必须通过 Store 导航动作完成，**严禁在组件内直接调用 `window.history.pushState` / `replaceState` 或维护第二套本地路由状态**；
- 缺省根入口或不可识别的非法 Hash 统一回落到 **`#/settings/profiles`**，保证冷启动与刷新还原具备完全确定性。

---

## 2. 分层 URL Hash 模型与查询参数隔离

### 2.1 主视图路由树（`primaryTarget`）

| Hash 路径形态 | 目标视图说明 | 支持的专用路径段 / 查询参数 |
| :--- | :--- | :--- |
| `#/c/<id>` | 已落库会话时间线 | 数字会话 ID |
| `#/a/<profileId>` | Agent 新建待命页 | `?node=<nodeId>&cwd=<dir>`（草稿执行环境绑定） |
| `#/overview` | 多智能体任务总览 | `sp.*` 筛选条件参数 |
| `#/settings/profiles[/<profileId>]` | Profile 管理中心（默认根路由） | 可选当前选中 Profile |
| `#/settings/models[/<providerId>\|/defaults\|/<providerId>/defaults]` | 模型管理中心 | **`defaults`** 为保留路径段，表示全局默认配置页签 |
| `#/settings/skills[/<skillId>]` | 技能中心 | **`?node=<nodeId>`**（仅节点作用域；缺省表示未指定特定远端节点） |
| `#/settings/nodes[/<nodeId>]` | 节点管理中心 | 可选当前选中节点 |
| `#/settings/plugins[/<pluginId>\|/core[/<coreOwner>[/<coreAction>]]]` | 插件与核心能力中心 | **`core`** 为保留路径段，指向微内核核心能力视图 |
| `#/views/<pluginId>/<screenId>` | 插件全屏页面 | `sp.*` 页面自有查询参数 |

### 2.2 统一右侧舞台参数（`right=`）与 `sp.*` / `ssp.*` 命名空间隔离

1. **统一右侧舞台激活帧（`?right=`）**：主视图右侧的所有内容统一建模为平级标签页组 `rightStage: RightStageState`（`tabs` 上限 `MAX_RIGHT_STAGE_TABS = 12`，支持斜体 `previewKey` 单槽预览复用、`mru` 保活与关闭标签时优先按 MRU 回退至来源标签）。URL 参数 `?right=` 仅在右侧舞台展开（`rightOpen`）时序列化当前激活的单一右侧标签令牌；收起右侧舞台时保持内部标签组无损并仅从 URL 清除 `?right=`，支持五类帧令牌：
   - **会话帧（`c/<id>`）**：右侧直接展示对应会话正文与时间线（如子代理或对照会话），不再额外挂载二级表面页签条或嵌套抽屉；
   - **工作台面板帧（`wb[@<convId>]/<tab>`）**：扁平化为独立标签页 `wb:<convId|primary>:<tab>` 直接渲染工作台面板正文；非主会话作用域的工作台标签自动前缀 `#<id> ·` 以便区分上下文；
   - **工作区文件预览帧（`file@<convId>?path=<path>[&line=<start>[-<end>]]`）**：桌面端行/附件/工具卡片文件点击以斜体预览标签页进入右侧舞台，支持固定与单预览槽替换（窄屏 `< 1024px` 自动降级为 `?modal=file` 深链弹窗）；
   - **产物预览帧（`artifact/<artifactId>[?conv=<convId>]`）**：桌面端产物点击以斜体预览标签页进入右侧舞台（窄屏 `< 1024px` 降级为 `?modal=artifact` 深链弹窗）；
   - **目标视图帧（`<target>`）**：在右侧打开任意主视图路由目标（如 `overview`、`views/<pluginId>/<screenId>`、`a/<profileId>`、`settings/...`；若携带草稿 env 参数则内嵌编码在 `right=` 令牌内）。
2. **`sp.<k>=<v>` 与 `ssp.<k>=<v>` 严格隔离**：
   - `sp.*` 仅绑定到**主视图（`primaryTarget`）**的 `screen` 或 `overview`；
   - `ssp.*` 仅绑定到**右侧舞台（`rightStage`）**当前激活的 `screen` 或 `overview`；
   - 即使左右两侧同时打开同一个插件页面 `#/views/<pluginId>/<screenId>`，两者查询状态也互不覆盖、各自保真。
3. **参数顺序锁定**：`formatLocationHash` 固定按 `primary env -> sp.* -> right -> ssp.* -> modal` 输出查询键。

### 2.3 三类弹窗在路由中的职责划分

为防止短期浮层污染浏览器历史栈，弹窗按可分享性明确分级（完整视觉规格见 [web-frontend.md](./web-frontend.md)）：

| 分类 | 具体组件 | 是否写入 Hash | 关闭与回退行为 |
| :--- | :--- | :--- | :--- |
| **可分享深链弹窗** | `ArtifactPreviewModal` (`modal=artifact`)、`WorkspaceFilePreviewModal` (`modal=file`)、`SkillPreviewModal` (`modal=skill`) | **写入 Hash**（携带 `id`/`conv`/`path`/`line`；`skill` 仅写 `id` 与可选 `conv`） | 推入历史记录；关闭或浏览器后退时对称关闭弹窗并回到原页面。 |
| **瞬态 `ActiveModal`** | `OmniboxModal` (`command-palette`)、`ShortcutsModal` (`shortcuts`)、`HubChangelogModal` (`hub-changelog`) | 不写入 Hash | 由顶层 `ActiveModal` 管理；刷新不保留，`Esc` 关闭。 |
| **组件局部 `<ModalDialog>`** | `DirectoryPickerModal`、`ImageLightboxModal` | 不写入 Hash | 归属所属业务组件内部开关状态，不进入导航路由树。 |

---

## 3. 新建对话待命态（Agent Standby）与首发落库

```mermaid
flowchart LR
  Start["发起新对话 (Mod+Shift+O / 点击 Profile)"]
  Standby["进入待命视图 (#/a/<profileId>?node=&cwd=)"]
  DraftEdit["本地调整草稿模型 / 目录 / 插件插槽状态 (未落库)"]
  FirstSend["发送首条有效消息"]
  Commit["原子创建会话并 replace 至 #/c/<id>"]

  Start --> Standby --> DraftEdit --> FirstSend --> Commit
```

- **不预创建空会话**：打开新建入口仅导航至 `#/a/<profileId>` 渲染 [AgentStandbyPane.tsx](../../packages/web/src/conversation/AgentStandbyPane.tsx)，此时数据库中不存在空白会话；只有发送第一条消息（或带附件提交）时才一次性落库。
- **浏览历史无缝衔接**：首发落库后使用 **`replace`**（而非 `push`）原地切换为 `#/c/<id>`，保证用户点击浏览器"后退"时不会回到已失去上下文意义的待命空白页。
- **与已落库会话能力对齐**：待命页完整挂载插件斜杠命令、快捷键触发、`COMPOSER_STATUS_SLOT`、`COMPOSER_TOOLBAR_SLOT` 与 `COMPOSER_MENU_SLOT`，支持通过 `DirectoryPickerModal` 选择远端节点工作目录并在首发瞬间同步生效。

---

## 4. 历史栈策略（Push vs Replace）与对称返回

| 导航动作 | 历史栈策略 | 设计原因 |
| :--- | :--- | :--- |
| 切换主目标（不同会话、不同设置中心、插件 `#/views/...` 页面） | **`push`** | 构成清晰的用户路径，支持自然前进后退。 |
| 打开/切换可分享深链弹窗（`modal=artifact` / `modal=file` / `modal=skill`）或分屏 | **`push`** | 保障浏览深链后后退能精确返回关闭前视角。 |
| 更新同页面筛选参数（`sp.*` / `ssp.*`）、更新草稿环境 | **`replace`** | 避免微调筛选或目录选择把历史栈填满无意义步骤。 |
| 待命页首发落库切入 `#/c/<id>`、非法 Hash 纠正 | **`replace`** | 消除无效中间态与死链回退。 |

---

## 5. 统一右侧舞台（`RightStageShell`）、无损收起与单层标签架构

[App.tsx](../../packages/web/src/App.tsx)、[right-stage-model.ts](../../packages/web/src/lib/right-stage-model.ts) 与 [RightStageShell.tsx](../../packages/web/src/conversation/RightStageShell.tsx) 统一承载所有右侧内容，彻底消除分屏套抽屉、多层页签与重复关闭按钮的嵌套层次：

1. **桌面顶层工作区标签栏 & 双栏齐平顶栏**：
   - 桌面端（`> 860px`）顶部 `<WorkspaceTabBar />` 横跨整个 `.helmx-main-stage` 顶部（移动端 `<= 860px` 与内联右舞台放大态自动隐藏）；下方 `.helmx-panes` 左右双栏（主舞台 `.pane-topbar` 与右侧舞台 `.right-stage-tab-bar`）均以 `46px` 单层顶栏齐平对齐；
   - 工作区标签状态由 `HelmxExternalStore` 统一持有，支持未发送草稿自动防顶替固定（不与 `ConversationWindowStage` 10 槽保活池耦合）、侧栏显式固定打开（双击 / `Mod+Click` / 中键 / 行尾菜单）以及内存级最近关闭标签页恢复（标签动作菜单 `···` 与 Omnibox）。
2. **单一响应式视口切换（`RIGHT_STAGE_INLINE_MIN_WIDTH = 1024`）**：
   - 桌面端 **`>= 1024px`**（`isInlineRightStageViewport()`）：右侧舞台以非模态内联分栏（`.helmx-right-pane`）与主舞台并排展示，附带可拖拽分割条与智能初始宽度（默认紧凑工作台 42% / 宽工作台、右侧会话、页面与设置中心 50%，并支持无收缩自动扩宽至 50%）；并与 `ModalDockStageSlot` 保持双向互斥；
   - 窄屏 **`< 1024px`**：同一个 `RightStageShell` 无缝切换为单层 Radix 模态对话框（`.right-stage-overlay-dialog`），绝不出现双层浮层嵌套。
3. **平级标签条（`<RightStageTabBar>`）、无损收起与清晰动作分区**：
   - 无论内联模式还是窄屏覆盖对话框，`RightStageShell` 顶部始终挂载单一 `<TabStrip variant="panel">` 标签栏（`.right-stage-tab-bar`），支持点击激活、双击或预览转正固定、`reconcileActiveKey` 关闭标签按 MRU 优先回到来源标签、经标签动作菜单（`···`）关闭当前/其他/右侧/全部标签及溢出弹层快速切换；右侧会话标签同时复用主工作区状态灯规范（`error > blocked > working > background > unread`）；
   - 尾部显式区分三组职责：**`[面板 ▾]` 工作台面板选择器**（展示各面板实时计数与当前已打开勾选 `checked`）、**放大/还原（`rightMaximized`，放大时左侧显式显示 `[← 退出放大]` 按钮，且支持 `Esc` 优先还原）** 与 **`[⇥ 收起]`（`collapseRightStage` / `Mod+J` / `[工作台]`）**——收起仅设置 `rightCollapsed: true`（`rightOpen = false`），完整保留后台标签组，彻底区分于标签级 `×` 与菜单「全部关闭」；
   - `WorkspaceFileSurface` 与 `ArtifactPreviewSurface` 采用紧凑 `34px` `.preview-surface-toolbar` 次级工具栏，不再额外重复渲染第二个 `46px` `.pane-topbar`；
   - 右侧会话/视图不再内置 `.right-conv-surface-bar` 或顶栏 `SplitToggleButton` / `CloseSplitButton`，右侧打开入口收敛为侧栏、总览卡片单条「在右侧打开」菜单与工作区标签动作菜单（`···`）；激活的右侧会话/视图通过标签动作菜单（`···`）或头部 **移到主屏（`promoteRightTargetToPrimary`）** 晋升至主视图。
4. **按主会话独立的右侧记忆（`{ stage, collapsed }`）**：在桌面端内联模式下，导航控制器为每个主会话在有界 LRU 映射（`MAX_REMEMBERED_CONVERSATION_RIGHT_STAGES = 30`）中分别记忆完整右侧标签组与展开/收起状态（`{ stage, collapsed }`），在多个主会话间往返切换时自动保存与恢复各自的右舞台及折叠状态。

---

## 6. 全局导航快捷键体系

`use-global-shortcuts.ts` 与 `shortcuts-model.ts` 集中维护宿主快捷键（含 `Mod+B` 折叠桌面端侧栏、`Mod+Shift+O` 新建话题以及命令面板/快捷键总览等），并与协议保留集合 `RESERVED_PLUGIN_COMMAND_SHORTCUTS` 严格对齐：

- 在输入框组合输入法（IME `isComposing`）阶段自动抑制快捷键触发；
- 系统保留按键由内核在插件注册阶段提前拒绝冲突，确保跨浏览器与跨插件场景下全局导航和弦的响应永远确定可靠；
- `Alt+↑` / `Alt+↓` 按侧栏工作集显示顺序切换上一条 / 下一条会话（`SidebarConversationList` 经 `store.setSidebarWorkingSet` 发布可见根会话顺序，`resolveAdjacentConversationId` 纯函数解析，不回绕），导航后把焦点交回目标会话输入框。

### 6.1 全键盘操作契约

- **列表与网格漫游**：`@helmx/ui` `useArrowItemNavigation({ itemSelector, orientation: 'vertical' | 'grid', roving })` 用方向键在真实可聚焦项间移动焦点；`roving: true` 时容器只保留一个 Tab 停靠点（WAI-ARIA composite：初值取 `aria-current="page"` 项，之后跟随焦点）。侧栏三个空间（会话工作集 / 视图 / 设置）均启用 roving，行尾 `...` 与分屏按钮 `tabIndex=-1`、由 `→` 到达、`←` 返回；`CardGrid` 内建 `SelectCard` 触发器的四向漫游但不改 Tab 顺序；会话总览卡片网格同样四向漫游。带修饰键的事件（含 `Alt+↑/↓`）一律不拦截。
- **弹层焦点归还**：Radix ≥ 1.3 的模态关闭只回焦 `DialogTrigger`，而 Helmx 抽屉/弹窗均为 URL 驱动无 trigger；`DialogContent` / `ModalDialog` 统一经 `useDialogFocusReturn` 记录打开前的焦点元素并在关闭时归还（消费方 `onCloseAutoFocus` 调 `preventDefault` 可接管）。
- **抽屉首焦点**：`DetailDrawer initialFocus="first-field"` 让新建/编辑表单抽屉直接聚焦首个表单控件（角色、新建节点），只读详情保持聚焦容器以播报标题。
- **跳转链接与时间线**：`App` 首个 Tab 停靠点是「跳到主内容」（聚焦 `<main tabIndex=-1>`）；`.timeline-scroll` 为 `role="region"` 的 Tab 停靠点，聚焦后 PageUp / PageDown 可翻页阅读。
