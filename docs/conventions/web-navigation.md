# Web 导航与状态路由规范

> **读者、解决的问题与核心速览**
> - **适用读者**：Web 前端开发者、状态管理维护者与开发独立 Screen 或右侧工作台的插件作者。
> - **解决的问题**。让主标签、工作台和临时详情共享一套导航规则，保持地址栏 Hash、浏览历史和工作区场景同步。
> - **核心速览**：
>   - **唯一 Hash 真相源**：所有导航态收口于 [url-hash-model.ts](../../packages/web/src/lib/url-hash-model.ts) 与 Store；禁止平行路由或直调 `window.history.*`。
>   - **待命首发落库 + `sp.*` / `ssp.*` 参数隔离**：新建会话先进入 `#/a/<profileId>` 待命页，首次发送时创建会话，提交成功后切换为 `#/c/<id>`；主内容与工作台参数分别隔离在 `sp.*` 与 `ssp.*` 命名空间。
>   - **主标签、工作台与临时详情**。`ScreenSpec.workspaceTabs` 将文档子路由展开为平级标签。工作台在宽屏与主内容并排，在窄屏覆盖主内容。临时详情在桌面居中，在手机上使用底部弹层。
>   - **工作台归属**。每个主标签记住自己的工作台。锁定后，工作台跟随来源主标签，解锁后恢复当前主标签的工作台。`WorkspaceScene` 以 `sessionStorage` 保存当前窗口场景，以 `localStorage` 保存冷启动基线。

---

## 1. 唯一 Hash 路由真源

**对象入口与设置导航**。点击对象默认进入日常工作界面，直接提供设置入口。桌面、移动端和工作台共用同一个对象设置目标，保留来源窗格。上下文快捷入口可带分区参数，在同一设置页展开并定位到目标，避免相邻按钮打开完全相同的内容。分区定位沿用当前标签和草稿，一次性定位完成后用 `setParams` 替换当前历史记录。新增菜单、标签或页面前，先按 [helmx-ui §4](../../.helmx/skills/helmx-ui/SKILL.md#organizing-settings-and-management) 判断任务能否在原处完成。

Web 前端采用基于 `location.hash` 的单轨导航架构，全部解析、归一化、序列化与历史操作集中在 [url-hash-model.ts](../../packages/web/src/lib/url-hash-model.ts)、[HelmxStoreProvider.tsx](../../packages/web/src/lib/HelmxStoreProvider.tsx) 与 `nav-actions.ts`：

- 目标路径语法（`c/`、`a/`、`overview`、`views/`、`settings/<center>[/<sub>]`）的解析与序列化只有一份实现——叶子模块 [target-path-model.ts](../../packages/web/src/lib/target-path-model.ts)；地址栏 Hash、`right=` 帧、`WorkspaceScene` 令牌与声明式导航目标字符串（`resolveTargetString` 的 `plugins:core/<owner>`、`profiles:templates/<id>`、`models:<providerId>/defaults` 等，仅把 `<center>:` 前缀映射为 `settings/<center>/`）全部复用它，禁止再写第二套中心子路径解析；

- 任意页面跳转、分屏切换、打开或关闭路由弹窗均必须通过 Store 导航动作完成，**严禁在组件内直接调用 `window.history.pushState` / `replaceState` 或维护第二套本地路由状态**；

- **会话条目锚点 `conversation:<id>?entry=<entryId>`（`#/c/<id>?entry=<entryId>`，分屏帧 `right=c/<id>?entry=<id>`）**：声明式导航目标与地址栏 Hash 单向同源（协议 `parseNavigationTarget` 严格校验：`entry` 为唯一查询键且必须是正安全整数，其他键 / 重复键 / `0` / 负数 / 小数整体拒绝；URL 层对畸形锚点仅丢弃锚点并把 Hash 纠正为 `#/c/<id>`）。位置被应用时（刷新冷启动、`openTarget`、前进 / 后退与外部 URL）一次性折算为既有 `nav.highlightedEntry` 时间线滚动高亮（`openTarget` 的 `highlightEntryId` 只是同一锚点的便捷写法，同样落入可分享 Hash）；锚点留在 live target 使地址栏可复制分享，5 秒高亮消退不改写 Hash；锚点不进入标签身份（`targetByKey` / `WorkspaceScene` 令牌 / 记忆的右侧舞台均剥离），切回标签不重放已消费的高亮，常规 `conversation:<id>` 导航照常清除锚点；同会话仅换锚点按 `replace` 原地更新不压历史栈；
- 纯解析层对不可识别的非法 Hash 统一回落到 **`#/settings/profiles`**；裸根入口 `#/`（无显式主目标、无 `?right=` 与 `?modal=`）标记 `needsHomeLanding`，待认证、目录与 SSE 就绪后由 `performHomeLanding` 优先按 `WorkspaceScene` 快照还原上次激活场景（跳过已归档或已删除会话），无可恢复场景时，移动端（`<= 860px`）进入全局会话总览，桌面端使用会话空间默认目标。

---

## 2. 分层 URL Hash 模型与查询参数隔离

### 2.1 主视图路由树（`primaryTarget`）

| Hash 路径形态 | 目标视图说明 | 支持的专用路径段 / 查询参数 |
| :--- | :--- | :--- |
| `#/assistant` | 我的助手 | 无可恢复场景时的快捷入口。打开个人空间（ID 为 `personal`，通过摘要 `inDefaultGroup` 判断）中最近更新且未归档的 `@assistant` 顶层人类会话，时间相同时选 ID 较大者。没有候选时进入个人空间待命页。已有会话复用 `#/c/<id>` 的标签、草稿和工作台。置顶只影响列表位置。 |
| `#/c/<id>` | 已落库会话 | `?entry=<entryId>` 定位时间线条目（严格正整数）。工作区只保存会话路径 `c/<id>`。 |
| `#/a/<profileId>` 或 `#/a/<profileId>/scope/<pluginId>/<id>` | Agent 新建待命页 | `?draft=<draftId>&node=<nodeId>&cwd=<dir>`。`draft` 在本窗口精确选择草稿，省略时按上下文匹配。 |
| `#/overview` | 多智能体任务总览 | `sp.*` 筛选条件参数 |
| `#/settings/profiles[/<profileId>]` | Profile 管理中心（默认根路由） | 可选当前选中 Profile |
| `#/settings/models[/<providerId>\|/defaults\|/<providerId>/defaults]` | 模型管理中心 | **`defaults`** 为保留路径段，表示全局默认配置页签 |
| `#/settings/skills[/<skillId>]` | 技能中心 | **`?node=<nodeId>`**（仅节点作用域；缺省表示未指定特定远端节点） |
| `#/settings/nodes[/<nodeId>]` | 节点管理中心 | 可选当前选中节点 |
| `#/settings/plugins[/<pluginId>\|/core[/<coreOwner>[/<coreAction>]]]` | 插件与核心能力中心 | **`core`** 为保留路径段，指向微内核核心能力只读视图；该视图是降权的次级子页（工具栏「内核能力」按钮 / Omnibox 检索 / 深链 / 技能中心跳转进入，工具栏「返回插件列表」退出），不再与插件目录并列为顶层页签 |
| `#/views/<pluginId>/<screenId>` | 插件全屏页面 | `sp.*` 页面自有查询参数 |

### 2.2 工作台参数（`right=`）、`sp.*` / `ssp.*` 隔离与 URL/场景合并

1. **工作台当前标签（`?right=`）**。工作台的平级标签保存在 `rightStage: RightStageState`，默认上限为 12。仅剩未保存文档和当前标签时可暂时超出上限。`previewKey` 标识一个可复用的斜体预览标签，关闭标签后按最近使用顺序（`mru`）选择下一个。展开时 `?right=` 只记录当前标签，收起时从 URL 移除该参数并保留全部工作台标签。[url-hash-model.ts](../../packages/web/src/lib/url-hash-model.ts) 与 `WorkspaceScene` 共用编解码规则，支持以下五类令牌。
   - **会话帧（`c/<id>`）**：右侧直接展示对应会话正文与时间线（如子代理或对照会话），不再额外挂载二级表面页签条或嵌套抽屉；
   - **工作台面板帧（`wb[@<convId>]/<tab>`）**：扁平化为独立标签页 `wb:<convId|primary>:<tab>` 直接渲染工作台面板正文；非主会话作用域的工作台标签自动前缀 `#<id> ·` 以便区分上下文；
   - **工作区文件预览帧（`file@<convId>?path=<path>[&line=<start>[-<end>]]`）**。工作台内打开文件复用斜体预览标签。显式分屏会固定标签。
   - **产物预览帧（`artifact/<artifactId>[?conv=<convId>]`）**。与文件采用相同的预览和固定方式。窄屏仍使用工作台标签，由覆盖层显示。
   - **目标视图帧（`<target>`）**：在右侧打开任意主视图路由目标（如 `overview`、`views/<pluginId>/<screenId>`、`a/<profileId>`、`settings/...`；若携带草稿 env 参数或 `ssp.*` 参数则随令牌一并编码）。每个屏幕帧都以自身 target 作为 `ScreenHost targetOverride` 挂载：同屏并存的两个文档标签（如两篇笔记）各自读取自己的 `params`，只有当前激活且展开的帧拥有 `ssp.*` 写入权，后台 / 收起 / 已淘汰的隐藏实例绝不把参数写进当前激活帧；未被保活挂载的文档帧仍按 `ScreenSpec.workspaceTabs.titleParam` 显示文档标题与 `itemIcon`，不会退化为页面名。
2. **`sp.<k>=<v>` 与 `ssp.<k>=<v>` 严格隔离**：
   - `sp.*` 仅绑定到**主视图（`primaryTarget`）**的 `screen` 或 `overview`；
   - `ssp.*` 仅绑定到**工作台（`rightStage`）**当前激活的 `screen` 或 `overview`；
   - 即使左右两侧同时打开同一个插件页面 `#/views/<pluginId>/<screenId>`，两者查询状态也互不覆盖、各自保真。
3. **参数顺序锁定**：`formatLocationHash` 固定按 `primary env -> sp.* -> right -> ssp.* -> modal` 输出查询键。
4. **URL 与 `WorkspaceScene` 刷新合并及裸 `#/` 冷启动还原**：
   - **显式 URL 刷新**。地址栏 `primaryTarget` 确定当前主标签。场景恢复各标签的 `target`、页面参数和各自的工作台。若有有效锁定，从来源主标签读取工作台。URL 携带 `?right=<frame>` 时合并并激活该标签，展开工作台。省略 `?right=` 时保留已存标签并收起工作台，按 `Mod+J` 可再次展开。
   - **裸 `#/` 冷启动**。认证、目录与 SSE 就绪后，优先恢复 `activeKey` 指向的有效目标，跳过已归档或已删除会话。宽屏按场景恢复工作台的展开状态，窄屏保持收起。无有效场景时，移动端（`<= 860px`）进入全局会话总览，桌面端使用会话空间默认目标。显式深链优先于冷启动恢复。
   - **浏览器前进与后退**。进入不带 `?right=` 的地址时只收起工作台。用户通过标签关闭按钮或菜单明确关闭时才移除相应标签。

### 2.3 弹窗的路由归属

弹窗按打开状态的来源划分。视觉规格见 [Web 前端规范](./web-frontend.md)。

| 分类 | 具体组件 | 是否写入 Hash | 关闭与回退行为 |
| :--- | :--- | :--- | :--- |
| **可分享深链弹窗** | `PreviewShell` (`modal=artifact`、`modal=file`)、`SkillPreviewModal` (`modal=skill`) | **写入 Hash**（携带 `id`/`conv`/`path`/`line`；`skill` 仅写 `id` 与可选 `conv`） | 推入历史记录；关闭或浏览器后退时对称关闭弹窗并回到原页面。 |
| **页面详情弹窗** | 设置中心详情与创建表单，插件 Screen 详情与创建表单 | 设置子路径或 `sp.*` / `ssp.*` | 从列表首次打开时推入历史。插件详情切换对象时替换参数，关闭时清除详情参数。浏览器后退可返回原列表。 |
| **瞬态 `ActiveModal`** | `OmniboxModal` (`command-palette`)、`ShortcutsModal` (`shortcuts`)、`HubChangelogModal` (`hub-changelog`) | 不写入 Hash | 由顶层 `ActiveModal` 管理；刷新不保留，`Esc` 关闭。 |
| **组件局部 `<ModalDialog>`** | `DirectoryPickerModal`、`ImageLightboxModal` | 不写入 Hash | 归属所属业务组件内部开关状态，不进入导航路由树。 |

---

**临时详情**。阅读预览可在原位全屏与还原。移动端还可快速收起和恢复，保留阅读位置。通用弹窗不提供转入工作台的操作。

**会话引用**。普通点击回答中的会话链接、消息或输入框里的会话引用、关联卡片正文、会话总览卡片和子代理任务行时，就地预览完整对话。桌面端使用居中弹窗，手机使用 `MobileSheet`。预览不写入 Hash，不改变主标签、工作台和已读状态。可在预览内追加消息、处理审批、全屏和还原，手机还可收起和恢复。在同一个弹层中打开关联会话并保留来源的阅读位置和草稿。同会话的 `entry` 原位定位，访问路径中已有的会话时回到该层。返回箭头、`Esc` 和浏览器支持的系统返回请求逐级回退，走到首层后，`Esc` 和系统返回关闭预览。菜单和确认框优先响应返回。关闭按钮、遮罩和下滑手势关闭整段预览并回到来源。收起、恢复和切换全屏保留访问路径。目标已在可见窗格显示或有正在编辑的工作区草稿时复用该窗格。目标已在另一段预览路径中时，恢复该预览并定位到目标层。

插件用 `useConversationPreview()(id, entryId)` 临时查看会话。需要在预览外使用特定打开方式时，可把回调传给 `useConversationPreview`。普通会话链接使用 `useConversationLink()`，在会话预览里沿当前路径打开，在工作区按布局选择窗格。显式指定标签、历史、替换目标或预填草稿时保留工作区语义。预览内的插件主动打开工作台、独立页面、分屏或新话题时，由宿主统一退出来源预览。预填被拒绝时保留原预览。预览里的「打开会话」进入主标签，「在工作台打开」固定到工作台，两者都带上原文定位。总览的结果和失败入口定位到对应条目。问题和审批入口选中对应的待处理请求。侧栏、显式对照和带修饰键的链接沿用各自导航规则。

**上下文引用**。输入框与消息气泡共用引用打开逻辑。引用提供方可通过 `REFERENCE_PREVIEW_SLOT` 提供内容，宿主按 `reference.provider` 精确选择启用的贡献，统一管理桌面弹窗、手机底部弹层和关闭回焦。预览保留会话、草稿和工作台。只有显式打开原页面或转到工作台时才执行对应导航。没有预览贡献的插件沿用声明的目标。

**文件和产物**。会话、输入框和全局搜索默认打开预览弹窗。工作台内打开文件时复用预览标签。文件与产物预览提供「在工作台打开」，文件链接的 `Shift+单击` 和全局搜索的 `Mod+Enter` 也可直接固定。弹窗与工作台共用 `DocumentTarget` 和 `PreviewShell`，`file` 与 `artifact` 的身份按 `rightStageFrameKey` 判断。跟随文档内链接和前进后退时，只替换阅读正文，保留前台弹窗及全屏状态。已收起的文档保留各自的实例。确认会话删除后清理对应的预览，目录暂未包含该会话时保留预览。新的打开请求会取消旧文件校验，返回结果还要核对来源窗格、会话和执行环境。关闭回到来源，转入工作台时跳过临时预览路径并传递阅读状态。HTML 预览离屏、被弹窗遮挡或隐藏时撤销脚本运行授权。工作台在内联和覆盖布局间移动前也要撤权，避免移动 iframe 导致脚本再次执行。恢复阅读时保持静态，需用户再次明确运行。

设置中心通过 `useCenterDialogNavigation` 读取当前面板目标，插件通过 `useScreenDialog` 读写所属 Screen 参数。调用方保留原有路径、参数和值，并为 URL 驱动的弹窗传 `closeWatcher={false}`。有未保存修改的 `ModalDialog` 传 `dirty`，提交中传 `closeDisabled`。浏览器后退时 `HelmxStoreProvider` 会保留编辑地址，未保存的弹窗沿用 Esc 的关闭和放弃确认流程。弹窗负责实现 `onClose` 中的确认。

## 3. 新建对话待命态（Agent Standby）与首发落库

```mermaid
flowchart LR
  Start["发起新对话 (Mod+Shift+O / 点击 Profile)"]
  Standby["选择或分配本地草稿 (#/a/<profileId>?draft=<draftId>)"]
  DraftEdit["本地调整草稿模型 / 目录 / 插件插槽状态 (未落库)"]
  FirstSend["发送首条有效消息"]
  Commit["创建会话，配置并上传附件，确认提交后替换原标签"]

  Start --> Standby --> DraftEdit --> FirstSend --> Commit
```

- 在会话侧栏点击「新话题」即可输入。输入框上方依次显示项目、角色和执行环境。桌面、手机和分栏共用一个 `+` 菜单（`Ctrl+;`）。「全部命令」与直接输入 `/` 共用命令、技能、模板、收藏、最近使用和固定项。前者单独搜索，开关和搜索不修改正文与选区。直接输入 `/` 或 `@` 仍在光标处补全。「提示模板」按选区插入，带变量的模板要求选区外正文为空，拒绝时保留原稿。模板选择器在空列表时也提供「管理提示模板」。长文自动显示展开按钮，短文也能按 `Mod+Shift+E` 展开。
- **新建会话的上下文**由 [startNewTopic](../../packages/web/src/shell/contextual-new-topic.ts) 解析。侧栏和总览沿用项目与角色筛选，标签栏 `+`、`Mod+Shift+O`、移动端底栏和命令面板跟随当前窗格。会话入口沿用角色及根会话的项目。没有项目上下文时进入个人空间。只有个人空间可选时省略项目选择器。角色按显式选择、项目默认、系统默认的顺序解析，环境按显式选择、项目默认工作区、系统默认环境的顺序解析。显式目标无效时提示改选，临时工作树只属于原会话。
- **显式选角与环境**可以使用侧栏、总览的「新话题」下拉按钮或待命页的角色选择器。空项目输入框与新话题的项目和角色相同时，优先聚焦当前窗格的现有编辑器，其次检查另一可见窗格，保留两栏页面和草稿。空项目的会话总览在编辑器外按 `Mod+Shift+O` 先聚焦，已聚焦时与待命页一样，优先打开项目选择器。只有个人空间时，多角色打开角色选择器，单角色聚焦输入框。`Ctrl+Shift+;` 直接切换角色。「更多会话操作」里的「新建话题 (/new)」与输入 `/new` 共用当前会话的上下文，在当前面板打开待命页。
- **会话对照**从主会话的更多菜单进入，复用全局搜索的会话范围。在选择目标时重新检查工作台锁定、布局和草稿。目标已有草稿时复用原窗格。原文链接携带 `entry`，窄屏或最大化面板遮挡主会话时无损折叠右侧。插件使用 `useConversationLink()`，不自行拼接右侧路由。
- **项目入口**按公开分组目录解析。项目名进入固定项目范围的会话总览。固定范围总览把分组目录的首个可用链接放在顶栏，其余链接放进列表工具栏菜单。项目总览顶栏直达项目设置。列表菜单的「移入会话」与会话菜单「移动到其他项目」共用移动确认，显示来源、目标和历史检索范围变化。项目插件页面的 `projectId` 打开单页项目设置，`section=memory` 展开并定位到项目记忆，`dialog` 和 `q` 分别标记当前弹窗与历史搜索。侧栏会话在主区域打开，右侧总览和时间线中的显式跳转在允许对照时经 `openSplitScreen` 打开，保留原文定位 `entry`。
- **项目页直接输入**通过 `@helmx/plugin-client` 的 `<GroupComposer groupId={id} />` 嵌入待命编辑器，由宿主按提供方公开目录校验归属。相同项目、角色与环境复用同一份待命草稿，跨面板也只允许一个可见编辑器。创建时提交项目范围和所选工作区。首发只校验预期归属。归属已变时保留草稿并提示核对，成功后打开会话并保留项目页的返回路径。
- **待命草稿复用**。同角色、项目和执行环境的新话题回到已有草稿。主标签 `agent:draft:<draftId>` 和工作台 `a:draft:<draftId>` 引用同一份内容。改角色、环境、模型或移动窗格保留 ID。项目页输入框与「新话题」共用待命编辑器和默认值解析逻辑，项目页预选当前项目。切换项目时使用目标项目的默认角色和默认工作区，未设置时使用系统默认值，并复用匹配的草稿。同项目切换工作区保留当前角色。「带到其他项目」要先复核范围、引用及附件。切换角色、环境或携带内容时，目标已有草稿则提示并保留双方内容。会话模型、档位和模板预设按首发实际节点和目录检查冲突，临时模型不改变执行环境。模型目录更新后多份已有输入指向同一环境时，按草稿 ID 继续编辑，缺少明确目标的预填会被拒绝。
- **本地恢复**。正式会话继续使用 `conv:<id>`。待命草稿按 `standby:<draftId>` 使用同一套会话级 `UiStateStore` 配额和敏感信息检查。正文超过 16,000 个字符或记录超过存储上限时只保留内存版本。未上传的本地文件、模板编辑状态、插件私有数据和受保护的输入无法保证刷新恢复，存在这些内容时请求浏览器提示离开。标签摘要只在展示时提取，布局不保存正文。
- 插件通过 `openAgentStandby(profileId, { draftScope, references, appendText })` 指定分组、引用和待命页预填内容。默认合并引用并追加正文。传入 `onlyIfEmpty: true` 后，目标已有草稿、附件、模板、插件元数据、自定义环境或正在首发时保留原稿，并提示未插入新内容。预填建议在用户修改正文或引用后才写入会话存储，避免挤掉其他草稿。首次发送时宿主随正文一并提交引用。传入 `dialogTitle` 时，宿主打开独立的提问弹窗，切换项目仅调整弹窗内的草稿。发送成功后原地预览正式会话，关闭后保留原页面和分栏。弹窗草稿不写入 Hash。
- **待命页首发**。打开页面只准备本地草稿。首次发送时创建会话，配置思考等级、上传附件，再提交首条消息。中途失败保留会话与已上传的附件。成功后按草稿 ID 原地替换主标签、工作台或最近关闭记录，可见地址使用 `replace`。后台结算保留当前焦点。其他窗口的会话创建事件不会替换本地草稿。
- **与已落库会话能力对齐**：待命页完整挂载插件斜杠命令、快捷键触发、`COMPOSER_SCOPE_SLOT`、`COMPOSER_STATUS_SLOT`、`COMPOSER_TOOLBAR_SLOT` 与 `COMPOSER_MENU_SLOT`，支持通过 `DirectoryPickerModal` 选择远端节点工作目录并在首发瞬间同步生效。

---

插件通过 `openScreen`、`openSplitScreen` 或 `useConversationLink()` 打开请求来源会话时，可以在第二个参数传 `{ askId }`。宿主核对请求仍属于该会话且待处理，选中对应的 AskDock 卡片一次。请求标识只用于这次定位，不进入 Hash 或浏览历史。用户在卡片里选择并提交答复。

## 4. 历史栈策略（Push vs Replace）与对称返回

| 导航动作 | 历史栈策略 | 设计原因 |
| :--- | :--- | :--- |
| 切换主目标（不同会话、不同设置中心、插件 `#/views/...` 页面） | **`push`** | 构成清晰的用户路径，支持自然前进后退。 |
| 打开/切换可分享深链弹窗（`modal=artifact` / `modal=file` / `modal=skill`）或分屏 | **`push`** | 保障浏览深链后后退能精确返回关闭前视角。 |
| 更新同页面筛选参数（`sp.*` / `ssp.*`）、更新草稿环境 | **`replace`** | 避免微调筛选或目录选择把历史栈填满无意义步骤。 |
| 待命页首发落库切入 `#/c/<id>`、非法 Hash 纠正 | **`replace`** | 消除无效中间态与死链回退。 |

---

## 5. 主标签、工作台与 `WorkspaceScene` 双层持久化

[App.tsx](../../packages/web/src/App.tsx) 只展示一个工作台。[right-stage-model.ts](../../packages/web/src/lib/right-stage-model.ts) 管理工作台标签，[RightStageShell.tsx](../../packages/web/src/conversation/RightStageShell.tsx) 负责响应式布局，[workspace-scene-model.ts](../../packages/web/src/lib/workspace-scene-model.ts) 负责场景读写。

### 5.1 主标签、多文档、阅读位置与活动

[目标模型](../../packages/web/src/lib/target-path-model.ts)区分内容、标签和位置。`workspaceContentKey` 标识编辑对象，`targetToWorkspaceTabKey` 给出它在指定标签栏里的键。会话按 `conversationId`、独立草稿按 `draftId`、插件文档按声明的键参数识别。非文档页面可以在两栏分别查看不同的路由参数。`locateWorkspaceContent` 按内容查找主区和当前工作台中的位置。文件地址保留会话和路径，预取、加载与阅读恢复还要核对节点、工作目录和角色。验证文件期间执行环境发生变化时会提示重新打开。

两栏共用 `@helmx/ui` 的标签操作。`openTab` 的 `replaceKey` 指定要原位替换的标签，传 `null` 保留其他类别的预览，省略时使用首个预览槽。`pruneTabs` 支持 `fallbackActiveKey`。主区默认选择相邻标签，工作台优先恢复最近访问的标签。批量关闭时，主标签可并行询问，工作台逐项询问并在首次拒绝时停止。异步确认只对原归属下仍在的编辑实例生效。插件通过 `replaceTarget` 替换不同内容时，两栏都会调用来源页面的 `onBeforeTabClose('replace')`。普通关闭不传原因。插件已完成重命名并能保留编辑状态时，可以直接允许替换。守卫否决、询问期间又有编辑、原标签关闭重开或工作台切换归属时，均取消此次替换。

阅读位置按内容对象记录在当前浏览器。会话在查看历史时记住消息条目和视口偏移，回到最新时清除记录。普通重开和刷新会恢复位置，搜索、条目深链、大纲跳转和仍在保活的视图优先。历史条目不在缓存时，`conversations.get` 的 `dialogue` 视图按 `aroundEntryId` 读取附近问答，可向更早或更新方向继续分页。大纲通过原始消息锚点跳转。`outline` 视图独立读取问题和回复摘要，点击章节箭头只展开目标问答。定位到执行记录时，`process` 视图读取目标附近的步骤。自动恢复不会触发高亮或更新 URL。会话删除时随 `conv:<id>` 清理记录，重置后失效的记录回到最新。

从项目资料进入笔记库时，目标显式携带 `vault`，包括默认库 `default`，避免误用上次浏览的库。进入目录时同时传入库内相对路径 `folder`。从工作台打开项目资料时，笔记也在工作台显示。

文件、产物、笔记和技能文档通过 `useReadingPosition` 保存阅读位置，共用 Markdown 块定位。工作区文件按会话、执行环境和规范路径记录，产物按 ID 记录，笔记按库和路径记录，技能文档按来源、节点作用域和文件记录。文件和产物的位置随所属会话删除清理。关闭文档、切换主标签或刷新后，正文就绪时恢复最近的阅读位置。分栏、全屏、移动端覆盖层和正文更新造成的重排会保留可见段落。Markdown 与源码互切时按对应源码行定位，文件和技能预览也会记住模式与源码换行。

显式行号、大纲跳转和弹窗转入工作台使用本次的目标位置。自动恢复等待可见正文，用户滚动后交还控制。接管滚动的阅读容器通过 `data-activity-scroll="manual"` 跳过宿主的像素偏移恢复。构建后运行 `node packages/web/test/browser/reading-position.mjs`，可在独立 Hub 和浏览器中验证预览保活、重排和阅读恢复。

1. **顶层工作区标签栏与齐平顶栏**：
   - 桌面端（`> 860px`）顶部 `<WorkspaceTabBar />` 横跨整个 `.helmx-main-stage` 顶部（移动端 `<= 860px` 与内联右舞台放大态自动隐藏）；下方 `.helmx-panes` 左右双栏（主舞台 `.pane-topbar` 与右侧舞台 `.right-stage-tab-bar`）均以 `46px` 单层顶栏齐平对齐；
   - 主标签栏末尾提供全局活动和工作台入口。桌面 PWA 与系统窗口控件共享首行，避让规则见 [Web 前端规范](./web-frontend.md)。
   - Activity Rail 全部一级入口（对话 / 视图 / 设置与插件 `quickEntry`）及侧栏视图/设置项统一只认当前打开的 `WorkspaceTabs` MRU：有匹配的已打开标签时直接按 MRU 激活恢复其完整 `target`（含 `sp.*` 参数与设置子页签）；无匹配打开标签时使用入口的默认页。视图空间按目录顺序打开第一个可用的未固定视图。项目管理及项目设置页归视图空间，项目会话总览归会话空间。
   - **用户可自定义的活动栏外露视图与排序（服务端持久化）**：插件 `SidebarItemSpec.quickEntry` 作为默认外露建议，用户可在「视图」侧栏内联管理态（点击视图分组头图钉按钮，或在全部视图均已外露时点击始终保留的「视图」Activity Rail 按钮一步进入）通过 `<Switch>`、拖拽及 `↑/↓` 按钮自由控制任意插件视图是否外露至 Activity Rail 及排序（按 `${pluginId}/${screenId}` 1:1 归并去重）。偏好经 `GET/PUT /api/preferences/ui` 写入服务端 `<dataDir>/config.json`（`uiPreferences.sidebarViews`），由内核内存镜像随 SSE 首帧 `snapshot.uiPreferences` 与增量 `ui_preferences.changed` 实时多端同步，前端以单飞合并队列乐观提交、失败回滚，并同步本地冷启动防闪缓存与单页 `preview` 标签自动转正。
   - **全局活动**。桌面端的 `<WorkspaceActivityButton />`、`Alt+Shift+A` 和「查看全局活动」命令打开 `<OmniboxModal initialScope="activity" />`，沿用命令面板的搜索、预览和键盘导航。[activity-model.ts](../../packages/web/src/shell/activity-model.ts) 将任务分为需处理、已完成和进行中。查看摘要或并排显示其他会话不会自动标为已读。从活动打开结果或错误时，沿用总览的条目定位规则。待答请求在原会话中选中，打开工作台时保留定位。单项标记、批量已读及失败回滚由 [use-activity-items.ts](../../packages/web/src/shell/use-activity-items.ts) 统一处理。已读和异常确认按行内展示的版本提交，更新后的结果仍可查看。窄屏活动入口和底栏标签按钮打开同一个切换器，入口决定初始范围。
2. **声明式多文档平级工作区标签（`ScreenSpec.workspaceTabs`）**：
   - 任意插件 Screen 可在 `ScreenSpec` 上声明 `workspaceTabs: { keyParams, requiredKeyParams?, defaultKeyParams?, itemIcon?, titleParam? }`（零插件 ID 硬编码，由内核 `validateScreenSpec` 强校验），将其文档子路由直接扁平化为宿主顶层平级工作区标签，URL Hash 保持 `#/views/<pluginId>/<screenId>?sp.<k>=<v>` 不变；
   - `defaultKeyParams` 声明可选键的默认值。默认值不写入文档键，原始 URL 参数仍会传给插件。例如笔记库的 `vault=default` 和省略 `vault` 指向同一篇默认库笔记。
   - 规范标签键：未配 `workspaceTabs` 或缺少 `requiredKeyParams` 时为基页标签 `screen:<pluginId>/<screenId>`；所有 `requiredKeyParams` 均非空时为文档标签 `screen:<pluginId>/<screenId>?<k1>=<encV1>&<k2>=<encV2>`（按 `keyParams` 中存在的非空键字典序 `encodeURIComponent` 编码）；冷启动目录尚未就绪前通过结构化解析保留文档，目录到达后两栏用 `remapWorkspaceItems` 校正键。相同文档合并时保留选中项的路由参数和已有的固定状态。
   - 插件在 `multiDocHosted === true` 模式下通过 `<Screen tabTitle tabIcon tabTooltip tabDirty onBeforeTabClose>` 与 `useScreenTabHost()`（`{ hosted, mergedNavigation, multiDocHosted, active, pinTab, closeTab }`）及 `ctx.openScreen(target, { tabMode, history })` / `ctx.closeScreen(target, { force })` 与宿主单层标签栏协同，不再渲染嵌套内部 `<TabStrip>`。**右侧分屏同样按 `workspaceTabs.keyParams` 派生帧键**：满足 `requiredKeyParams` 的文档目标以 `views:<pluginId>/<screenId>?<排序后的 keyParams>` 作为右舞台 frame key（笔记每篇、终端每实例各自为独立右舞台标签，基页/非文档屏幕仍保持单槽 `views:<pluginId>/<screenId>`），持久化帧在插件目录就绪后通过 `rekeyRightStageDocFrames` 无损重键；`ctx.openSplitScreen(target, options?)` 与 `ctx.openScreen` 一样支持 `tabMode` / `history` / `replaceTarget`，`closeTarget` 同步关闭命中的右舞台帧。
   - **分屏同样是 hosted 宿主**（`Screen` 隐藏自身标题并把 `actions` portal 进右舞台 / 分屏顶栏，`onTabMetaChange` 驱动右舞台标签标题），因此顶栏 `tabTitle` / `actions` / `onBeforeTabClose` 必须按「当前是否打开了文档」驱动而非按 `multiDocHosted` 驱动；`multiDocHosted` 只用于决定是否渲染内部 `<TabStrip>` 与 `ctx.openScreen` 导航。分屏文档帧不渲染内部 `<TabStrip>`。`useScreenTabHost().mergedNavigation` 为真时保留文档标题，将次要操作收进菜单。独立标签栏下可用 `<Screen headerLeading={...}>` 将重复标题换成页面导航。关闭时通过 `onBeforeTabClose` 保护草稿。
3. **`ScreenWindowStage` `<Activity>` 有界保活与 `scrollTop` 恢复**：
   - [ScreenWindowStage.tsx](../../packages/web/src/screens/ScreenWindowStage.tsx) 与 [screen-window-model.ts](../../packages/web/src/screens/screen-window-model.ts) 参照 `ConversationWindowStage` 为主舞台插件 Screen 维护有界 LRU 保活池（默认上限 16，永不淘汰当前激活或 `dirty` 标签，标签关闭、插件停用或登出时立即裁剪），切换标签时仅在 React `<Activity mode="visible" | "hidden">` 间切换而不卸载子树；
   - **元数据与关闭守卫隔离在 `<Activity>` 外层**：每个帧的 `onTabMetaChange` 与异步 `setBeforeTabClose` 登记在 `<ScreenWindowFrame>` 外层，跨 `<Activity mode="hidden">` 副作用回收保持有效（仅真卸载时清理）；关闭脏标签触发 `beforeClose` 否决时自动激活该后台标签以无遮挡展示确认对话框；
   - **滚动位置保真与侧栏声明原子交接**：通过捕获阶段被动 `scroll` 监听记录各滚动容器 `scrollTop`/`scrollLeft`，在 `hidden -> visible` 切回时经布局副作用与 rAF 同步恢复；`<ScreenHost>` 在 `useIsomorphicLayoutEffect` 内按 `visible` 原子切换宿主侧栏 slot 声明，防止隐藏标签抢占侧栏或误触发快捷键。
4. **移动端标签切换器与自动分类**。
   - 移动端（`<= 860px`）与桌面使用相同的标签打开策略。工作对象默认固定（`pinned`），可替换的导航页在同类页面内复用预览标签（`preview`）。在多文档页面，可从标签菜单或分类标题返回目录。桌面侧栏展开时也可再次点击 Activity Rail 对应入口。
   - 隐藏桌面 `<WorkspaceTabBar />`。底栏「新建」左侧的「标签页」显示真实打开数量 `[N]`，角标状态灯通过 `resolveTabsButtonStatusLight` 合并后台打开标签与未查看活动的最高优先级灯色。软键盘弹出或横屏高度不足时，由 [MobileWorkspaceTabControls.tsx](../../packages/web/src/shell/MobileWorkspaceTabControls.tsx) 经 `ScreenTopbarTrailingContext` 把 `[N]` `<TabCountButton>` 放到主舞台顶栏。两个位置互斥，共用同一个标签切换器。
   - 点击 `[N]` 打开「已打开」列表。宽度 ≤ 860px 使用 `TabSwitcherDialog` 与 `MobileSheet`，一行放「活动 / 已打开」分段、标签操作和关闭。两个范围共用紧凑行，有 6 项时显示搜索，左右滑动切换，各自保留本次查询与滚动位置。窄屏不挂载卡片预览。
   - 「已打开」至少有 4 项且涉及多个类别时，按对话、设置、视图及各多文档页面自动分类。类内沿用工作区标签顺序。分类仅用于展示、目录跳转和批量关闭，不占用主标签或生成路由。保留预览标签固定、状态灯、关闭守卫与最近关闭记录。
5. **每个主标签独立记忆工作台**。会话、总览、插件页面和文档、设置中心及待命页都按 `tabKey` 记忆工作台标签、选中项、收起与放大状态。切换主标签时，默认恢复目标标签的工作台。
   - **锁定**。锁定时记录来源主标签的键。切换主标签后仍读写来源标签的工作台，期间打开、固定或关闭的工作台标签都归来源标签。其他主标签的工作台保持原样。
   - **解锁**。解除引用后立即恢复当前主标签自己的工作台。来源主标签已关闭或被裁剪时，锁定引用随之清除。
   - **后台容量**。当前工作台（包括锁定来源）独立于 40 份后台布局。切换时先取出目标布局，再保存来源。裸首页使用目录校验后的布局。助手快捷入口和最近关闭的标签也等归属确定后再计算容量。超限时按最久未使用的顺序淘汰，跳过含未保存内容的布局。

### 5.2 响应式视口切换与同标签收起保活

1. **单一响应式视口切换（`RIGHT_STAGE_INLINE_MIN_WIDTH = 1024`）**：
   - 宽度 **`>= 1024px`** 时，工作台在主内容右侧内联显示（`.helmx-right-pane`）。拖动分隔条可调整宽度，双击恢复对半分栏。未自定义宽度时，紧凑面板默认占 42%，宽面板、会话、页面与设置中心默认占 50%。
   - 窄屏 **`< 1024px`**：同一个 `RightStageShell` 无缝切换为单层 Radix 模态对话框（`.right-stage-overlay-dialog`），绝不出现双层浮层嵌套。
2. **平级标签条（`<RightStageTabBar>`）、无损收起与同标签收起保活**：
   - 工作台 `+` 打开面板、页面或搜索结果。标签可以固定，菜单提供锁定和标签操作。工作台可收起，内联显示时还可放大和还原。锁定后显示解锁按钮。
   - **紧凑覆盖对话框（视口 `<= 723px`，覆盖层可用宽度 `<= 680px`）合并为单行页面顶栏**：不再渲染独立 `.right-stage-tab-bar`，由 `RightStageShell` 通过 `ScreenTopbarNavigationContext`（显式 `merged: true`）向当前帧自身顶栏注入前导返回/收起按钮与尾部独立 `<TabCountButton>`（`ScreenFrame`、会话头、待命页、`PreviewShell` `PaneToolbar`、工作台宿主头与中心页 `Screen` 统一消费；`ScreenTopbarTrailingContext` 旧主舞台通道在分屏仍被 `ScreenHost` 显式抑制；屏幕经 `useScreenTabHost().mergedNavigation` 判定，不得由 `leading` 节点反推）；点击工作台顶栏的 `[N]` 打开共享 `<TabSwitcherDialog>`，按稳定标签顺序列出工作台已打开的标签并保留 `compactSections` 次级分段（未打开工作台面板/视图）及锁定、移至主舞台、关闭其他/全部、收起等舞台动作；右侧会话标签复用主工作区状态灯规范（需处理优先，其次是进行中和已完成，空闲无灯）；
   - **同标签收起态保活（全视口一致，收起 ≠ 关闭）**：`App` 在所有视口只挂载**一份** `RightStageShell`，右舞台帧子树常驻于同一个持久 DOM 宿主节点，仅在桌面内联分栏与窄屏覆盖对话框之间移动该节点，而不重挂 React 子树。桌面内联（`>= 1024px`）收起时 `.helmx-right-pane` 保持挂载并置 `hidden` / `inert`（移除 `.helmx-panes.has-right` 与拖拽分割条让主舞台占满 100%）；窄屏（`< 1024px`）点返回收起时对话框卸载但帧停放在隐藏的内联槽位，再次展开或跨断点（如 1120 → 980px）切换内联/覆盖都保留同一 DOM 节点、未保存草稿、保存冲突状态与滚动位置。隐藏态不遮挡、不可聚焦：激活文档帧的 `<Activity>` 保持挂载（隐藏的活动会推迟更新并断开 Radix 监听，导致残留菜单无法关闭），仅由 `hidden` 盒子隐藏；收起瞬间由 Store 订阅在提交前向舞台内打开的浮层（菜单 / Popover / 经 `FloatingLayerRegistryContext` 登记的对话框）派发 `Escape` 关闭，避免弹窗残留与焦点陷阱；紧凑覆盖层自己拥有 `Esc`（先关舞台内浮层，再关单槽预览标签，最后收起）；
   - **未保存草稿保护**。脏帧不计入保活上限，预览标签开始编辑时自动固定，避免下一次预览覆盖草稿。移动页面前检查未保存内容与关闭守卫，无法安全移动时保留原位置并提示。
   - **跨主标签切换**。工作台以统一的六帧预算保留最近的非会话视图，包括其他主标签下的只读文件和产物。隐藏的文件停止订阅，恢复可见时检查更新，内容相同则复用原有正文。超出预算后释放预览实例，重新打开时从阅读记录恢复。关闭、替换和删除释放对应实例。有未保存内容的文档与插件面板随所属主标签在内存中保活。主标签和工作台通过 [WorkspaceEditors](../../packages/web/src/shell/WorkspaceEditors.tsx) 共享同一文档或会话的编辑实例。再次从主标签打开工作台中已有草稿的文档时，宿主显示该草稿并提示处理。关闭所属主标签前也会显示该草稿。刷新页面仅恢复已保存的工作区布局和文档，不恢复内存中的未保存内容。
   - **关闭守卫单点（导航动作层）**：所有常规右标签关闭路径——标签 `×`、`Alt+W` / `Esc`、`···` 菜单的关闭其他 / 右侧 / 全部、命令面板「关闭工作台」、`ctx.closeScreen(target)`（非 `force`）与 `useScreenTabHost().closeTab()`——统一经 `StoreWorkspaceTabsController.close` 执行 `Screen.onBeforeTabClose` 守卫（`ctx.sessionDoc` 外的内存登记，停用/登出即清）：逐帧**顺序**执行、遇到首个否决即停止（批量关闭绝不并发多个确认框）；否决时自动激活该帧并在收起态展开舞台，保证确认可见；异步守卫结算时只关闭请求时存在且仍打开的帧（期间新开的标签不受影响），同帧守卫进行中重复点击不重复触发；`force: true`（如用户确认丢弃后插件自行 `closeTab({ force: true })`）跳过守卫直接关闭；
   - **避免重复显示**。当前主目标与工作台标签按完整目标去重。同一多文档 Screen 中的不同文档可以并排显示。工作台请求打开当前主目标时，聚焦主内容。若工作台处于覆盖或放大状态，先将其无损收起。锁定期间保留来源标签的工作台记录。
   - **分叉来源不占顶栏，右侧舞台子会话顶栏再去父会话返回芯片，血缘统一归入可点击标题浮层**：分叉来源在任何舞台都只在标题点击弹出的 `.pane-title-popover` 中展示；右侧舞台本身是平级多标签工作区，`isSplit === true` 时无论桌面内联还是窄屏浮层均无条件隐藏顶栏 `.pane-parent-link`（主舞台 `!isSplit` 照常显示父会话返回芯片）；父会话与分叉血缘均可在浮层中直接点击跳转（源会话已删除时渲染纯文本），跳转走统一 `openTarget(..., isSplit ? { split: true } : undefined)` 并自动受底层防套娃不变量保护；
   - **双向移动**。可独立打开的会话和页面可以从主标签栏移到工作台，也可以从工作台移回主标签栏。移动时通过 `WorkspaceEditors` 将同一编辑实例挂入目标栏，保留正文、选区和阅读位置。移出的主标签可在本窗口的有界工作台记忆中保留原布局。原工作台存在无法随主标签一起移动的未保存内容时，定位到该内容并提示处理。工作台专属面板、文件和产物预览留在工作台。`.right-stage-body .pane-topbar` 使用 36px 次级顶栏，避免重复显示主图标。

### 5.2.1 移动端单手底部导航栏（`<= 860px`）与偏好设置入口

- 登录并完成加载后，移动端（`<= 860px`）在 `main.helmx-main-stage` 底部显示紧凑纯图标 `<MobileBottomNav />`（`会话 · 标签页 · 新建 · 应用 · 设置`，通过 `aria-label` 与 `title` 保留完整语义）。
  - 点击底栏「会话」进入全局会话总览。固定项目总览也使用标准导航切换到全局，复用已有的全局总览标签及其筛选。已在全局总览时，再次点击打开会话侧栏抽屉。打开与关闭抽屉时保留当前页面、标签、Hash 和草稿。汉堡按钮和侧滑仍可打开抽屉。从抽屉切入多文档应用时，保持抽屉打开，由应用侧栏接管。
  - 有插件通过 `ctx.ui.command({ create: true, … })` 提供全局创建命令时，点击「新建」会向上展开菜单，第一项为「新建会话」。没有可用的插件入口时，点击「新建」直接打开待命页。新会话在首发时落库。
  - 点击「标签页」打开标签切换器，默认停在「已打开」范围。
  - 点击「应用」查看已启用的应用。点击「设置」访问 5 个系统中心、偏好设置、全局搜索、全部快捷键和版本与更新。会话侧栏底部的「全部会话」也可打开全局总览。
  - **手势与软键盘协同**：底部导航与侧栏左/右滑会话行均标注 `data-swipe-ignore="true"` 以避免触发侧栏抽屉的滑动手势；`useMobileKeyboardOpen` 监听 `visualViewport` 缩水与 `[data-helmx-keyboard-open="true"]`，同时以 `matchMedia` 监听 `(max-height: 450px)`，软键盘弹出时自动收起底栏并适配 `env(safe-area-inset-bottom)`。会话、标签页和应用分别显示未查看的会话、后台标签和应用状态。
  - **抽屉轨道不重复底栏**：底栏可见时，侧栏抽屉内的 Activity Rail 只保留底栏没有的入口（视图目录与用户固定的快捷视图，含插件侧栏入口与各自状态点）；会话 / 设置空间、全局搜索与工具菜单由底栏承担。底栏被软键盘、横屏短视口隐藏后，抽屉轨道恢复完整的搜索、三个空间与工具菜单，保证视图管理、目录、搜索与设置始终可达；抽屉宽度 `min(340px, 100vw - 24px)`，没有任何视图与固定项时精简轨道整体不渲染，列表占满抽屉宽度。
- 桌面 Activity Rail 底部只保留一个「更多工具」菜单（`<RailToolsMenu />`：全部快捷键、偏好设置、版本与更新），偏好面板与手机「设置」菜单共用 [偏好面板](../../packages/web/src/ui/AppearancePreferencesPanel.tsx) 并以同一触发器为锚点弹出。菜单项选中后先把焦点交还仍在挂载的触发器再挂载偏好弹层 / 对话框，使对话框关闭时回到触发器；移动端抽屉内打开命令面板 / 快捷键 / 版本与更新时先关闭抽屉、由汉堡按钮接住焦点再挂载对话框，关闭后焦点回到汉堡按钮。密度与字号通过 `usePersistedState`（`owner: 'host'`、`key: 'appearance'`、`tier: 'local'`）存储。主题、语言、后台通知沿用宿主偏好操作。「重置外观」仅恢复跟随系统的主题、标准密度和标准字号。
- **状态点不重复**：用户固定视图已在侧栏可见的「快捷栏视图」分区带徽标列出时，轨道同项图标不再重复画状态点（侧栏折叠时仍由轨道点提示）；会话 / 视图空间聚合点沿用「目录展开即隐藏」规则，跨层提示（汉堡按钮、`<WorkspaceActivityButton />`、连接横幅）各自保留。

### 5.3 `WorkspaceScene` 双层持久化与目录裁剪

`WorkspaceSceneSnapshot` 使用 `version: 2`，经 `UiStateStore` 写入 `owner: 'host'`、`key: 'workspace-scene'`，上限 128 KiB，读取时执行严格 Schema 校验与原型污染防护。

- `activeKey` 指向当前主标签。`tabs` 中每项保存标签键、`targetToken`、预览标记 `preview` 和该标签的工作台 `right`。`mru` 记录最近使用顺序，`recentlyClosed` 用于重新打开最近关闭的主标签。
- 可选的 `rightLockKey` 指向同一快照 `tabs` 中的来源主标签键。锁定期间，工作台状态只保存在来源项的 `right` 中。例如 `activeKey` 指向 B、`rightLockKey` 指向 A 时，主内容显示 B，工作台读写 A 的 `right`。解锁后移除 `rightLockKey`，恢复 B 的 `right`。各存储层仅在保留来源标签时保存锁定引用。

| 存储层 | 写入内容 | 生命周期与读取优先级 |
| :--- | :--- | :--- |
| **`sessionStorage`**（当前浏览器标签页精确场景） | 当前窗口完整实时场景（含斜体 `preview: true` 预览标签与打开和最近关闭的 `agent:draft:*` 待命标签） | 随当前浏览器标签页存活；F5 刷新优先读取，实现原样还原且多浏览器标签页互不踩踏 |
| **`localStorage`**（冷启动基线） | 已固定且可持久化标签（`c/<id>`、`overview`、`screen:*`、`settings:*`）、各自的工作台与 `recentlyClosed` | 跨浏览器会话保留；仅在 `sessionStorage` 无有效快照（新开浏览器标签页冷启动）时回落读取 |

目录变更时由 Store 自动执行级联裁剪：
- **会话删除**：从所有工作区标签、各标签的工作台与 `recentlyClosed` 中移除目标会话，并调用 `store.uiState.evictScope('conv:<id>')` 清除全部会话级客户端状态；
- **插件停用**：同步裁剪该插件贡献的 `screen` 与 `workbench`（`plugin:<id>/...`）帧，防止残留失效标签。

### 5.4 通用客户端 UI 状态基座（`@helmx/ui` `UiStateStore` / `usePersistedState`）

宿主与插件的浏览器端 UI 状态统一收敛到 `@helmx/ui` 提供的 `UiStateStore`（[ui-state-model.ts](../../packages/ui/src/ui-state-model.ts)）与 `usePersistedState`（[ui-state-context.ts](../../packages/ui/src/ui-state-context.ts)），键前缀固定为 `helmx:state:v1:`，**禁止业务组件或插件直接散写裸 `window.localStorage` / `window.sessionStorage`**：

- **根注入与插件单向命名空间锁**：`HelmxExternalStore` 持有唯一 `uiState: UiStateStore`（测试可注入内存隔离实例），由 [HelmxStoreProvider.tsx](../../packages/web/src/lib/HelmxStoreProvider.tsx) 通过 `<UiStateProvider store={store.uiState}>` 注入；[PluginClientLoader.tsx](../../packages/web/src/ui/PluginClientLoader.tsx) 将插件组件包裹在 `<UiStateScope owner="plugin:<pluginId>" lockOwner>` 中，`lockOwner` 为单向锁，插件无法覆盖或伪造 `owner`，仅可向下细分 `scopeKey`。
- **三档存储策略（`UiStateTier`）**：`'session'`（仅当前标签页 `sessionStorage`，适用于搜索词、树展开态、单窗口工作台选中项等）、`'local'`（默认，跨标签页 `localStorage`，适用于筛选偏好、分组折叠、持久视图配置等）与 `'hybrid'`（双写双层、读取优先 `sessionStorage` 缺失回落 `localStorage`，用于多标签独立演进且新标签需继承基线的场景，如 `WorkspaceScene`）。
- **防僵尸清理、有界配额与卸载刷盘**：`debounceMs` 防抖写入配合 `pagehide` / `visibilitychange(hidden)` 自动 `flushAll()`；调用 `clear()` 会**同步取消待落盘定时器并立即删除存储键**（确保主动清空或重置后立刻刷新不复活旧值）。单条默认上限 32 KiB UTF-8（超限仅保留内存态并清除磁盘旧副本），按 `(owner, key)` 维度执行 `maxScopes`（默认 30）LRU 淘汰。
- **登出与删会话全量回收**：用户登出（`logout` / `prepareLogoutHistoryReset`）调用 `store.uiState.clearAll()` 清除全部宿主与插件客户端 UI 状态；会话删除调用 `store.uiState.evictScope('conv:<id>')` 同步回收该会话下全部按 `conv:<id>` 登记的宿主与插件视图状态。

---

## 6. 全局导航快捷键体系

[use-global-shortcuts.ts](../../packages/web/src/lib/use-global-shortcuts.ts) 与 [shortcuts-model.ts](../../packages/web/src/shell/shortcuts-model.ts) 集中维护宿主单源快捷键，并与协议层 [shortcut.ts](../../packages/protocol/src/shortcut.ts) 的 `RESERVED_PLUGIN_COMMAND_SHORTCUTS`（`Mod+K`、`Mod+/`、`Mod+J`、`Mod+I`、`Mod+B`、`Mod+G`、`Mod+Shift+O`、`Ctrl+;`、`Ctrl+Shift+;`、`Ctrl+L`、`Ctrl+O`）严格对齐：

- **严格平台 `Mod` 语义（`isModModifier`）**：Apple 平台仅匹配 `Cmd`（`metaKey && !ctrlKey`），Linux/Windows 仅匹配 `Ctrl`（`ctrlKey && !metaKey`）——绝不劫持 macOS 下的 POSIX `Ctrl+<key>` 终端/编辑和弦；输入法组合期（IME `isComposing`）自动抑制快捷键触发，系统保留按键在插件注册阶段由内核提前拒绝冲突；
- **全局导航与视图控制和弦**：
  - **`F6` / `Shift+F6`（顶层焦点区域循环 & 终端逃生舱）**：按确定性可见区域序（`sidebar` → `primary` → `split`，即侧栏、主内容、工作台）正/反向切换焦点并同步更新 `focusedPanel`，切换至区域时会短暂触发 `data-helmx-region-ping="true"` 视觉描边反馈以便定位当前所在区域；`builtin:terminal` 在 xterm 键盘钩子中对裸 `F6`/`Shift+F6`（以及 macOS `Cmd+*` 和跨平台 `Alt+W`/`Alt+↑/↓`/`Alt+[/]`/`Alt+Shift+T` 宿主导航和弦）显式返回 `false` 放行，确保焦点进入 PTY 终端后始终存在无鼠标逃生路径；
  - **`Alt+Shift+A`（全局活动开关）**：已打开时再按即收起；其他瞬态弹窗或对话框打开时不抢占（右侧舞台覆盖层与 `<TabSwitcherDialog>` 不算拦截）；先向当前聚焦面板派发可取消的 `helmx:shortcut`（`action: 'toggle-activity'`），被认领则交给面板，未被认领时打开 `<ActiveModal kind="command-palette" initialScope="activity">`（桌面使用原命令面板，窄屏使用底部标签切换器）（右舞台放大时同样生效；命令面板内则切入 `activity` Scope，已在该 Scope 时关闭面板；面板命令 `builtin:open-activity` 走同一派发链）；
  - **`Alt+[` / `Alt+]`（同舞台前后标签切换）**：按当前聚焦面板（`primary` 主工作区标签条或 `split` 工作台标签条）循环切换相邻标签；
  - **`Alt+W` / `Alt+Shift+T`（关闭 / 恢复最近关闭标签）**：`Alt+W` 关闭当前聚焦的主标签或工作台标签（避开浏览器 `Mod+W`，兼顾 macOS `Option+W` 物理键码 `KeyW`）；`Alt+Shift+T` 恢复最近关闭的主标签（`recentlyClosed`）；
  - **`Alt+↑` / `Alt+↓`（工作集相邻会话扫读）**：按侧栏工作集显示顺序切换上一条 / 下一条会话（`SidebarConversationList` 经 `store.setSidebarWorkingSet` 发布可见根会话顺序，`resolveAdjacentConversationId` 纯函数解析、不回绕；未打开的目标会话以单槽 `preview` 打开避免扫读爆标签），导航后把焦点交回目标会话输入框；
  - **裸 `/`（当前面板工具栏检索聚焦）**：焦点不在可编辑控件且无打开浮层时，依次命中：当前聚焦面板内 `<ScreenToolbar>` 的可见 `<SearchBox>` 输入框 → 本栏折叠搜索的切换按钮（`.screen-toolbar [data-search-toggle]:not([disabled])`，点击展开并聚焦，不借用另一栏）→ 可见侧栏过滤输入框或筛选切换按钮；
  - **`Mod+G`（大纲浮层切换）**。宿主向当前聚焦面板派发一次可取消的 `helmx:shortcut`（`action: 'toggle-outline'`），窄屏覆盖层打开时派发给 `split`。会话、Markdown 文件与产物预览、插件视图通过 `usePanelShortcut` 认领可见的大纲，插件浮层标注 `[data-helmx-outline-popover="true"]`。处理后调用 `preventDefault`，其他消费者跳过。无人认领时保留浏览器快捷键。会话大纲始终锚定顶栏的大纲按钮。按 `Esc` 或快捷键关闭后焦点回到该按钮，点选外部控件时焦点留在所选控件。
  - **`Mod+K` / `Mod+/` / `Mod+B` / `Mod+J` / `Mod+I` / `Mod+Shift+O` / `Ctrl+L` / `Ctrl+;` / `Ctrl+O`**：分别对应命令面板、快捷键总览、折叠侧栏、展开/收起右侧舞台（右舞台为空且主屏为会话时默认打开工作台，非会话页打开分屏模式命令面板 `splitMode: true`）、聚焦输入框（先向当前聚焦的 `screen` / `workbench` 面板派发可取消的 `focus-composer` 事件以允许终端等交互式画布认领焦点，未被认领时回落至当前会话/待命页对话框；Linux/Windows 终端已聚焦时原始 `Ctrl+I` 仍由 xterm 直达 PTY）、新建话题/待命页优先切项目、模型切换器、输入框 `+` 菜单与过程分组折叠。
- **统一 `Escape` 分层退出栈**：自顶向下按确定优先级消费，任一层命中即停止向下泄漏——① IME 组合态 / 已被子组件 `defaultPrevented` / 已打开模态与弹层（`hasAnyOpenOverlay`）/ 顶栏行内重命名输入（`isInlineInputEscapeTarget`）仅清空 `Esc × 2` 预备态而不穿透；② 右侧舞台放大态（`rightMaximized`，且焦点不在右侧可编辑控件内）优先还原分屏；③ 焦点在工作台面板标签或斜体预览标签（且非右侧可编辑控件）时关闭该右侧标签；④ 当前聚焦面板为运行中/阻塞/压缩中的会话时触发 `Esc × 2` 两次确认中止；⑤ 主舞台聚焦但右侧存在斜体预览标签（且非右侧可编辑控件）时关闭该预览标签。
- **作用域化插件命令（`CommandSpec`）与 `ShortcutsModal` 当前视图投影**：
  - 插件通过 `ctx.ui.command({ id, title, shortcut, screenIds?, surfaces?, target?: 'command:<id>' | ... })` 声明快捷键：声明非空 `screenIds` 时允许页面作用域裸单键（如 `N`），仅当激活面板停留在所属插件的对应 Screen 且焦点不在可编辑控件/浮层内时触发；`target: 'command:<id>'` 声明纯前端命令路由，宿主触发快捷键或 Omnibox 执行时统一派发 `helmx:shortcut`（`action: 'run-plugin-command'`, `panel`, `pluginId`, `commandId`），客户端通过 `@helmx/plugin-client` 的 `usePluginCommand(commandId, handler, { enabled?, containerRef? })` 消费（自动门控 `useScreenTabHost().active` 与 `[data-helmx-panel]` 面板归属，确保 `<Activity mode="hidden">` 后台页签与另一分栏永不误触发）；
  - [ShortcutsModal.tsx](../../packages/web/src/modals/ShortcutsModal.tsx) 消费 `buildShortcutCatalog({ pluginCommands, composerCompleters, activeTarget, locale })` 单一真源，按当前激活目标自动投影 **`current-view`（当前视图，聚合匹配 `screenIds` 的插件快捷键）** 以及 `navigation` / `conversation` / `composer` / `lists` 五组目录，零插件 ID 硬编码。

### 6.1 全键盘操作契约

侧栏用同一个工作集展示各项目的会话。项目、角色和关键词共用「筛选会话」。点行内项目名只更新侧栏项目筛选。主页面导航、右侧对照和移动抽屉开关都保留已有的筛选。项目目录读取失败时，全部会话仍可浏览，依赖该目录的筛选显示加载状态或重试入口。各项目范围分别保存折叠和滚动位置。侧栏、总览和关联卡片在组内按状态排列，同状态下置顶优先，再按最近交流时间、创建时间、会话编号依次降序排列。归档忽略置顶标记。「最近」展示 8 个空闲会话。全局和固定项目总览按状态分组时，依次展示「已置顶」「已完成」「需处理」「进行中」「空闲」。置顶会话只在首组显示，仍按实际状态计数和筛选。取消置顶后回到当前状态组。日期分组和卡片时间取根会话最近交流时间，搜索单独命中的子会话行取自身的交流时间。侧栏工作集列出根会话。根会话归并显示整组状态，查看子会话从会话内的「关联」或时间线进入。打开的会话和正在改名的会话所属的根会话也保留在列表里。

侧栏底部「全部会话」打开 `#/overview`，展示全局会话总览。项目管理和搜索仍能打开固定项目范围的总览，使用 `sp.scope=groups:<pluginId>/<doc>/<id>` 和 `sp.fixed=1`。固定范围由页面标题标明，各项目总览有独立标签。清空总览筛选时保留固定范围，范围失效时由用户显式返回全局。

长会话树和活动列表用 `VirtualRows` 只挂载可见区域、缓冲行和操作中的行。总览按容器可用宽度把展开的各个分组排入同一 `VirtualGrid`。总览通过 `conversations.query` 先读取完整命中计数。目录续片沿用 `metadataRevision` 和 `nextMetadataOffset`。卡片按展开组的 `groupKey` 和 `after` 取页。目录续片和卡片页都校验 `rowsRevision`。分组成员或排序变化时按阅读锚点重新定位。顺序稳定时，`projectionRevision` 未变的组复用已加载的页。切换筛选会取消旧请求。同一次 Hub 启动内，权威重连快照或明确的删除事件可以使较旧的卡片页失效。

总览、侧栏查询和会话选择器共用 Store 的查询版本。每个视图保留独立的游标和同步进度。查询在途时收到的新变化合并到下次读取。页面隐藏时暂停请求，回到前台或恢复联网时重新校验。主区域切到其他页面时保留最近一个仍打开的总览，关闭标签即释放。临时读取故障会自动退避重试。总览的目录同步失败时，顶部提示当前显示上次的查询结果。

滚动到末尾或点击「加载更多归档会话」会跳过折叠组。展开尚未取页的组可直接读取该组。归档批选使用同一版本的服务端分页顺序，只选展开组里直接命中的根会话。全选、整组选和跨组 Shift 连选只在需要时补读未加载的页。版本失效时，用户重新核对结果并选择。永久删除发出首批请求前复核所选版本。归档总览的搜索输入与深链共用协议长度上限，超长文本截到上限。

侧栏、项目筛选和活动共享实时会话树。侧栏搜索和总览按查询页的执行来源、代表会话和时间显示状态。侧栏行菜单只为已完成且未查看的结果提供「标为已读」。项目筛选下，已读、置顶、归档和删除都由服务器复核项目归属。

侧栏角色筛选按根会话匹配，可与项目和关键词叠加。角色或关键词生效时，匹配结果覆盖当前项目范围。收起筛选保留条件。筛选框按 `↓` 聚焦第一条结果。侧栏按关键词和角色查询未归档的人类根会话。关键词只匹配根会话自身的信息。纯数字参与文本查找，`#编号` 精确匹配根会话。服务端按状态组返回首批结果。滚动接近底部或点击「加载更多会话」时再取页，方向键在已加载结果中移动。按 `Enter` 只打开经服务端计数确认的唯一命中。会话总览的搜索结果可以包含子会话并显示祖先路径。按 `Esc` 先清空条件，再按一次收起筛选框。输入法组词期间由输入法处理这些按键。总览搜索框也支持 `Enter` 预览唯一命中，组词、批选和归档结果待加载期间保留原位。归档搜索按真实命中 ID 取页，卡片打开该会话。批量操作仅选直接命中的根。

侧栏会话列表标题提供筛选按钮。切换主会话时自动滚动到可见的对应行。命令面板里的「定位当前会话」可以打开侧栏、清除挡住目标的筛选并将焦点移到相应行。定位子会话时，侧栏聚焦所属根会话，页面继续显示当前子会话。「最近」分组固定双行，首行显示标题和项目，次行左侧显示角色名及可选的远程节点，右侧显示最近交流时间。其他分组省略可推导的角色名，置顶的空闲会话无远程节点时保持单行。远程节点、等待、异常或实时进展可占第二行。本机节点始终隐藏。会话总览卡片在标题右侧显示所属项目名，点击按项目筛选。项目筛选和项目分组内省略重复标签，工作目录仍可独立筛选和分组。会话总览工具栏默认单行 = 状态分段 + 「筛选」Popover（项目 / 角色 / 节点 / 来源，按「全部已知卡片该维度 ≥ 2 个取值」判定有效，深链带入的无效果维度仍保留控件）+ `···` 视图菜单（分组 + 批量）+ 搜索；已生效条件用 `<ToggleChip>` 展示并可单独或一键清除（仍写回 `sp.*`，无第二套状态）；容器 `<= 680px` 搜索按需展开（`data-search-open`，空词 `Esc` 收起后按「搜索图标 → 筛选入口 → 视图菜单」回焦到第一个真正获得焦点的入口）。总览顶栏 `NewTopicButton` 与可见的同义直达入口去重：单角色时标签栏 `+` / 底栏「新建」即同义，桌面主屏和移动端底栏可见时都隐藏（侧栏收起也隐藏）；多角色时只在展开的桌面侧栏存在相同项目、角色和环境的选角入口时隐藏。顶栏 `+` 与侧栏新建目标相同时保留侧栏选角入口，侧栏收起或移动端底栏可见时保留选角色入口；分屏与移动端底栏隐藏时保留。

- **列表与网格单停靠点漫游**：`@helmx/ui` `useArrowItemNavigation({ itemSelector, rowSelector, rowActionSelector, orientation: 'vertical' | 'grid', roving })` 用方向键在真实可聚焦项间移动焦点；`roving: true` 时容器只保留一个 Tab 停靠点（WAI-ARIA composite：初值取 `aria-current="page"` 项，之后跟随焦点）。`<List>` 与 `<CardGrid>` 默认启用 `keyboardNav = true` 单停靠点漫游，`→` 步入行尾/卡片操作区（`tabIndex=-1`）、`←` 返回主触发器；侧栏三个空间（会话工作集 / 视图 / 设置）与会话总览卡片网格同样遵循该契约；带修饰键的事件（含 `Alt+↑/↓`）一律不拦截。
- **弹层焦点归还**：Radix ≥ 1.3 的模态关闭只回焦 `DialogTrigger`，Helmx 的路由弹窗没有 `DialogTrigger`；`DialogContent` / `ModalDialog` 统一经 `useDialogFocusReturn` 记录打开前的焦点元素并在关闭时归还（消费方 `onCloseAutoFocus` 调 `preventDefault` 可接管）。
- **详情弹窗首焦点与快捷提交**。`ModalDialog` 默认聚焦容器并播报标题。表单传 `initialFocus="first-field"` 聚焦正文的首个可用字段。`onSubmit` 处理 `Mod+Enter`，调用方复用保存按钮的校验和在途保护。`Esc` 与快捷提交均避开 IME 组合输入。
- **跳转链接、可滚动区与缩放画布**：`App` 首个 Tab 停靠点是「跳到主内容」（聚焦 `<main tabIndex=-1>`）；长滚动阅读容器（`.timeline-scroll`、`.workbench-body`、`.preview-modal-body`、`.skill-reader-scroll`）与 `<ZoomPanStage>` 均为 `tabIndex={0}` + `role="region"` 停靠点，聚焦后分别支持 `PageUp`/`PageDown` 翻页与四向方向键平移。
