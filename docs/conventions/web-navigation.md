# Web 导航与状态路由规范

> **读者、解决的问题与核心速览**
> - **适用读者**：Web 前端开发者、状态管理维护者与开发独立 Screen 或右侧工作台的插件作者。
> - **解决的问题**：保证地址栏 Hash、浏览历史栈、统一右侧舞台（会话 / 工作台 / 分屏页面）与深链弹窗之间始终单源同步，防止新建草稿产生脏会话、前后退错乱或面板嵌套串台。
> - **核心速览**：
>   - **唯一 Hash 真相源**：所有导航态收口于 [url-hash-model.ts](../../packages/web/src/lib/url-hash-model.ts) 与 Store；禁止平行路由或直调 `window.history.*`。
>   - **待命首发落库 + `sp.*` / `ssp.*` 参数隔离**：新建会话先进入 `#/a/<profileId>` 待命页，发出首条消息才原子落库切换为 `#/c/<id>`；主舞台与右侧舞台参数分别隔离在 `sp.*` 与 `ssp.*` 命名空间。
>   - **统一单层多文档标签、双舞台 `<Activity>` 保活与任务视图**：插件页面可通过 `ScreenSpec.workspaceTabs` 声明式将文档子路由扁平化为顶层平级工作区标签；`ConversationWindowStage` 与 `ScreenWindowStage` 分别用 React `<Activity>` 有界保活并恢复 `scrollTop`；桌面 `<WorkspaceActivityButton />` / `Alt+Shift+A` 与移动端（`<= 860px`）的标签页计数（底栏隐藏时移至顶栏）统一打开 `<TaskView />`（`活动` / `已打开` 两个范围，卡片只读摘要 + 点击定位 + 宽屏多选平铺），右侧舞台与分屏组仍用 `<TabSwitcherDialog>` 按稳定顺序管理自身标签，窄屏 `<TabStrip variant="panel">` 默认折叠为单触发器打开同款切换器；统一右侧舞台的内联分栏与宽平板覆盖层则显式传 `collapse="never"`，标签无论多窄都保持横向直点。
>   - **统一右侧舞台与 `WorkspaceScene` 双层持久化**：全部 5 类主标签均持有各自独立的平级右侧标签页组 `rightStage`（`>= 1024px` 内联分栏且同标签收起保活，`< 1024px` 降级单层叠加对话框），并与工作区标签及 `recentlyClosed` 一并经 `@helmx/ui` `UiStateStore` 双层持久化（`sessionStorage` 保存当前窗口精确场景、`localStorage` 保存冷启动基线）。

---

## 1. 唯一 Hash 路由真源

Web 前端采用基于 `location.hash` 的单轨导航架构，全部解析、归一化、序列化与历史操作集中在 [url-hash-model.ts](../../packages/web/src/lib/url-hash-model.ts)、[HelmxStoreProvider.tsx](../../packages/web/src/lib/HelmxStoreProvider.tsx) 与 `nav-actions.ts`：

- 目标路径语法（`c/`、`a/`、`overview`、`views/`、`settings/<center>[/<sub>]`）的解析与序列化只有一份实现——叶子模块 [target-path-model.ts](../../packages/web/src/lib/target-path-model.ts)；地址栏 Hash、`right=` 帧、`WorkspaceScene` 令牌与声明式导航目标字符串（`resolveTargetString` 的 `plugins:core/<owner>`、`profiles:templates/<id>`、`models:<providerId>/defaults` 等，仅把 `<center>:` 前缀映射为 `settings/<center>/`）全部复用它，禁止再写第二套中心子路径解析；

- 任意页面跳转、分屏切换、打开或关闭路由弹窗均必须通过 Store 导航动作完成，**严禁在组件内直接调用 `window.history.pushState` / `replaceState` 或维护第二套本地路由状态**；

- **会话条目锚点 `conversation:<id>?entry=<entryId>`（`#/c/<id>?entry=<entryId>`，分屏帧 `right=c/<id>?entry=<id>`）**：声明式导航目标与地址栏 Hash 单向同源（协议 `parseNavigationTarget` 严格校验：`entry` 为唯一查询键且必须是正安全整数，其他键 / 重复键 / `0` / 负数 / 小数整体拒绝；URL 层对畸形锚点仅丢弃锚点并把 Hash 纠正为 `#/c/<id>`）。位置被应用时（刷新冷启动、`openTarget`、前进 / 后退与外部 URL）一次性折算为既有 `nav.highlightedEntry` 时间线滚动高亮（`openTarget` 的 `highlightEntryId` 只是同一锚点的便捷写法，同样落入可分享 Hash）；锚点留在 live target 使地址栏可复制分享，5 秒高亮消退不改写 Hash；锚点不进入标签身份（`targetByKey` / `WorkspaceScene` 令牌 / 记忆的右侧舞台均剥离），切回标签不重放已消费的高亮，常规 `conversation:<id>` 导航照常清除锚点；同会话仅换锚点按 `replace` 原地更新不压历史栈；
- 纯解析层对不可识别的非法 Hash 统一回落到 **`#/settings/profiles`**；裸根入口 `#/`（无显式主目标、无 `?right=` 与 `?modal=`）标记 `needsHomeLanding`，待认证、目录与 SSE 就绪后由 `performHomeLanding` 优先按 `WorkspaceScene` 快照还原上次激活场景（跳过已归档或已删除会话），再按需回落到会话空间默认目标，保证冷启动与刷新还原具备完全确定性。

---

## 2. 分层 URL Hash 模型与查询参数隔离

### 2.1 主视图路由树（`primaryTarget`）

| Hash 路径形态 | 目标视图说明 | 支持的专用路径段 / 查询参数 |
| :--- | :--- | :--- |
| `#/c/<id>` | 已落库会话时间线 | 数字会话 ID；可选 **`?entry=<entryId>`** 条目锚点（严格正整数） |
| `#/a/<profileId>` | Agent 新建待命页 | `?node=<nodeId>&cwd=<dir>`（草稿执行环境绑定） |
| `#/overview` | 多智能体任务总览 | `sp.*` 筛选条件参数 |
| `#/settings/profiles[/<profileId>]` | Profile 管理中心（默认根路由） | 可选当前选中 Profile |
| `#/settings/models[/<providerId>\|/defaults\|/<providerId>/defaults]` | 模型管理中心 | **`defaults`** 为保留路径段，表示全局默认配置页签 |
| `#/settings/skills[/<skillId>]` | 技能中心 | **`?node=<nodeId>`**（仅节点作用域；缺省表示未指定特定远端节点） |
| `#/settings/nodes[/<nodeId>]` | 节点管理中心 | 可选当前选中节点 |
| `#/settings/plugins[/<pluginId>\|/core[/<coreOwner>[/<coreAction>]]]` | 插件与核心能力中心 | **`core`** 为保留路径段，指向微内核核心能力只读视图；该视图是降权的次级子页（工具栏「内核能力」按钮 / Omnibox 检索 / 深链 / 技能中心跳转进入，工具栏「返回插件列表」退出），不再与插件目录并列为顶层页签 |
| `#/views/<pluginId>/<screenId>` | 插件全屏页面 | `sp.*` 页面自有查询参数 |

### 2.2 统一右侧舞台参数（`right=`）、`sp.*` / `ssp.*` 隔离与 URL/场景合并

1. **统一右侧舞台激活帧（`?right=`）**：主视图右侧的所有内容统一建模为平级标签页组 `rightStage: RightStageState`（`tabs` 默认上限 `MAX_RIGHT_STAGE_TABS = 12`，仅剩未保存文档和当前标签时暂时允许超出，支持斜体 `previewKey` 单槽预览复用、`mru` 保活与关闭标签时优先按 MRU 回退至来源标签）。URL 参数 `?right=` 仅在右侧舞台展开（`rightOpen`）时序列化当前激活的单一右侧标签令牌；收起右侧舞台时保持内部标签组无损并仅从 URL 清除 `?right=`。目标与右侧帧令牌统一由 [url-hash-model.ts](../../packages/web/src/lib/url-hash-model.ts) 的 `formatResolvedTargetToken` / `parseResolvedTargetToken` 与 `formatRightFrameToken` / `parseRightFrameToken` 单源编解码（含 `ssp.*` 查询参数），`WorkspaceScene` 复用同一编码契约，支持五类帧令牌：
   - **会话帧（`c/<id>`）**：右侧直接展示对应会话正文与时间线（如子代理或对照会话），不再额外挂载二级表面页签条或嵌套抽屉；
   - **工作台面板帧（`wb[@<convId>]/<tab>`）**：扁平化为独立标签页 `wb:<convId|primary>:<tab>` 直接渲染工作台面板正文；非主会话作用域的工作台标签自动前缀 `#<id> ·` 以便区分上下文；
   - **工作区文件预览帧（`file@<convId>?path=<path>[&line=<start>[-<end>]]`）**。工作台内打开文件复用斜体预览标签。显式分屏会固定标签。
   - **产物预览帧（`artifact/<artifactId>[?conv=<convId>]`）**。与文件采用相同的预览和固定方式。窄屏仍使用工作台标签，由覆盖层显示。
   - **目标视图帧（`<target>`）**：在右侧打开任意主视图路由目标（如 `overview`、`views/<pluginId>/<screenId>`、`a/<profileId>`、`settings/...`；若携带草稿 env 参数或 `ssp.*` 参数则随令牌一并编码）。每个屏幕帧都以自身 target 作为 `ScreenHost targetOverride` 挂载：同屏并存的两个文档标签（如两篇笔记）各自读取自己的 `params`，只有当前激活且展开的帧拥有 `ssp.*` 写入权，后台 / 收起 / 已淘汰的隐藏实例绝不把参数写进当前激活帧；未被保活挂载的文档帧仍按 `ScreenSpec.workspaceTabs.titleParam` 显示文档标题与 `itemIcon`，不会退化为页面名。
2. **`sp.<k>=<v>` 与 `ssp.<k>=<v>` 严格隔离**：
   - `sp.*` 仅绑定到**主视图（`primaryTarget`）**的 `screen` 或 `overview`；
   - `ssp.*` 仅绑定到**右侧舞台（`rightStage`）**当前激活的 `screen` 或 `overview`；
   - 即使左右两侧同时打开同一个插件页面 `#/views/<pluginId>/<screenId>`，两者查询状态也互不覆盖、各自保真。
3. **参数顺序锁定**：`formatLocationHash` 固定按 `primary env -> sp.* -> right -> ssp.* -> modal` 输出查询键。
4. **URL 与 `WorkspaceScene` 刷新合并及裸 `#/` 冷启动还原**：
   - **显式 URL 刷新**：地址栏 `primaryTarget` 始终胜出作为当前激活主标签；同时从 `WorkspaceScene` 快照恢复全部工作区标签的完整 `target`（含 `sp.*`、设置子页签与详情）与各自伴随右侧舞台。对当前激活主标签的右侧舞台按 URL 有无 `?right=` 精确合并：
     - URL 携带 `?right=<frame>`：以快照中该 `tabKey` 的右侧标签组为基础，经 `openRightStageTab` 合并并激活 URL 帧，置 `collapsed = false` 展开；
     - URL 未携带 `?right=`：无损保留快照中该 `tabKey` 已存的右侧标签组并置 `collapsed = true`（尊重深链本身不强制弹开的意图，点击「工作台」或 `Mod+J` 即可一键展开全部标签）；
     - 窄屏保护（`< 1024px`）：URL 无 `?right=` 时始终维持 `collapsed = true`，避免窄屏刷新弹出意外遮罩层。
   - **裸 `#/` 冷启动（`needsHomeLanding`）**：认证、目录与 SSE 就绪后（`performHomeLanding`），优先检查 `WorkspaceScene` 快照中 `activeKey` 指向的场景；若目标有效、未被目录裁剪且（若为会话）未归档、未删除，则通过 `replace` 恢复其完整 `target` 与伴随 `rightStage`（桌面内联态且 `!saved.collapsed` 时自动展开，窄屏维持收起）；否则回落至 `defaultSpaceTarget('conversations')`。
   - **浏览器前进/后退无损语义（`applyExternalLocation`）**：历史回退或前进落到不带 `?right=` 的 URL 时，仅将当前标签右侧舞台标记为 `rightCollapsed = true`，**绝不删除已存右侧标签组**；只有显式点击标签 `×` 或菜单「全部关闭（`closeRightStage`）」才会清空右侧标签。

### 2.3 弹窗的路由归属

弹窗按打开状态的来源划分。视觉规格见 [Web 前端规范](./web-frontend.md)。

| 分类 | 具体组件 | 是否写入 Hash | 关闭与回退行为 |
| :--- | :--- | :--- | :--- |
| **可分享深链弹窗** | `ArtifactPreviewModal` (`modal=artifact`)、`WorkspaceFilePreviewModal` (`modal=file`)、`SkillPreviewModal` (`modal=skill`) | **写入 Hash**（携带 `id`/`conv`/`path`/`line`；`skill` 仅写 `id` 与可选 `conv`） | 推入历史记录；关闭或浏览器后退时对称关闭弹窗并回到原页面。 |
| **页面详情弹窗** | 设置中心详情与创建表单，插件 Screen 详情与创建表单 | 设置子路径或 `sp.*` / `ssp.*` | 从列表首次打开时推入历史。插件详情切换对象时替换参数，关闭时清除详情参数。浏览器后退可返回原列表。 |
| **瞬态 `ActiveModal`** | `OmniboxModal` (`command-palette`)、`ShortcutsModal` (`shortcuts`)、`HubChangelogModal` (`hub-changelog`) | 不写入 Hash | 由顶层 `ActiveModal` 管理；刷新不保留，`Esc` 关闭。 |
| **组件局部 `<ModalDialog>`** | `DirectoryPickerModal`、`ImageLightboxModal` | 不写入 Hash | 归属所属业务组件内部开关状态，不进入导航路由树。 |

---

**文件和产物的入口决定打开方式。** 会话、输入框和全局搜索默认打开弹窗。工作台内打开文件时复用预览标签。「在工作台打开」、文件链接的 `Shift+单击` 和全局搜索的 `Mod+Enter` 可以固定到工作台。视口宽度决定工作台以分屏或覆盖层显示。预览中的文件链接切换同一个前台弹窗，浏览器历史记录上一份文档。关闭回到来源，转入工作台时跳过临时预览路径并传递阅读状态。

设置中心通过 `useCenterDialogNavigation` 读取当前面板目标，插件通过 `useScreenDialog` 读写所属 Screen 参数。调用方保留原有路径、参数和值，并为 URL 驱动的弹窗传 `closeWatcher={false}`，让浏览器负责历史回退。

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

- 在会话侧栏点击「新话题」，选定角色后即可在输入框上方确认角色和执行环境。输入框工具栏在所有屏只保留 `+`、模型、插件贡献与发送；`@` 引用、命令、提示模板、输入历史与短文展开统一收进 `+` 菜单，直接输入 `@` / `/` 与 `Ctrl+;` / `Shift+E` 快捷键照常可用。「命令」入口在光标处插入 `/`（已有正文不覆盖草稿，光标前已有 `/` 令牌则直接复用并重新列出完整命令）。「提示模板」是单个入口：打开可搜索的模板选择浮层（复用 `/` 的模板源，列出角色引导词与通用模板，不再在 `+` 下重复成第二份长目录），打开时草稿与选区保持不变，选中后才按选区应用（纯文本模板替换选区或插入光标处，带变量模板要求选区外正文为空，被拒绝时原样保留），长文自动显示展开按钮。
- **新建会话的默认角色**。标签栏 `+`、`Mod+Shift+O`、移动端底栏和命令面板共用 [resolveNewTopicTarget](../../packages/web/src/shell/shortcuts-model.ts)，优先使用本浏览器最后一次成功创建会话的角色。没有记录或角色不可选时，取可选角色列表的首项。首发创建成功后由 `UiStateStore` 在浏览器本地记录角色。
- **显式选角与环境**。侧栏、总览的「新话题」与待命页的角色菜单共用选择器，打开即可搜索。待命页按 `Mod+Shift+O` 打开角色选择器，单角色时聚焦输入框。会话顶栏不再放独立「新话题」按钮，`···`「更多会话操作」菜单首项「新建话题 (/new)」与输入 `/new` 共用同一提交点（`openNewTopic`，与标签栏 `+` 同路径），沿用该会话角色、不借会话的节点与目录，在当前面板（主屏或分屏）打开待命页；选中后菜单关闭不回焦触发器。新话题进入所选角色的默认节点与目录。
- **待命页草稿恢复**。草稿仍按环境坐标隔离，只有「恢复默认环境」与切换角色会把当前草稿带到新坐标。新话题把同一角色已打开的待命标签（键 `agent:<profileId>` 不含环境，分屏帧 `a:<profileId>` 亦然）换到新坐标时，若该待命页上留有未发送草稿，`openNewTopic` 保持解析出的目标不变，并弹出「上一待命页有未发送草稿」提示：正文按该草稿实际所在页面描述环境（在页面上改过节点/目录的按所选值，否则按打开时的坐标），动作「打开那份草稿」绑定到这次被换出的精确坐标，并在真正执行时重新读取当前面板槽（经 live getter 而非通知创建时的快照），因此回跳途中被换出的更新草稿同样获得提示；草稿本身不迁移、不删除。同目标重复点击、目标页自有草稿、没有打开的待命标签或干净待命页都不提示。
- 插件可调用 `openAgentStandby(profileId, { references })`，将结构化引用合并到对应坐标的草稿。首次发送时，宿主随正文一并提交引用。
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

## 5. 统一右侧舞台、`WorkspaceScene` 双层持久化与通用 UI 状态基座

[App.tsx](../../packages/web/src/App.tsx)、[right-stage-model.ts](../../packages/web/src/lib/right-stage-model.ts)、[workspace-scene-model.ts](../../packages/web/src/lib/workspace-scene-model.ts) 与 [RightStageShell.tsx](../../packages/web/src/conversation/RightStageShell.tsx) 统一承载桌面工作区场景、全主标签伴随右侧舞台与持久化契约，彻底消除分屏套抽屉、多层页签与状态孤岛：

### 5.1 桌面工作区标签栏、多文档 `ScreenSpec.workspaceTabs`、`ScreenWindowStage` 保活与任务视图


阅读位置按内容对象记录在当前浏览器。会话在查看历史时记住消息条目和视口偏移，回到最新时清除记录。普通重开和刷新会恢复位置，搜索、条目深链、大纲跳转和仍在保活的视图优先。历史条目不在缓存时，`conversations.get` 按 `aroundEntryId` 读取附近条目，可向更早或更新方向继续分页。自动恢复不会触发高亮或更新 URL。会话删除时随 `conv:<id>` 清理记录，重置后失效的记录回到最新。

笔记和技能文档共用 Markdown 块定位。技能按文件、阅读模式和节点作用域记忆。三类视图经 `useReadingPosition` 管理记录和恢复时机，视图各自负责定位和读取内容。

1. **顶层工作区标签栏与齐平顶栏**：
   - 桌面端（`> 860px`）顶部 `<WorkspaceTabBar />` 横跨整个 `.helmx-main-stage` 顶部（移动端 `<= 860px` 与内联右舞台放大态自动隐藏）；下方 `.helmx-panes` 左右双栏（主舞台 `.pane-topbar` 与右侧舞台 `.right-stage-tab-bar`）均以 `46px` 单层顶栏齐平对齐；
   - 工作区标签与各标签场景统一由 `HelmxExternalStore` 单源持有，全视口统一采用对象分级打开策略：工作对象（会话、多文档子页、总览与独立 `quickEntry` 单页应用）默认直接以 `pinned` 打开，可替换导航壳（空白待命页、5 个设置中心、视图空间单页视图与多文档应用母页）默认以同族作用域 `preview` 打开（设置中心切栏目、视图空间切单页视图、待命页换助手同族原地替换，多文档母页钻入同应用子文档原地接替且不跨插件互顶，未发草稿或 `dirty` 文档自动防顶替固定；冷启动目录到达前打开的可替换插件屏在目录就绪后自动补齐可替换状态）；调用方显式传入 `tabMode: 'preview'`（如 `Alt+↑` / `Alt+↓` 键盘扫读会话）时仅复用单一工作对象预览槽而不干扰导航壳；支持 `Alt+W` 关闭当前聚焦主标签或右侧分屏标签、侧栏设置项与视图项显式固定打开（双击 / `Mod+Click` / 中键）与分屏打开（`Shift+Click` / `Mod+Enter` / 行尾分屏按钮；`ViewNavGroup` 同步在底部「快捷栏视图」分区保留已外露视图的分屏入口，Activity Rail 外露图标同样支持 `Shift+Click` / `Mod+Enter` 分屏并标示 `.rail-btn-split`）、标签动作菜单 `···`「移至右侧分屏（`moveWorkspaceTabToRightStage`）」与最近关闭标签页恢复；桌面端 `<WorkspaceTabBar trailing>` 在右舞台空态呈现通用分屏打开器 `<SplitOpenMenu>`（与主会话顶栏「工作台」开关并存：前者任选分屏对象，后者直达工作台）、收起态呈现一键展开按钮（主标签为已加载且详情未报错的会话时不重复，恢复由该会话顶栏的「工作台」开关承担；会话仍在加载或详情加载失败时其顶栏缺席，仍由该按钮恢复）；会话顶栏「工作台」开关的悬停提示逐项显示面板计数，分屏打开器与紧凑切换器也显示各面板的计数；
   - Activity Rail 全部一级入口（对话 / 视图 / 设置与插件 `quickEntry`）及侧栏视图/设置项统一只认当前打开的 `WorkspaceTabs` MRU：有匹配的已打开标签时直接按 MRU 激活恢复其完整 `target`（含 `sp.*` 参数与设置子页签）；无匹配打开标签（含显式关闭全部标签或未固定预览标签被顶替后）时落回该入口的干净默认页，不再维护独立旁路记忆；
   - **用户可自定义的活动栏外露视图与排序（服务端持久化）**：插件 `SidebarItemSpec.quickEntry` 作为默认外露建议，用户可在「视图」侧栏内联管理态（点击视图分组头图钉按钮，或在全部视图均已外露时点击始终保留的「视图」Activity Rail 按钮一步进入）通过 `<Switch>`、拖拽及 `↑/↓` 按钮自由控制任意插件视图是否外露至 Activity Rail 及排序（按 `${pluginId}/${screenId}` 1:1 归并去重）。偏好经 `GET/PUT /api/preferences/ui` 写入服务端 `<dataDir>/config.json`（`uiPreferences.sidebarViews`），由内核内存镜像随 SSE 首帧 `snapshot.uiPreferences` 与增量 `ui_preferences.changed` 实时多端同步，前端以单飞合并队列乐观提交、失败回滚，并同步本地冷启动防闪缓存与单页 `preview` 标签自动转正。
   - **任务视图（`<TaskView />`：`<WorkspaceActivityButton />` / `Alt+Shift+A` / 移动端 `[N]`）**：桌面端 `<WorkspaceTabBar />` 右侧 `.workspace-tab-split-controls` 最左位挂载安静的 `28×28` 信号灯按钮 `<WorkspaceActivityButton />`（有活动时右上角呈现最高优先级 `<StatusLight>`）；点击或按 `Alt+Shift+A`（含专注模式与右舞台放大态，已打开时再按即收起）打开由宿主瞬态 `<ActiveModal kind="task-view">` 承载的 `<TaskView />`（不序列化进 URL），取代原全局活动面板与移动端标签切换器这一入口；移动端底栏「标签页」/ 顶栏 `[N]` `<TabCountButton>` 经 `MobileWorkspaceTabControls` 以 `initialScope="open"` 打开同一视图（见下文第 4 条）。视图有且只有两个范围：`活动` 与 `已打开`。`活动` 复用纯函数聚合模型 [activity-model.ts](../../packages/web/src/shell/activity-model.ts) 的 `GlobalActivityItem[]`，默认沿用 `需处理 -> 已完成未读 -> 运行中` 的原顺序且已读项不隐藏，支持单条消灯与「全部标为已读」批量已读（乐观退场与失败回滚统一收口在 [use-activity-items.ts](../../packages/web/src/shell/use-activity-items.ts)，与 Omnibox `activity` Scope 共用）；`已打开` 按 `strip.tabs` 稳定顺序列出全部工作区标签，分组、`目录` 直达、关闭守卫与 `⋯` 菜单全部复用 [use-task-tab-controls.tsx](../../packages/web/src/shell/use-task-tab-controls.tsx)。两范围共享网格 / 列表偏好，各自保存本次打开期间的搜索和滚动位置。窄屏默认紧凑列表，更多菜单切换布局。卡片按内容定高，无只读预览时只展示标题和已有说明。卡片是只读摘要：会话卡片经 `<TaskPreview />`（`useTaskPreviewTail` 对同一会话尾部做共享请求，不进入窗格详情缓存、不触发已读回执）显示状态、耗时与最近回复；插件页面绝不渲染完整页面，仅在目标命中 `ScreenSpec.activityPreview` 时加载该只读摘要组件（契约见 [extension-points.md](../architecture/extension-points.md) §6.1），否则回退到摘要 / 描述 / 路径。点击卡片经 [task-locations.ts](../../packages/web/src/shell/task-locations.ts) 的 `locateTask` 定位已有实例——已打开的悬浮窗（最小化则恢复）→ 所在标签（分屏组则聚焦对应窗格）→ 右侧舞台帧——三者皆无才新开目标。视图「更多」菜单（`⋯`，作用于当前激活的标签或分屏组，`useTaskTabControls`）按能力提供当前分屏组的「添加分屏内容…」或 `PaneTargetMenuItems`（多选标签平铺 / 加入已有组 / 在悬浮窗中打开，后者仅桌面）、将当前双屏转为组、移至右侧分屏、重新打开已关闭标签、关闭其他与关闭全部；在宽度 ≤860px 时，内容区用 `useTabSwipe` 左右切换范围，两个范围共享布局并分别保留滚动位置；隐藏平铺、多选和悬浮窗入口。宽屏 `Ctrl`（macOS `⌘`）点击进入多选后「平铺分屏」，取消选择器回到原任务视图。Omnibox 仍保留固定 `activity` Scope（第 2 位：`全部 | 活动 | 标签页 | 会话 | 页面与设置 | 命令`，有活动时内嵌 6px `<StatusLight>`；行预览沿用 `<OmniboxItemPreview />` 的子代理树感知会话预览与插件活动结构化预览）：面板内按 `Alt+Shift+A` 切入该范围、已在该范围时关闭面板，任意 Scope 预览及移动端内联预览支持 `Alt+M` / 按钮一键消灯（会话 `unread: false` 标为已读、会话树整树 `clearError` 忽略异常、以及插件经 `ScreenSpec.activity.markRead` / `workspaceTabs.itemStatus.markRead` 声明的通用 `mark_read` 动作），配 0ms 乐观退场与失败回滚，并在 `已完成未读` 分组头提供「全部标为已读」与「平铺活动任务」（`tileActivity`）。
2. **声明式多文档平级工作区标签（`ScreenSpec.workspaceTabs`）**：
   - 任意插件 Screen 可在 `ScreenSpec` 上声明 `workspaceTabs: { keyParams, requiredKeyParams?, itemIcon?, titleParam? }`（零插件 ID 硬编码，由内核 `validateScreenSpec` 强校验），将其文档子路由直接扁平化为宿主顶层平级工作区标签，URL Hash 保持 `#/views/<pluginId>/<screenId>?sp.<k>=<v>` 不变；
   - 规范标签键：未配 `workspaceTabs` 或缺少 `requiredKeyParams` 时为基页标签 `screen:<pluginId>/<screenId>`；所有 `requiredKeyParams` 均非空时为文档标签 `screen:<pluginId>/<screenId>?<k1>=<encV1>&<k2>=<encV2>`（按 `keyParams` 中存在的非空键字典序 `encodeURIComponent` 编码）；冷启动目录尚未就绪前通过结构化解析并在目录到达后执行 `rekeyPreCatalogScreenTabs` 无损重键；
   - 插件在 `multiDocHosted === true` 模式下通过 `<Screen tabTitle tabIcon tabTooltip tabDirty onBeforeTabClose>` 与 `useScreenTabHost()`（`{ hosted, mergedNavigation, multiDocHosted, active, pinTab, closeTab }`）及 `ctx.openScreen(target, { tabMode, history })` / `ctx.closeScreen(target, { force })` 与宿主单层标签栏协同，不再渲染嵌套内部 `<TabStrip>`。**右侧分屏同样按 `workspaceTabs.keyParams` 派生帧键**：满足 `requiredKeyParams` 的文档目标以 `views:<pluginId>/<screenId>?<排序后的 keyParams>` 作为右舞台 frame key（笔记每篇、终端每实例各自为独立右舞台标签，基页/非文档屏幕仍保持单槽 `views:<pluginId>/<screenId>`），持久化帧在插件目录就绪后通过 `rekeyRightStageDocFrames` 无损重键；`ctx.openSplitScreen(target, options?)` 与 `ctx.openScreen` 一样支持 `tabMode` / `history` / `replaceTarget`，`closeTarget` 同步关闭命中的右舞台帧。
   - **分屏同样是 hosted 宿主**（`Screen` 隐藏自身标题并把 `actions` portal 进右舞台 / 分屏顶栏，`onTabMetaChange` 驱动右舞台标签标题），因此顶栏 `tabTitle` / `actions` / `onBeforeTabClose` 必须按「当前是否打开了文档」驱动而非按 `multiDocHosted` 驱动；`multiDocHosted` 只用于决定是否渲染内部 `<TabStrip>` 与 `ctx.openScreen` 导航。分屏文档帧不渲染内部 `<TabStrip>`。`useScreenTabHost().mergedNavigation` 为真时保留文档标题，将次要操作收进菜单。独立标签栏下可用 `<Screen headerLeading={...}>` 将重复标题换成页面导航。关闭时通过 `onBeforeTabClose` 保护草稿。
3. **`ScreenWindowStage` `<Activity>` 有界保活与 `scrollTop` 恢复**：
   - [ScreenWindowStage.tsx](../../packages/web/src/screens/ScreenWindowStage.tsx) 与 [screen-window-model.ts](../../packages/web/src/screens/screen-window-model.ts) 参照 `ConversationWindowStage` 为主舞台插件 Screen 维护有界 LRU 保活池（默认上限 8，永不淘汰当前激活或 `dirty` 标签，标签关闭、插件停用或登出时立即裁剪），切换标签时仅在 React `<Activity mode="visible" | "hidden">` 间切换而不卸载子树；
   - **元数据与关闭守卫隔离在 `<Activity>` 外层**：每个帧的 `onTabMetaChange` 与异步 `setBeforeTabClose` 登记在 `<ScreenWindowFrame>` 外层，跨 `<Activity mode="hidden">` 副作用回收保持有效（仅真卸载时清理）；关闭脏标签触发 `beforeClose` 否决时自动激活该后台标签以无遮挡展示确认对话框；
   - **滚动位置保真与侧栏声明原子交接**：通过捕获阶段被动 `scroll` 监听记录各滚动容器 `scrollTop`/`scrollLeft`，在 `hidden -> visible` 切回时经布局副作用与 rAF 同步恢复；`<ScreenHost>` 在 `useIsomorphicLayoutEffect` 内按 `visible` 原子切换宿主侧栏 slot 声明，防止隐藏标签抢占侧栏或误触发快捷键。
4. **移动端 `[N]` `<TabCountButton>`、槽位去重与任务视图**：
   - 移动端（`<= 860px`）复用同一套对象分级打开策略（工作对象默认 `pinned`、自动可替换导航壳保持同族作用域 `preview`）；同时已处多文档子页且桌面侧栏展开时，再次点击 Activity Rail 对应入口或使用标签菜单 / 分组头 `目录` 可直达目录母页；
   - 隐藏桌面 `<WorkspaceTabBar />`。底栏「新建」左侧的「标签页」显示真实打开数量 `[N]`，角标状态灯通过 `resolveTabsButtonStatusLight` 合并后台打开标签与未查看活动的最高优先级灯色。软键盘弹出、进入专注模式或横屏高度不足时，由 [MobileWorkspaceTabControls.tsx](../../packages/web/src/shell/MobileWorkspaceTabControls.tsx) 经 `ScreenTopbarTrailingContext` 把 `[N]` `<TabCountButton>` 放到主舞台顶栏。两个位置互斥，共用同一个任务视图。
   - 点击 `[N]` 打开 `<TaskView initialScope="open" />`（`<= 680px` 底部抽屉、`> 680px` 居中弹层，宿主可传 `portalContainer` / `inline` 内联到指定容器）：默认停在「已打开」范围，可切到「活动」范围；新建话题走底栏「新建」，不重复放。`已打开` 列表始终按 `strip.tabs` 稳定顺序渲染（切换标签不置顶跳动），按 [workspace-tabs-model.ts](../../packages/web/src/shell/workspace-tabs-model.ts) `buildWorkspaceTabGroups` 的声明式分组（对话 → 各 `workspaceTabs` 多文档应用 → 视图 → 设置，零插件 ID 硬编码的确定性分类序）分段并去重子路径副标题，组内严格保持 `strip.tabs` 顺序，多文档组头提供 `目录` 直达入口与经异步脏态守卫的组关闭；提供搜索框（移动端不自动聚焦以免弹出软键盘）；`⋯` 菜单按能力提供移至右侧分屏、重新打开已关闭标签、关闭其他与关闭全部（`useTaskTabControls`）。关闭脏标签被守卫否决时视图自动收起并激活该标签；浏览器返回（`popstate` / `hashchange`）自动收起。PC 顶部 `<WorkspaceTabBar />` 横条保持纯粹单行不变，右上角 `[▾ N]` 溢出 Popover 与 Omnibox `tabs` 全量页同步同一套稳定分组与顺序（MRU 仅服务于关闭回退、Activity Rail 恢复与 Omnibox `all` 首页最近后台标签及搜索加权）。
5. **全部 5 类主标签独立记忆伴随右侧舞台（`RememberedTabRightStage`）**：
   - 导航状态统一以主标签键 `tabKey: string` 为索引（有界 LRU 默认上限 40），为**全部 5 类主标签**——会话（`c/<id>`）、多智能体总览（`overview`）、插件页面（`screen:*` 及多文档 `screen:<id>?...`）、设置中心（`settings:*`）与新建待命页（`agent:*`）——保存并恢复各自的 `{ stage, collapsed, maximized }`；
   - 跨所有视口宽度一致保存，在 `openTarget`、`activateWorkspaceTab`、`promoteRightTargetToPrimary`、`reopenLastClosedWorkspaceTab` 与 `applyExternalLocation` 往返切换时自动切换对应的伴随右侧舞台与展开/收起/放大态。

### 5.2 响应式视口切换与同标签收起保活

1. **单一响应式视口切换（`RIGHT_STAGE_INLINE_MIN_WIDTH = 1024`）**：
   - 桌面端 **`>= 1024px`**（`isInlineRightStageViewport()`）：右侧舞台以非模态内联分栏（`.helmx-right-pane`）与主舞台并排展示，附带可拖拽分割条与智能初始宽度（默认紧凑工作台 42% / 宽工作台、右侧会话、页面与设置中心 50%，并支持无收缩自动扩宽至 50%），并与 `ModalDockStageSlot` 保持双向互斥；
   - 窄屏 **`< 1024px`**：同一个 `RightStageShell` 无缝切换为单层 Radix 模态对话框（`.right-stage-overlay-dialog`），绝不出现双层浮层嵌套。
2. **平级标签条（`<RightStageTabBar>`）、无损收起与同标签收起保活**：
   - 桌面内联右舞台（`>= 1024px`）与宽平板覆盖层（`< 1024px` 且实际可用宽度 `> 680px`，即视口 `> 723px`）顶部始终挂载 `<TabStrip variant="panel" collapse="never">` 标签栏（`.right-stage-tab-bar`）供一次点击直达切换：无论分栏被拖到多窄都不折叠为下拉，空间不足时标签横向滚动、溢出按钮 `[▾ N]` 严格仅在真实横向溢出（`data-overflowing='true'`）时出现；未打开的工作台面板与视图经尾部通用分屏打开器 `<SplitOpenMenu>` 直达。工作台标签与菜单均按插件声明的 `spec.icon` 展示真实图标（内置产物为 `paperclip`，缺失时回退 `layers`），支持点击激活、双击或预览转正固定、`reconcileActiveKey` 关闭标签按 MRU 优先回到来源标签、经标签动作菜单（`···`）关闭当前/其他/右侧/全部标签；**窄分栏（容器 `<= 420px`）把「左右交换」收进 `···` 菜单**（按标签动作），锁定、放大高亮单开关（`Esc` 还原）、收起与分屏入口保持可见。分栏宽度不超过 300px 时，舞台操作另起一行，为标签留出空间；
   - **紧凑覆盖对话框（视口 `<= 723px`，覆盖层可用宽度 `<= 680px`）合并为单行页面顶栏**：不再渲染独立 `.right-stage-tab-bar`，由 `RightStageShell` 通过 `ScreenTopbarNavigationContext`（显式 `merged: true`）向当前帧自身顶栏注入前导返回/收起按钮与尾部独立 `<TabCountButton>`（`ScreenFrame`、会话头、待命页、`PreviewShell` `PaneToolbar`、工作台宿主头与中心页 `Screen` 统一消费；`ScreenTopbarTrailingContext` 旧主舞台通道在分屏仍被 `ScreenHost` 显式抑制；屏幕经 `useScreenTabHost().mergedNavigation` 判定，不得由 `leading` 节点反推）；点击 `[N]` 打开共享 `<TabSwitcherDialog>`，按稳定标签顺序列出全部已打开标签并保留 `compactSections` 次级分段（未打开工作台面板/视图）及锁定、移至主舞台、关闭其他/全部、收起等舞台动作；右侧会话标签复用主工作区状态灯规范（`error > blocked > working > background > unread`）；
   - 桌面与平板横屏（`> 680px`）尾部显式区分四组职责：**通用分屏打开器 `<SplitOpenMenu>`（`layers`，未打开工作台面板存在计数时呈现 `accent` / `warn` 状态小圆点；聚合当前会话工作台面板、全部视图/快捷入口与总览，以及直达分屏模式 Omnibox 的「搜索并分屏打开」）**、**锁定右侧分屏（`rightLocked` / `LockRightStageButton`：开启后切换左侧主标签时保持右侧舞台整体不变，仅当新主标签与右屏唯一帧重复时临时自动折叠并在离开后恢复，持久化于 `WorkspaceSceneSnapshot.lockedRight`，清空右屏自动解锁）**、**放大/还原（`rightMaximized`，单一 `<MaximizeRightStageButton>` 开关：放大态按钮转为 `primary` 高亮并以 tooltip 标注 `Esc` 快捷键，不再另设 `[← 退出放大]` 按钮；`Esc` 仍优先还原）** 与 **`[⇥ 收起]`（`collapseRightStage` / `Mod+J` / `[工作台]`）**——收起仅设置 `rightCollapsed: true`（`rightOpen = false`），完整保留后台标签组，彻底区分于标签级 `×` 与菜单「全部关闭」；
   - **同标签收起态保活（全视口一致，收起 ≠ 关闭）**：`App` 在所有视口只挂载**一份** `RightStageShell`，右舞台帧子树常驻于同一个持久 DOM 宿主节点，仅在桌面内联分栏与窄屏覆盖对话框之间移动该节点，而不重挂 React 子树。桌面内联（`>= 1024px`）收起时 `.helmx-right-pane` 保持挂载并置 `hidden` / `inert`（移除 `.helmx-panes.has-right` 与拖拽分割条让主舞台占满 100%）；窄屏（`< 1024px`）点返回收起时对话框卸载但帧停放在隐藏的内联槽位，再次展开或跨断点（如 1120 → 980px）切换内联/覆盖都保留同一 DOM 节点、未保存草稿、保存冲突状态与滚动位置。隐藏态不遮挡、不可聚焦：激活文档帧的 `<Activity>` 保持挂载（隐藏的活动会推迟更新并断开 Radix 监听，导致残留菜单无法关闭），仅由 `hidden` 盒子隐藏；收起瞬间由 Store 订阅在提交前向舞台内打开的浮层（菜单 / Popover / 经 `FloatingLayerRegistryContext` 登记的对话框）派发 `Escape` 关闭，避免弹窗残留与焦点陷阱；紧凑覆盖层自己拥有 `Esc`（先关舞台内浮层，再关单槽预览标签，最后收起）；
   - **未保存草稿保护**：脏帧（`tabDirty` / 右舞台脏标记）永不淘汰出保活集合（`computeRightStageKeptAliveKeys` 对脏帧不计入 LRU 上限），单槽预览标签一旦变脏自动固定（`pinDirtyRightStagePreview`，插件进入编辑调用 `pinTab` 亦走同一动作），避免被下一个预览替换而丢稿；「移至主舞台」对脏帧与左右交换一样直接拒绝并提示（`shell.split.swapBlockedDirty*`）；
   - **跨主标签切换**。有未保存内容的分屏文档随所属主标签在内存中保活。再次从主屏打开同一文档时，宿主显示分屏中的草稿并提示处理。关闭所属主标签前也会显示该草稿。刷新页面仅恢复已保存的工作区布局和文档，不恢复内存中的未保存内容。
   - **关闭守卫单点（导航动作层）**：所有常规右标签关闭路径——标签 `×`、`Alt+W` / `Esc`、`···` 菜单的关闭其他 / 右侧 / 全部、命令面板「关闭右侧分屏」、`ctx.closeScreen(target)`（非 `force`）与 `useScreenTabHost().closeTab()`——统一经 `StoreWorkspaceTabsController.guardedCloseRightTabs` 执行 `Screen.onBeforeTabClose` 守卫（`ctx.sessionDoc` 外的内存登记，停用/登出即清）：逐帧**顺序**执行、遇到首个否决即停止（批量关闭绝不并发多个确认框）；否决时自动激活该帧并在收起态展开舞台，保证确认可见；异步守卫结算时只关闭请求时存在且仍打开的帧（期间新开的标签不受影响），同帧守卫进行中重复点击不重复触发；`force: true`（如用户确认丢弃后插件自行 `closeTab({ force: true })`）跳过守卫直接关闭；
   - **全 5 类主目标通用防右屏自套娃**：[right-stage-model.ts](../../packages/web/src/lib/right-stage-model.ts) 的 `isDuplicateOfPrimaryTarget` 与 `excludePrimaryTargetFrame` 统一覆盖全部 5 类主目标（`conversation` / `overview` / `screen` / `settings` / `agent`，基于 `isSameResolvedTarget` 精确判定，允许同多文档 Screen 或同中心对比不同文档/详情，同时始终保留 `workbench` / `file` / `artifact` 伴生帧）。`openRightConversation`、`openTarget({ split: true })` 命中当前 `primaryTarget` 时绝不插入 `rightStage.tabs`，窄屏浮层（`< 1024px`）或桌面放大态（`rightMaximized`）下无损收起右侧舞台并聚焦主屏（`focusedPanel = 'primary'`），桌面内联非放大态下保持分屏不收起、按需聚焦主屏；主屏切换（含同槽目标切换、待命首发落库、场景恢复与外部 URL 同步）同样经 `excludePrimaryTargetFrame` 自动双向去重；
   - **分叉来源不占顶栏，右侧舞台子会话顶栏再去父会话返回芯片，血缘统一归入可点击标题浮层**：分叉来源在任何舞台都只在标题点击弹出的 `.pane-title-popover` 中展示；右侧舞台本身是平级多标签工作区，`isSplit === true` 时无论桌面内联还是窄屏浮层均无条件隐藏顶栏 `.pane-parent-link`（主舞台 `!isSplit` 照常显示父会话返回芯片）；父会话与分叉血缘均可在浮层中直接点击跳转（源会话已删除时渲染纯文本），跳转走统一 `openTarget(..., isSplit ? { split: true } : undefined)` 并自动受底层防套娃不变量保护；
   - **`.right-stage-body` 容器级统一收敛全部内嵌视图次级顶栏层级**：`.right-stage-body .pane-topbar` 在容器级统一收敛会话、待命页、总览、系统中心与插件 `ScreenFrame` 的顶栏为 `36px`、`--bg-subtle`、`12.5px` `--fg-secondary` 标题并隐藏重复前导图标，与上方 `46px` `--bg` 右侧标签栏拉开主次层级（对齐 `WorkspaceFileSurface` / `ArtifactPreviewSurface` 的 `34px` `.preview-surface-toolbar`）；右侧会话/视图通过标签动作菜单（`···`）或头部 **移到主屏（`promoteRightTargetToPrimary`）** 晋升至主视图；需要双向对调时可调用 **`swapPrimaryAndRightTarget`**（仅对可晋升帧 `conversation` / `screen` / `overview` / `agent` / `settings` 开放，禁止把仅驻留右屏的 `workbench` / `file` / `artifact` 帧换入主舞台，且互换前校验左右两端的未保存草稿与 `closeGuards` 以防误丢草稿）。
   - **一键专注模式（Focus Mode，`Alt+Shift+F` / 顶栏按钮 / 命令面板 / 移动端「设置」菜单）**：进入后隐藏侧栏、`<WorkspaceTabBar />`、停靠浮窗与移动端底部导航栏，无损折叠伴随右舞台（保留 `rightStage.tabs`）并最小化停靠窗，同时将焦点收敛到主舞台；退出（`Alt+Shift+F`、顶栏 `.focus-mode-exit-btn` 或未聚焦输入态/无弹层/非中止时的 `Esc`；显式展开侧栏或打开右舞台也会自动退出）时按进入前快照精准恢复布局、停靠窗与触发前焦点；若专注期间在主舞台切往其它标签页，仅恢复各标签自身的伴随右舞台，绝不将旧标签的展开/最大化态泄漏到另一标签。

### 5.2.1 移动端单手底部导航栏（`<= 860px`）与偏好设置入口

- 登录并完成加载后，移动端（`<= 860px`）在 `main.helmx-main-stage` 底部显示紧凑纯图标 `<MobileBottomNav />`（`会话 · 标签页 · 新建 · 应用 · 设置`，通过 `aria-label` 与 `title` 保留完整语义）。
  - 从其他空间点击「会话」会打开最近使用的会话。在会话页面再次点击会打开完整侧栏抽屉。
  - 有插件通过 `ctx.ui.command({ create: true, … })` 提供全局创建命令时，点击「新建」会向上展开菜单，第一项为「新建会话」。没有可用的插件入口时，点击「新建」直接打开待命页。新会话在首发时落库。
  - 点击「标签页」打开任务视图，默认停在「已打开」范围。
  - 点击「应用」查看已启用的应用。点击「设置」访问 5 个系统中心、偏好设置、专注模式、全局搜索、全部快捷键和版本与更新。会话侧栏的「会话总览」可查看所有任务。
  - **手势与软键盘协同**：底部导航与侧栏左/右滑会话行均标注 `data-swipe-ignore="true"` 以避免触发侧栏抽屉的滑动手势；`useMobileKeyboardOpen` 监听 `visualViewport` 缩水与 `[data-helmx-keyboard-open="true"]`，同时以 `matchMedia` 监听 `(max-height: 450px)`，软键盘弹出时自动收起底栏并适配 `env(safe-area-inset-bottom)`。会话、标签页和应用分别显示未查看的会话、后台标签和应用状态。
  - **抽屉轨道不重复底栏**：底栏可见时，侧栏抽屉内的 Activity Rail 只保留底栏没有的入口（视图目录与用户固定的快捷视图，含插件侧栏入口与各自状态点）；会话 / 设置空间、全局搜索与工具菜单由底栏承担。底栏被软键盘、横屏短视口隐藏后，抽屉轨道恢复完整的搜索、三个空间与工具菜单，保证视图管理、目录、搜索与设置始终可达；抽屉宽度 `min(340px, 100vw - 24px)`，没有任何视图与固定项时精简轨道整体不渲染，列表占满抽屉宽度。
- 桌面 Activity Rail 底部只保留一个「更多工具」菜单（`<RailToolsMenu />`：全部快捷键、偏好设置、版本与更新），偏好面板与手机「设置」菜单共用 [偏好面板](../../packages/web/src/ui/AppearancePreferencesPanel.tsx) 并以同一触发器为锚点弹出。菜单项选中后先把焦点交还仍在挂载的触发器再挂载偏好弹层 / 对话框，使对话框关闭时回到触发器；移动端抽屉内打开命令面板 / 快捷键 / 版本与更新时先关闭抽屉、由汉堡按钮接住焦点再挂载对话框，关闭后焦点回到汉堡按钮。密度与字号通过 `usePersistedState`（`owner: 'host'`、`key: 'appearance'`、`tier: 'local'`）存储。主题、语言、后台通知沿用宿主偏好操作。「重置外观」仅恢复跟随系统的主题、标准密度和标准字号。
- **状态点不重复**：用户固定视图已在侧栏可见的「快捷栏视图」分区带徽标列出时，轨道同项图标不再重复画状态点（侧栏折叠时仍由轨道点提示）；会话 / 视图空间聚合点沿用「目录展开即隐藏」规则，跨层提示（汉堡按钮、`<WorkspaceActivityButton />`、连接横幅）各自保留。

### 5.3 `WorkspaceScene` 双层持久化与目录裁剪

`WorkspaceSceneSnapshot`（`owner: 'host'`、`key: 'workspace-scene'`，上限 128 KiB，带严格 Schema 校验与原型污染防护）通过 `UiStateStore` 统一持久化 `activeKey`、`tabs`（含 `targetToken`、`preview` 与伴随 `right` 舞台）、`mru` 与 `recentlyClosed`：

| 存储层 | 写入内容 | 生命周期与读取优先级 |
| :--- | :--- | :--- |
| **`sessionStorage`**（当前浏览器标签页精确场景） | 当前窗口完整实时场景（含斜体 `preview: true` 预览标签与打开中的 `agent:*` 待命标签） | 随当前浏览器标签页存活；F5 刷新优先读取，实现原样还原且多浏览器标签页互不踩踏 |
| **`localStorage`**（冷启动基线） | 已固定且可持久化标签（`c/<id>`、`overview`、`screen:*`、`settings:*`）、各自伴随右侧舞台与 `recentlyClosed` | 跨浏览器会话保留；仅在 `sessionStorage` 无有效快照（新开浏览器标签页冷启动）时回落读取 |

目录变更时由 Store 自动执行级联裁剪：
- **会话删除**：从所有工作区标签、各标签的伴随右侧舞台与 `recentlyClosed` 中移除目标会话，并调用 `store.uiState.evictScope('conv:<id>')` 清除全部会话级客户端状态；
- **插件停用**：同步裁剪该插件贡献的 `screen` 与 `workbench`（`plugin:<id>/...`）帧，防止残留失效标签。

### 5.4 通用客户端 UI 状态基座（`@helmx/ui` `UiStateStore` / `usePersistedState`）

宿主与插件的浏览器端 UI 状态统一收敛到 `@helmx/ui` 提供的 `UiStateStore`（[ui-state-model.ts](../../packages/ui/src/ui-state-model.ts)）与 `usePersistedState`（[ui-state-context.ts](../../packages/ui/src/ui-state-context.ts)），键前缀固定为 `helmx:state:v1:`，**禁止业务组件或插件直接散写裸 `window.localStorage` / `window.sessionStorage`**：

- **根注入与插件单向命名空间锁**：`HelmxExternalStore` 持有唯一 `uiState: UiStateStore`（测试可注入内存隔离实例），由 [HelmxStoreProvider.tsx](../../packages/web/src/lib/HelmxStoreProvider.tsx) 通过 `<UiStateProvider store={store.uiState}>` 注入；[PluginClientLoader.tsx](../../packages/web/src/ui/PluginClientLoader.tsx) 将插件组件包裹在 `<UiStateScope owner="plugin:<pluginId>" lockOwner>` 中，`lockOwner` 为单向锁，插件无法覆盖或伪造 `owner`，仅可向下细分 `scopeKey`。
- **三档存储策略（`UiStateTier`）**：`'session'`（仅当前标签页 `sessionStorage`，适用于搜索词、树展开态、单窗口工作台选中项等）、`'local'`（默认，跨标签页 `localStorage`，适用于筛选偏好、分组折叠、持久视图配置等）与 `'hybrid'`（双写双层、读取优先 `sessionStorage` 缺失回落 `localStorage`，用于多标签独立演进且新标签需继承基线的场景，如 `WorkspaceScene`）。
- **防僵尸清理、有界配额与卸载刷盘**：`debounceMs` 防抖写入配合 `pagehide` / `visibilitychange(hidden)` 自动 `flushAll()`；调用 `clear()` 会**同步取消待落盘定时器并立即删除存储键**（确保主动清空或重置后立刻刷新不复活旧值）。单条默认上限 32 KiB UTF-8（超限仅保留内存态并清除磁盘旧副本），按 `(owner, key)` 维度执行 `maxScopes`（默认 30）LRU 淘汰。
- **登出与删会话全量回收**：用户登出（`logout` / `prepareLogoutHistoryReset`）调用 `store.uiState.clearAll()` 清除全部宿主与插件客户端 UI 状态；会话删除调用 `store.uiState.evictScope('conv:<id>')` 同步回收该会话下全部按 `conv:<id>` 登记的宿主与插件视图状态。

---

### 分屏组与任务窗口

- `#/group/<id>` 对应 `group:<id>` 标签。`WorkspaceScene` 保存成员、顺序、布局、比例、焦点和放大状态。组内只放具体页面，工作台必须绑定来源会话。组内打开分屏会添加或定位窗格。进入组时暂存锁定的右屏，离开时恢复。找不到本地组时提示用户。
- `PageFrame` 在标签页、可见窗格和悬浮窗之间移动同一个编辑器。`paneObjectKey` 决定页面身份，`paneId` 确定命令目标。修改页面参数只更新该位置。文档改名时同步替换组成员、浮窗和编辑器键。关闭时按现存引用检查草稿和关闭回调。
- `visiblePaneConversationIds` 决定哪些会话需要实时更新。`readingPaneTarget` 单独决定当前阅读对象。显示其他并排任务与任务视图里的只读摘要不会自动清掉它们的未读标记。
- 任务视图点击卡片经 [task-locations.ts](../../packages/web/src/shell/task-locations.ts) `locateTask` 复用已有实例：目标已有悬浮窗时恢复 / 激活它（专注模式下先退出专注），否则依次尝试调用方指定的标签、当前激活分屏组内的同目标窗格（聚焦窗格并取消右侧放大）、右侧舞台同目标帧、与目标同名的工作区标签、任一分屏组内的窗格，都没有才按目标类型新打开（工作台面板进右舞台，文件 / 产物以固定预览打开，其余固定为新标签）；会话卡片的摘要尾部经 `useTaskPreviewTail` 共享请求，不写入窗格详情缓存。
- 窗格菜单「移到独立标签页」（`moveSplitPaneToTab`）只对可驻留主屏的目标开放（会话 / 插件页面 / 总览 / 待命页 / 设置，`workbench` / `file` / `artifact` 伴随帧不开放）：在同一批次内把目标以 `pinned` 标签打开（已有同目标标签则直接激活）并移交同一个编辑器实例，未保存草稿原样保留；组内只剩该窗格时直接以新标签替换组标签，空组不进入最近关闭列表。
- 悬浮窗位置、尺寸和底栏状态属于当前页面运行期。它们不写入组链接。桌面同时只显示一个悬浮窗，打开另一个时原窗口自动最小化。专注模式隐藏浮窗，窄屏与移动端不提供悬浮窗，分屏组切换为单窗格浏览。

## 6. 全局导航快捷键体系

[use-global-shortcuts.ts](../../packages/web/src/lib/use-global-shortcuts.ts) 与 [shortcuts-model.ts](../../packages/web/src/shell/shortcuts-model.ts) 集中维护宿主单源快捷键，并与协议层 [shortcut.ts](../../packages/protocol/src/shortcut.ts) 的 `RESERVED_PLUGIN_COMMAND_SHORTCUTS`（`Mod+K`、`Mod+/`、`Mod+J`、`Mod+I`、`Mod+B`、`Mod+G`、`Mod+Shift+O`、`Ctrl+;`、`Ctrl+L`、`Ctrl+O`）严格对齐：

- **严格平台 `Mod` 语义（`isModModifier`）**：Apple 平台仅匹配 `Cmd`（`metaKey && !ctrlKey`），Linux/Windows 仅匹配 `Ctrl`（`ctrlKey && !metaKey`）——绝不劫持 macOS 下的 POSIX `Ctrl+<key>` 终端/编辑和弦；输入法组合期（IME `isComposing`）自动抑制快捷键触发，系统保留按键在插件注册阶段由内核提前拒绝冲突；
- **全局导航与视图控制和弦**：
  - **`F6` / `Shift+F6`（顶层焦点区域循环 & 终端逃生舱）**：按确定性可见区域序（`sidebar` -> `primary` -> `split` -> `docked` -> `minimized-bar`）正/反向切换焦点并同步更新 `focusedPanel`，切换至区域时会短暂触发 `data-helmx-region-ping="true"` 视觉描边反馈以便定位当前所在区域；`builtin:terminal` 在 xterm 键盘钩子中对裸 `F6`/`Shift+F6`（以及 macOS `Cmd+*` 和跨平台 `Alt+W`/`Alt+↑/↓`/`Alt+[/]`/`Alt+Shift+T`/`Alt+Shift+F` 宿主导航和弦）显式返回 `false` 放行，确保焦点进入 PTY 终端后始终存在无鼠标逃生路径；
  - **`Alt+Shift+F`（专注模式开关）**：隐藏侧栏、标签栏、停靠窗与移动端底栏并无损折叠右舞台，支持再按 `Alt+Shift+F`、顶栏退出按钮或非输入/无拦截场景下按 `Esc` 恢复；
  - **`Alt+Shift+A`（任务视图开关）**：已打开时再按即收起；其他瞬态弹窗或对话框打开时不抢占（右侧舞台覆盖层与 `<TabSwitcherDialog>` 不算拦截）；先向当前聚焦面板派发可取消的 `helmx:shortcut`（`action: 'toggle-activity'`），被认领则交给面板，未被认领时打开 `<ActiveModal kind="task-view">`（专注模式与右舞台放大态下同样生效；命令面板内则切入 `activity` Scope，已在该 Scope 时关闭面板；面板命令 `builtin:open-activity` 走同一派发链）；
  - **`Alt+[` / `Alt+]`（同舞台前后标签切换）**：按当前聚焦面板（`primary` 主工作区标签条或 `split` 右侧舞台标签条）循环切换相邻标签；
  - **`Alt+W` / `Alt+Shift+T`（关闭 / 恢复最近关闭标签）**：`Alt+W` 关闭当前聚焦主标签或右侧分屏标签（避开浏览器 `Mod+W`，兼顾 macOS `Option+W` 物理键码 `KeyW`）；`Alt+Shift+T` 恢复最近关闭的工作区标签（`recentlyClosed`）；
  - **`Alt+↑` / `Alt+↓`（工作集相邻会话扫读）**：按侧栏工作集显示顺序切换上一条 / 下一条会话（`SidebarConversationList` 经 `store.setSidebarWorkingSet` 发布可见根会话顺序，`resolveAdjacentConversationId` 纯函数解析、不回绕；未打开的目标会话以单槽 `preview` 打开避免扫读爆标签），导航后把焦点交回目标会话输入框；
  - **裸 `/`（当前面板工具栏检索聚焦）**：焦点不在可编辑控件且无打开浮层时，依次命中：当前聚焦面板内 `<ScreenToolbar>` 的可见 `<SearchBox>` 输入框 → 本栏折叠搜索的切换按钮（`.screen-toolbar [data-search-toggle]:not([disabled])`，点击展开并聚焦，不借用另一栏）→ 可见侧栏过滤输入框或筛选切换按钮；
  - **`Mod+G`（大纲浮层切换）**：只对当前聚焦面板生效——宿主向激活面板**单次**派发可取消的 `helmx:shortcut`（`action: 'toggle-outline'`，窄屏覆盖层固定派发给 `split`），由该面板内挂载且可见的大纲认领（会话大纲、Markdown 文件/制品预览大纲与经 `usePanelShortcut` 配合 `[data-helmx-outline-popover="true"]` 的插件视图共用同一认领契约：处理后 `preventDefault`，已被认领的事件其他消费者跳过），宿主仅在认领后消费原始按键；无大纲的面板（如工作台）不跨面板回退、不劫持浏览器快捷键；会话大纲在窄容器（`<= 680px`）下把顶栏触发器收进 `···` 菜单（无内容时顶栏与菜单都不占位），浮层改锚定该菜单按钮，`Mod+G` 仍经其可见性认领，`Esc`/快捷键关闭后焦点回到菜单按钮，而指针点选外部控件（如输入框）关闭时不抢回焦点；大纲里的单笔工具失败只投影为左侧 `--err` 的 `×`（读屏播报「失败」），标题与耗时保持中性、整行不染红，回合级失败仍由助手行的状态徽标表达；
  - **`Mod+K` / `Mod+/` / `Mod+B` / `Mod+J` / `Mod+I` / `Mod+Shift+O` / `Ctrl+L` / `Ctrl+;` / `Ctrl+O`**：分别对应命令面板、快捷键总览、折叠侧栏、展开/收起右侧舞台（右舞台为空且主屏为会话时默认打开工作台，非会话页打开分屏模式命令面板 `splitMode: true`）、聚焦输入框（先向当前聚焦的 `screen` / `workbench` 面板派发可取消的 `focus-composer` 事件以允许终端等交互式画布认领焦点，未被认领时回落至当前会话/待命页对话框；Linux/Windows 终端已聚焦时原始 `Ctrl+I` 仍由 xterm 直达 PTY）、新建话题/待命页切角色、模型切换器、输入框 `+` 菜单与过程分组折叠。
- **统一 `Escape` 分层退出栈**：自顶向下按确定优先级消费，任一层命中即停止向下泄漏——① IME 组合态 / 已被子组件 `defaultPrevented` / 已打开模态与弹层（`hasAnyOpenOverlay`）/ 顶栏行内重命名输入（`isInlineInputEscapeTarget`）与非模态侧边停靠检视窗（`isDockedWindowEscapeTarget`）仅清空 `Esc × 2` 预备态而不穿透；② 右侧舞台放大态（`rightMaximized`，且焦点不在右侧可编辑控件内）优先还原分屏；③ 焦点在右侧分屏工作台或斜体预览标签（且非右侧可编辑控件）时关闭该右侧标签；④ 当前聚焦面板为运行中/阻塞/压缩中的会话时触发 `Esc × 2` 两次确认中止；⑤ 主舞台聚焦但右侧存在斜体预览标签（且非右侧可编辑控件）时关闭该预览标签；⑥ 处于专注模式（`focusMode`）且焦点不在可编辑控件、当前无对话弹出时退出专注模式。
- **作用域化插件命令（`CommandSpec`）与 `ShortcutsModal` 当前视图投影**：
  - 插件通过 `ctx.ui.command({ id, title, shortcut, screenIds?, surfaces?, target?: 'command:<id>' | ... })` 声明快捷键：声明非空 `screenIds` 时允许页面作用域裸单键（如 `N`），仅当激活面板停留在所属插件的对应 Screen 且焦点不在可编辑控件/浮层内时触发；`target: 'command:<id>'` 声明纯前端命令路由，宿主触发快捷键或 Omnibox 执行时统一派发 `helmx:shortcut`（`action: 'run-plugin-command'`, `panel`, `pluginId`, `commandId`），客户端通过 `@helmx/plugin-client` 的 `usePluginCommand(commandId, handler, { enabled?, containerRef? })` 消费（自动门控 `useScreenTabHost().active` 与 `[data-helmx-panel]` 面板归属，确保 `<Activity mode="hidden">` 后台页签与另一分栏永不误触发）；
  - [ShortcutsModal.tsx](../../packages/web/src/modals/ShortcutsModal.tsx) 消费 `buildShortcutCatalog({ pluginCommands, composerCompleters, activeTarget, locale })` 单一真源，按当前激活目标自动投影 **`current-view`（当前视图，聚合匹配 `screenIds` 的插件快捷键）** 以及 `navigation` / `conversation` / `composer` / `lists` 五组目录，零插件 ID 硬编码。

### 6.1 全键盘操作契约

在会话侧栏的筛选框按 `↓` 可聚焦第一条可见会话。输入关键词后按 `Enter` 可打开会话总览，并保留搜索词和分组方式。批量管理期间禁用此回车操作。按 `Esc` 先清空筛选词，再按一次收起筛选框。输入法组词期间由输入法处理这些按键。

侧栏会话列表的分组 / 定位当前 / 批量管理收在列表标题的单个 `···`「管理会话列表」菜单（`data-group-by-option` / `data-sidebar-action` 保留可测；筛选仍是直达图标，定位后焦点落目标行，无法定位时交还触发器）。空闲行默认单行（`.sidebar-overview-item-single`），仅在多角色未按角色分组、远程节点、等待 / 异常或有实时进展时显示第二行，本机节点与可推导的角色名不再显示。会话总览工具栏默认单行 = 状态分段 + 「筛选」Popover（项目 / 角色 / 节点 / 来源，按「全部已知卡片该维度 ≥ 2 个取值」判定有效，深链带入的无效果维度仍保留控件）+ `···` 视图菜单（分组 + 批量）+ 搜索；已生效条件用 `<ToggleChip>` 展示并可单独或一键清除（仍写回 `sp.*`，无第二套状态）；容器 `<= 680px` 搜索按需展开（`data-search-open`，空词 `Esc` 收起后按「搜索图标 → 筛选入口 → 视图菜单」回焦到第一个真正获得焦点的入口）。总览顶栏 `NewTopicButton` 与可见的同义直达入口去重：单角色时标签栏 `+` / 底栏「新建」即同义，桌面主屏非专注模式与移动端底栏可见时都隐藏（侧栏收起也隐藏）；多角色时只有侧栏会话列表的「新话题」同样可选角色，故仅在桌面侧栏展开（含 `.sidebar-new-topic-btn`）时隐藏，侧栏收起或移动端底栏可见时保留选角色入口；分屏、专注模式与底栏隐藏时一律保留。

- **列表与网格单停靠点漫游**：`@helmx/ui` `useArrowItemNavigation({ itemSelector, rowSelector, rowActionSelector, orientation: 'vertical' | 'grid', roving })` 用方向键在真实可聚焦项间移动焦点；`roving: true` 时容器只保留一个 Tab 停靠点（WAI-ARIA composite：初值取 `aria-current="page"` 项，之后跟随焦点）。`<List>` 与 `<CardGrid>` 默认启用 `keyboardNav = true` 单停靠点漫游，`→` 步入行尾/卡片操作区（`tabIndex=-1`）、`←` 返回主触发器；侧栏三个空间（会话工作集 / 视图 / 设置）与会话总览卡片网格同样遵循该契约；带修饰键的事件（含 `Alt+↑/↓`）一律不拦截。
- **弹层焦点归还**：Radix ≥ 1.3 的模态关闭只回焦 `DialogTrigger`，Helmx 的路由弹窗没有 `DialogTrigger`；`DialogContent` / `ModalDialog` 统一经 `useDialogFocusReturn` 记录打开前的焦点元素并在关闭时归还（消费方 `onCloseAutoFocus` 调 `preventDefault` 可接管）。
- **详情弹窗首焦点与快捷提交**。`ModalDialog` 默认聚焦容器并播报标题。表单传 `initialFocus="first-field"` 聚焦正文的首个可用字段。`onSubmit` 处理 `Mod+Enter`，调用方复用保存按钮的校验和在途保护。`Esc` 与快捷提交均避开 IME 组合输入。
- **跳转链接、可滚动区与缩放画布**：`App` 首个 Tab 停靠点是「跳到主内容」（聚焦 `<main tabIndex=-1>`）；长滚动阅读容器（`.timeline-scroll`、`.workbench-body`、`.preview-modal-body`、`.skill-reader-scroll`）与 `<ZoomPanStage>` 均为 `tabIndex={0}` + `role="region"` 停靠点，聚焦后分别支持 `PageUp`/`PageDown` 翻页与四向方向键平移。
