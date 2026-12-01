# Web 导航与状态路由规范

> **读者、解决的问题与核心速览**
> - **适用读者**：Web 前端开发者、状态管理维护者与开发独立 Screen 或 Drawer 面板的插件作者。
> - **解决的问题**：保证地址栏 Hash、浏览历史栈、双栏分屏、右侧工作台抽屉与深链弹窗之间始终单源同步，防止新建草稿产生脏会话、前后退错乱或抽屉在不同视图间串台。
> - **核心速览**：
>   - **唯一 Hash 真相源**：所有导航态收口于 [url-hash-model.ts](../../packages/web/src/lib/url-hash-model.ts) 与 Store；禁止平行路由或直调 `window.history.*`。
>   - **待命首发落库 + `sp.*` / `ssp.*` 参数隔离**：新建会话先进入 `#/a/<profileId>` 待命页，发出首条消息才原子落库切换为 `#/c/<id>`；主屏与分屏参数分别隔离在 `sp.*` 与 `ssp.*` 命名空间。
>   - **宽屏停靠三条件与会话记忆**：仅在 `>= 1280px`、无分屏且主视图为 `conversation | agent | overview` 时以非模态停靠 `DrawerStackShell`，并按会话粒度记忆面板栈。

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

### 2.2 顶层多视图参数与 `sp.*` / `ssp.*` 命名空间隔离

1. **分屏（`split=`）与抽屉（`drawer=` / `drawerStack`）**：支持在主视图右侧并排展示另一个 `splitTarget`，序列化在同一 Hash 顶层；
2. **`sp.<k>=<v>` 与 `ssp.<k>=<v>` 严格隔离**：
   - `sp.*` 仅绑定到**主视图（`primaryTarget`）**的 `screen` 或 `overview`；
   - `ssp.*` 仅绑定到**分屏视图（`splitTarget`）**的 `screen` 或 `overview`；
   - 即使左右分屏同时打开同一个插件页面 `#/views/<pluginId>/<screenId>`，两者查询状态也互不覆盖、各自保真。

### 2.3 三类弹窗在路由中的职责划分

为防止短期浮层污染浏览器历史栈，弹窗按可分享性明确分级（完整视觉规格见 [web-frontend.md](./web-frontend.md)）：

| 分类 | 具体组件 | 是否写入 Hash | 关闭与回退行为 |
| :--- | :--- | :--- | :--- |
| **可分享深链弹窗** | `ArtifactPreviewModal` (`modal=artifact`)、`WorkspaceFilePreviewModal` (`modal=file`) | **写入 Hash**（携带 `id`/`conv`/`path`/`line`） | 推入历史记录；关闭或浏览器后退时对称关闭弹窗并回到原页面。 |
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
| 打开/切换可分享深链弹窗（`modal=artifact` / `modal=file`）或分屏 | **`push`** | 保障浏览深链后后退能精确返回关闭前视角。 |
| 更新同页面筛选参数（`sp.*` / `ssp.*`）、更新草稿环境 | **`replace`** | 避免微调筛选或目录选择把历史栈填满无意义步骤。 |
| 待命页首发落库切入 `#/c/<id>`、非法 Hash 纠正 | **`replace`** | 消除无效中间态与死链回退。 |

---

## 5. 宽屏非模态停靠抽屉与会话记忆

[App.tsx](../../packages/web/src/App.tsx) 与 `nav-actions.ts` 对右侧工作台抽屉（[DrawerStackShell.tsx](../../packages/web/src/conversation/DrawerStackShell.tsx)）执行严格的上下文守门与记忆机制：

1. **停靠准入三条件（`isDrawerDocked`）**：只有当以下三项同时满足时，抽屉才以非模态内联停靠形态（`modal={false}`）展开在主区域右侧：
   - 视口宽度满足宽屏标准 **`>= 1280px`**（`isWideDesktopViewport()`）；
   - 当前未开启分屏（**`splitTarget === null`**）；
   - 当前主视图满足 `isDockablePrimaryTarget`，即属于 **`conversation` | `agent` | `overview`** 三类之一。
2. **不满足时的降级与收敛**：一旦开启双栏分屏或缩窄窗口，非模态停靠自动转为覆盖模态抽屉（`modal={true}`）；当切入 `settings` 或 `screen` 等独立管理视图时，不以停靠形态抢占主操作面。
3. **按会话粒度记忆 `drawerStack`**：在宽屏单栏工作流中，导航控制器按每个 `conversationId` 单独记忆最后打开的 `drawerStack`，在多个会话之间来回切换时自动恢复各自的对应工作台面板；而切换到 `agent`、`overview`、`settings`、`screen` 或离开停靠条件时清理临时停靠队列，防止上一会话的审阅/步骤抽屉错位残留到无关视图。

---

## 6. 全局导航快捷键体系

`use-global-shortcuts.ts` 与 `shortcuts-model.ts` 集中维护宿主快捷键（含 `Mod+B` 折叠桌面端侧栏、`Mod+Shift+O` 新建话题以及命令面板/快捷键总览等），并与协议保留集合 `RESERVED_PLUGIN_COMMAND_SHORTCUTS` 严格对齐：

- 在输入框组合输入法（IME `isComposing`）阶段自动抑制快捷键触发；
- 系统保留按键由内核在插件注册阶段提前拒绝冲突，确保跨浏览器与跨插件场景下全局导航和弦的响应永远确定可靠。
