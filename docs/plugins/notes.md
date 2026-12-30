# 笔记（`builtin:notes`）

`builtin:notes` 为 Helmx 提供内置的个人「笔记」助手（受管角色 `notes` + 受管技能 `notes`）、配套「笔记库」全屏浏览与轻量编辑视图（`screen:builtin:notes/library`），以及 `Mod+K` 全局秒搜能力。所有笔记以纯 Markdown 文件落盘在独立 Vault 目录中，无私有数据库锁死。

## 为什么好用 / 适用场景

- **短笔记不扩写、长碎念保留原话**：内置防 AI 味记录规范——40 字以内的短句、灵感或纯代码片段原样轻润色落盘，绝不硬扩写成冗长模板；大段口语碎念提炼重组后，在文末以纯标准 Markdown 段落 `### 原始记录` 保留原话，阅读与编辑完全一致、自由增删改。
- **左看克制目录树、顶层单层工作区标签、无框阅读与纯所见即所得原地编辑**：`screen:builtin:notes/library` 声明了 `workspaceTabs: { keyParams: ['vault', 'path'], requiredKeyParams: ['path'], itemIcon: 'file-text', titleParam: 'path' }`——在主舞台（`multiDocHosted === true`）下彻底取消嵌套内部标签栏，列表页与每篇打开的笔记直接作为宿主顶层 `WorkspaceTabBar`（移动端在标签切换器的「已打开」列表中展示）的平级标签与对话并列展示，依托 `ScreenWindowStage` `<Activity>` 有界保活草稿、`scrollTop` 与基于 `@helmx/ui` `<MarkdownEditor allowSourceMode={false} />` 的纯所见即所得编辑体验及 Undo/Redo 历史，并经共享 SWR 缓存（`notes-cache.ts`）在多个保活笔记标签间去重同步目录树与 `meta.rev`（仅在非宿主的独立渲染模式下保留内部 `<TabStrip variant="panel">` 回落体验；右侧分屏中每篇笔记同样是独立右舞台标签，各帧以自身文档参数挂载，互不串写）；左侧目录树与库内筛选框通过 `<Screen sidebar>` 托管至宿主侧栏，目录默认折叠（仅当前打开笔记祖先目录与搜索命中自动展开），文件行省略冗余图标为标题留出最大空间；顶栏右上角在列表页提供「新建笔记（`N`）」（空库/空目录空态及 `Mod+K` 命令面板同步直达，新建落盘纯净标准 Markdown 的 `未命名.md` / `Untitled.md` 并在新固定标签打开并聚焦标题），列表主舞台以单行 `28px` 范围抬头收口目录面包屑与库内搜索；单篇笔记文档标签的顶栏右侧在阅读态收口「大纲」浮层、「编辑（`E`）」与统一 `...` 笔记菜单（「问 AI（`A`）/ 历史版本 / 复制全文 / 复制路径 / 移动到 / 重新加载 / 新建笔记 / 笔记助手 / 全部笔记 / 删除」，`<= 680px` 窄屏与移动端自动折叠为 `28px` 紧凑纯图标按钮），文档正文标题独占整行宽度零按钮争抢；**右侧分屏文档帧不再重复标题**（标签标题与正文 H1 已命名该笔记）：帧顶栏经 `<Screen headerLeading>` 接管宿主标题区，左侧为「笔记库」与「目录」（`folder` 图标，与 `list-tree` 大纲区分），右侧仍是大纲 / 编辑 / 更多；手机紧凑覆盖层合并顶栏只保留返回、文档标题、大纲、编辑、更多与 `[N]`，「目录」收入 `...` 菜单并锚定该按钮弹出同一棵可选目录树（「全部笔记」保持原位，不重复放笔记库入口），保存冲突 / 失败提醒始终可见；详情页去掉 `<MonoId>` 与底部分割线；进入编辑态时自动固定当前宿主标签（`pinTab`）并无缝过渡为与阅读态字号一致（`24px` 桌面 / `20px` 窄屏，自动换行）的无框纸面原地标题编辑：**文件名即标题、内容即标准 Markdown**（修改标题在失焦、`Enter`、`Cmd/Ctrl+S` 或「完成」时原子执行 `builtin:notes.rename`，自动校验非法文件名字符、原地替换当前标签与 URL，并自动重写同库引用该篇的相对链接），**零 YAML Frontmatter、零特殊分段**；标题输入框按 `Enter` / `ArrowDown` 跳入正文（正文首行 `ArrowUp` 回到标题），所见即所得模式直接粘贴 Markdown 文本自动解析渲染为富文本节点（选中文字粘贴 URL 自动转为链接、代码块内保持纯文本粘贴，附件/图片在光标处精确插入），长笔记编辑态同步保留「大纲」浮层，输入防抖自动静默保存（`800ms`）并在切标签隐藏或关闭标签守卫（`onBeforeTabClose`）前自动刷盘，顶部右侧展示静默保存状态（`<= 680px` 仅保留告警/错误态）、「完成（`Esc` / `Ctrl+Enter` / `Cmd+Enter`）」与 `...` 菜单（`Cmd/Ctrl+S` 立即刷盘并留在编辑态）；助手回合结束后静默刷新列表与干净标签页，绝不覆盖编辑中的草稿。
- **多笔记本（Multi-Vault）跨节点平权挂载与无侵入语义**：除默认笔记库（`id: 'default'`，可配置节点和目录）外，支持通过侧栏顶部「笔记本切换器」或 `helmx notes add-vault <path> [--node-id <nodeId>]` 原位关联本机或任意已注册在线远端节点（POSIX / Windows）的文件夹（如 Obsidian 库、远端项目文档目录），享受 100% 同等读写、新建、编辑、删除、Git 历史与流式附件能力；挂载绝不自动创建 `inbox/topics/projects/assets` 子目录或执行 `git init`，取消关联仅移除注册记录、绝不删除磁盘文件，并按**同一 `nodeId`** 拒绝重复及父子目录嵌套重叠（`409 notes_vault_overlap`，不同节点允许相同路径）；远端节点离线时单库操作与 `@` 引用解析 0ms 快速返回 `409 node_offline`（绝不静默回退本机），同时完整保留 SQLite FTS5 缓存行、`@` 补全与 `Mod+K` 跳过离线库且节点重连后自动恢复同步。
- **统一 `@` 笔记引用补全与上下文解析**：在对话输入框输入 `@` 即可跨全部可用笔记本实时补全笔记（注册 `note-references` 补全源与 `helmx.context-resolver` 能力），选中即附着结构化 `ContextReference` 胶囊，发送时由内核预算内解析注入；长笔记超出单条预算时按完整行截断（避免劈裂末行丢失半行），并附带精确 `offset` 续读命令、剩余未注入章节的单行有界 `H1–H3` 大纲（最多 12 条且 `<= 512B`）及 `read_text` 和 `grep` 提示；带 `range` 和 `expectedRevision` 的章节引用在未超预算时诚实保持 `truncated="false"` 并以中性 `contextHint` 提示标注范围。阅读态点击「问 AI（`A`）」以及阅读/编辑态划词点击「问 AI」同样携带结构化笔记引用打开「问 AI」弹窗（不自动发送）。
- **附件闭环与 `assets/` 边界**：支持阅读态相对图片认证预览 + Lightbox、非 `.md` 附件拦截下载与文末附件条，以及编辑态工具栏选择 / 剪贴板粘贴 / 拖拽上传（自动落盘至 `assets/YYYY-MM/` 并插入相对 Markdown 链接）；底层强制魔数嗅探 MIME 与安全边界 containment，SVG/HTML 等非安全类型强制 `application/octet-stream` + `attachment` 下载。
- **零模型工具税与三端平权可达**：`vaults` / `add_vault` / `update_vault` / `remove_vault` / `index` / `watch` / `search` / `read` / `read_text` / `grep` / `edit` / `create` / `import` / `save` / `rename` / `delete` / `create_folder` / `rename_folder` / `delete_folder` / `capture_conversation` / `history` / `revision` / `init_git` / `list_assets` / `download_asset` / `import_asset` / `delete_asset` / `complete_notes` 等业务动作均声明为 `visibility: 'public'` 且 `exposeToPrompt: false`——不向模型注入多余直投工具或系统提示词负担，同时在 Web 笔记库、HTTP `/api/actions`、`run_action`、工作流与 `helmx notes *` CLI 全端一致可用；推荐在各类会话（含 `notes` 角色对话）中优先串联 `builtin:notes.*`（`search` / `index` → `grep` → 分页 `read` → `create` / `edit` / `save` / `rename` / `delete`）以即时保持 FTS5 索引、反链与 CAS 一致；在 `notes` 对话中直接用内核 `read` / `write` / `edit` 工具改动默认库时，回合结算（`onTurnSettled`）亦会自动增量对账 FTS5 。
- **插件隔离 SQLite FTS5 全文检索与标准 Markdown 反向链接**：索引完全隔离在插件自有数据目录 `<ctx.dataDir>/notes-index.sqlite`（绝不污染内核 `state.sqlite`，磁盘 `.md` 仍是唯一真源，损坏或版本变更自动重建）。采用混合检索（`>=3` 码点走 FTS5 `trigram`，`1~2` 码点短中文词走参数化 `LIKE`）统一驱动 `notes.search`、`Mod+K` Omnibox 与 `@` 补全；仅解析纯标准 Markdown 链接（同库相对 `.md` 与跨库 `screen:builtin:notes/library?vault=...&path=...`，零 `[[WikiLink]]` 负担），阅读态底部安静呈现「提及此篇的笔记 (N)」，编辑态输入 `[[` 可直接搜索并插入笔记链接。在空行输入 `/`，选择「插入笔记链接」也可搜索并插入。两个入口都可输入 `笔记名#章节关键词`，为选中的章节插入带标题锚点的 Markdown 链接。通过 `/` 打开选择器后，也可点笔记旁的「选择章节」按钮。
- **AI 原生静默对话沉淀（`/capture`）、阅读/编辑统一划词问 AI、只读 Git 历史与手动初始化**：从会话右上角的「···」选择「沉淀到笔记」，或在输入框输入 `/capture`。插件在后台将当前 `/clear` 后的对话（丢弃原地改写覆盖的轮次，头+中+尾预算裁剪并显式标注省略，完整保留 20+ 轮中段结论）连同工具调用 + 截断结果组成的验证证据（按 `toolCallId` 合并、不吞整段日志、不含 thinking）通过 `ctx.host.completeText` 提炼为纯标准 Markdown 笔记——提示词要求只记录多次反转后的最终状态、把未确认/失败回合标为待定、无工具输出支撑的说法写明「未验证」（模型是否遵守属模型行为，CI 只断言材料边界与引用校验），文末附标准引用链接 `> 来源：[对话 #<id>](conversation:<id>?entry=<lastEntryId>)`（`lastEntryId` 为材料内经选择器确认的最新 entry，缺失时退回整篇 `conversation:<id>`）与经服务端校验的 `· 验证证据：[entry <id>](conversation:<id>?entry=<id>)（…）`（只接受材料中真实存在的 entry，模型编造的引用被丢弃；点击在会话预览中定位 `?entry=` 对应的条目）并轻通知提示；阅读态在顶栏右侧提供紧凑 `28px` 大纲浮层（内置文档标题「回到顶部」入口、打开自动居中当前章节、移动端触控行高与防软键盘弹出保护）；阅读态与编辑态划词统一提供「问 AI」（桌面拖选贴选区防溢出悬浮、触屏长按或系统选词固定底部停靠避免与系统选区菜单冲突），不再提供独立的选区 AI 改写或专用差异采纳卡片——编辑态划词点「问 AI」时会先保存当前标题与正文，保存成功后退出编辑回到阅读态并携带选区引用打开「问 AI」弹窗（不自动发送），若保存或重命名失败则保留编辑态并提示错误；编辑态支持分层 `Esc`（先关 `[[` 补全/查找替换栏/链接编辑/代码块语言等浮层，最后保存并返回阅读态）；文档顶栏统一 `...` 菜单提供跨节点只读 Git「历史版本」抽屉（`git show` + `expectedSha256` CAS 恢复，绝不执行 `git checkout`/`reset`），`init_git` 仅初始化仓库，用户自行用 Git 提交版本；收件箱定期整理直接由 `notes` 助手的交互引导模板「整理笔记」承载，先列方案确认后再动手。

## 在其他插件里选择笔记

Notes 通过 `builtin:profile/resource-picker` 给角色资料提供单篇或多篇笔记的引用选择。另提供 `builtin:notes/picker` 插槽。项目资料用它批量添加笔记，也用它替换单篇笔记。在[项目总览](projects.md#一边聊天一边对照)的「参考资料」中可直接打开已关联的笔记、目录或整库。插件可通过 `@helmx/plugin-client` 的 `PluginSlot` 嵌入该选择器。`NotesPickerProps`、`NoteSelection`、`NoteChoice` 和 `NoteScopeChoice` 类型由 `@helmx/plugins/notes/contracts` 导出。

```tsx
<PluginSlot name="builtin:notes/picker" mode="single" fallback={<span>笔记选择器不可用</span>}
  slotProps={{ value: choices, onChange: setChoices, multiple: true, disabledIds, onValidityChange: setValid }} />
```

`mode="single"` 表示只挂载一个选择器。`multiple` 控制笔记多选，默认单选。`value` 保存选中项，`onChange` 返回包含整篇笔记引用 `reference` 和所在节点 `nodeId` 的数组。`disabledIds` 可传入不可选的引用 ID，用 `disabledReason` 说明原因。通过 `onValidityChange` 同步选择是否可用。刷新中、选择失效或选择器卸载时，该回调返回 `false`。保存时还需检查数量与命名。

默认只返回单篇引用，多选时可以勾选目录下的全部匹配笔记。要像[项目资料](projects.md#引用笔记库和目录)一样添加整库或目录，请传 `includeScopes: true`，用 `NoteSelection[]` 保存选中项。`NoteScopeChoice` 带有 `kind: 'noteScope'`、`vault`、`bindingId`、`nodeId`、`vaultPath`、`folder` 和 `label`。整库的 `folder` 为空字符串。`disabledScopes` 可声明已有范围。搜索会保留已有选择，在此模式下搜索期间只可新增具体笔记。

搜索结果最多展示前 100 条，有更多结果时会提示缩小范围。离线库和不可用目录不能勾选。笔记库被移除、改换目录或离线时，可点「移除不可用项」保留其他库的选择。节点重新上线后会自动重新检查。

## 快速上手

### 1. 打开助手与使用交互引导词

1. 在左侧栏点击「**笔记**」。`notes` 角色默认不启用 `restrictToCwd`。默认笔记库路径由 Notes 配置决定。
2. 待命页预置 4 条带交互变量槽位的引导词：
   - **记笔记**：`记一下：\n{{内容}}`
   - **剪藏摘录**：`提炼以下内容要点存入 inbox（出处：{{出处=无}}）：\n{{原文内容}}`
   - **整理笔记**：`扫描 {{笔记本=默认笔记库}} 中 inbox 最近 {{范围:7天|14天|30天}} 的笔记，围绕 {{关注方向=全部主题}} 结合已有目录结构给出合并、归档与互链建议（先列方案，等我确认后再移动或修改）。`
   - **检索笔记库**：`在笔记库中检索与「{{关键词或问题}}」相关的笔记与文档，汇总结论并附上文件链接。`

### 2. 浏览笔记库与 `Mod+K` 秒搜

- 点击左侧栏或快捷入口的「**笔记库**」（`#/views/builtin:notes/library`），或按 `Mod+K` 执行「**打开笔记库**」。
- 在 `Mod+K` 输入笔记标题、路径或正文关键词，直接命中 Vault 内可见 `.md` 文件并统一深链直达笔记阅读视图（`?path=<encoded>`）。
- 阅读单篇笔记时，按 `A` 或从笔记菜单打开「**问 AI**」。阅读或编辑正文时，也可以选中文字后点击「**问 AI**」。编辑态会先保存标题和正文，再回到阅读态。保存或重命名失败时，编辑器保留草稿并显示错误。
- 「问 AI」在当前笔记上方打开独立草稿，项目、角色和模型沿用普通新话题的默认值。切换项目时使用目标项目的默认角色和工作区，保留问题、引用和附件，其他草稿不受影响。关闭有修改的草稿时需要确认。首发失败可原地重试，已创建的会话和已上传的附件会复用。发送成功后在弹窗中继续正式会话，关闭预览回到原笔记。「笔记助手」仍单独打开 `notes` 角色的会话或待命页。
- 划选的文字作为独立引用显示在输入框上方。能唯一定位时附上行号，否则仅标明笔记来源。发送时只附上所选文字，保留笔记预览入口。输入框获得焦点，等用户输入问题并发送。
- 常用快捷键（仅在笔记库面板激活、无弹窗遮挡且焦点不在输入区时响应单键）：
  - **`N`**：新建笔记并直接进入编辑态（自动聚焦标题栏，标题栏按 **`Enter`** 跳入正文）；
  - **`E`**：阅读态进入编辑模式（自动聚焦正文；阅读态不提供双击进入编辑，双击仅做系统选词）；
  - **`A`**：阅读态就当前选区或整篇笔记问 AI；
  - **`H`**：阅读态打开当前笔记的 Git 版本历史面板；
  - **`Mod+G`**：阅读态与编辑态均可一键开关文档大纲浮层（含标题筛选与章节跳转）；
  - **独立空行行首 `/`（复杂块命令菜单）**：快速插入表格、5 种 GitHub Alert 提示框（Note/Tip/Important/Warning/Caution）、Mermaid 图表、代码块（自动弹语言选择）与上传附件；简单块（`# ` / `- ` / `1. ` / `> ` / `[ ] ` / `---`）直接手打 Markdown 语法即可，路径输入（如 `/root/code`）与行中 `/` 不误触；
  - **表格内 `Tab` 与上下文操作栏**：表格末格按 `Tab` 自动追加新行并聚焦首格（普通 `Enter` 跳出表格）；光标位于表格内时顶部自动显示紧凑表格操作栏（插行/插列/删行/删列/整列左中右对齐落盘/删表，带表头行保护）；
  - **`Mod+F` / `Ctrl+H`（macOS `Cmd+Option+F`）或编辑态 `...` 菜单「查找与替换」**：编辑态打开粘性文内查找与替换栏（支持区分大小写 `Aa`、上/下一个跳转、单个替换与单次可撤销事务的全部替换，以及折叠预览代码块自动展开；阅读态保留浏览器原生查找）；
  - **`Mod+Shift+K` / 代码块与任务项结构快捷键**：编辑态 `Mod+Shift+K` 开关链接浮层（支持编辑地址与显示文字、一键打开链接）；任务列表项内 `Mod+Shift+Enter` 勾选/取消勾选；代码块内支持 **`Mod+Enter` / `Mod+Shift+Enter`** 任意位置跳出、末尾**三连 `Enter`** 自动清理尾空行跳出、文首/文末边界 **`↑` / `↓`** 自动补段落跳出、点击代码块下方空白画布跳出，以及空代码块按 **`Backspace`** 还原为普通段落；`Mod+Shift+V`（macOS 亦支持 `Cmd+Option+Shift+V`）纯文本粘贴自动跳过 Markdown 解析；选区工具栏提供行内格式和「问 AI」。工具提示随平台显示行内/历史快捷键（`Mod+B/I/E`、`Mod+Shift+K`、`Mod+Z/Shift+Z`）展示平台自适应提示；
  - **`Esc`**：编辑态立即刷盘保存并返回阅读模式（保存失败或冲突时留在编辑态显示错误）。`Esc` 依次关闭编辑器内的浮层、收起「问 AI」选区栏，最后保存并退出编辑；
  - **`Ctrl+S` / `Cmd+S`**：编辑态立即手动刷盘并留在编辑模式（同时支持 `800ms` 静默自动保存与切标签前自动刷盘）。

### 3. 长文阅读与修改

- 阅读和编辑与会话正文共用同一套阅读标尺：正文字号、正文宽度与左右留白均随会话一致，切换阅读与编辑时正文左右边界不跳动。阅读时选中文字后按 `E`，编辑器会尝试保留选区。点击正文后按 `E` 可在附近继续编辑。完成编辑时回到原来的阅读位置。
- 在编辑态按 `Alt+↑` 或 `Alt+↓` 可上移或下移段落及列表项，子项会一同移动。对单段选区输入左括号或左引号，会在两侧加上配对符号。
- 在章节标题旁折叠内容或复制章节链接。嵌套列表也可折叠。关闭后重新打开笔记，会恢复当前浏览器记住的位置。章节链接、搜索命中和反链会优先跳到指定位置，并展开挡住目标的内容。
- 在桌面悬停或用键盘聚焦笔记链接，或在触屏点按链接，可以预览整篇笔记并用大纲跳转。有章节或行号的链接会先定位到对应位置。桌面点击链接或在预览中选择「打开笔记」，进入正式阅读页。
- 反链列出引用原文、来源笔记和所属小节。搜索或点击反链会尽量跳到原文。带版本校验的定位在文件内容发生变化后会提示位置已失效。
- 输入 `@笔记名#` 可查看该笔记的章节。继续输入章节关键词并选中一项，只把所选范围交给助手。助手可通过引用链接回到正文。文件修改后，重新选择章节即可引用当前版本。
- 在引用预览中可只读查看笔记的已保存正文。整篇引用显示全文，章节引用仅显示 `range` 指定的行。预览检查所引用的版本和行号。版本变化或行号越界时会提示位置失效，仍可选择「打开笔记」查看原笔记。在宿主提供该操作时，也可选择「在工作台打开」。
- 文件在打开后发生变化时，可从笔记菜单查看差异。保存发生冲突时，「对照改动」可切换查看磁盘内容和自己的草稿，分别与编辑基准比较。选择覆盖时，Helmx 在文件所在节点写好临时文件后校验刚才对照的 SHA-256，再执行原子替换。每次替换重试都会复核。外部编辑器可独立写盘，在最后一次校验与文件系统替换之间仍有竞争窗口。

## 与 AI 一起修订笔记

打开已有笔记，或在一条完整回答的操作栏或上下文菜单选择「转为笔记」，保留回答的 Markdown 原文。需要提炼整段会话时仍可使用 `/capture`。也可以让助手「创建并打开一篇笔记」。主会话在前台且工作台空闲时可自动展示，其他情况下可从创建步骤打开。

`notes.create` 和 `notes.edit` 在会话的执行过程中显示为普通步骤，沿用宿主的变更详情。会话底部的「本轮变更」和工作台的「按轮」共用同一份清单。点击新建的笔记可预览正文，点击编辑过的笔记可按顺序查看每次差异。多次编辑合并为一项，增删行数按实际编辑累计。失败或未产生修改的调用不计入。不同库的同路径笔记用库 ID 区分。重名时使用自动编号后的文件名。引用绑定到写入时的节点和笔记库，重新挂载同名库后需要重新选择笔记。长路径笔记也能直接打开。引用到输入框时，超过 512 个字符的跳转地址会省略，资源标识仍保留完整路径和绑定。

1. 在阅读或编辑时选中文字。想立即讨论一处内容，点「问 AI」。想读完再一起反馈，点「批注」并写下问题或修改意见。
2. 继续选择其他段落添加批注。点底部批注数量核对原文、修改意见、删除批注或补充整体要求。批注草稿按库、路径和来源会话保存在当前浏览器，Markdown 文件只包含正文。启用内容保护或识别到疑似凭据时，当前输入只留在内存里，刷新前请先处理。
3. 核对目标会话。从会话打开文档时优先发回来源会话，也可以改选其他会话或新建笔记助手会话。点「发送」一次提交全部意见。发送前会先保存正在编辑的正文和标题，保存或投递失败时保留批注。
4. 在会话里查看答复。需要改动时可以明确写「把这两处都改到周二」，需要解释时可以写「这两处时间为什么不同」。AI 通过 `notes.edit` 修改原文后，可以在会话中查看该次改动。

单批最多 19 条批注，另一个引用名额用于复核笔记版本。每处选文最多 24 KiB，选文和文档定位信息合计最多 64 KiB。发送前会读取磁盘上的最新内容，逐条定位。选文与意见分开传递，未选中的同行文字不会随批注自动发送。助手仍可按需读取原文。接收消息时服务端再次检查该笔记的 SHA-256。原文无法确定、版本过期或远程节点离线时，先核对原文或恢复连接再重试。

可以在 AI 处理意见时继续编辑。文件已更新而本地还有草稿时，使用「对照改动」检查两边的内容。批量修改使用同一份编辑版本，任一项无法应用时整批不写入。保存与文件监听不会自动提交 Git。

## 核心能力与工作机制

### 1. 受管角色 `notes` 自举与防抢占保护

服务启动（`service.start()`）时初始化受管技能 `notes` 与默认笔记库。远端节点离线时，目录初始化等待该节点上线。

- **首次初始化**：若尚不存在 `notes` 角色，则创建默认 Vault 目录及 `inbox/`、`topics/`、`projects/`、`assets/` 四个子目录，并保存 `id: 'notes'`、`name: 'Notes'`、`managedByPlugin: 'builtin:notes'` 的受管角色（默认不启用 `restrictToCwd`，与 `assistant` 保持跨目录与跨节点平权；含防 AI 味 `SYSTEM.md` 与 4 条引导词）。
- **保留用户定制**。重启时保留受管角色的 `model`、`starters` 和 `SYSTEM.md`。远端挂载库在节点上线或重连后同步索引。
- **绝不抢占同名自定义角色**：若用户此前已自建同名 `notes` 角色（`managedByPlugin !== 'builtin:notes'`），插件只发出 warning 通知并完全保留用户原有角色不动。

### 2. 纯标准 Markdown 契约（零 YAML、零特殊分段）

内置极简纯函数模块（`packages/plugins/src/notes/note-markdown.ts`）：

- **文件名即标题 & 100% 标准 Markdown**：文件名（去掉 `.md`）是笔记标题的唯一真源，文件内容即正文（磁盘文本 === 阅读器文本 === 编辑器文本）；不写也不解析 YAML Frontmatter，不设 `tags` 或 `source` 结构化元数据字段，也不对文末 `### 原始记录` 做特殊只读切分；
- 修改标题统一走 `builtin:notes.rename` 原子重命名文件并自动重写同库相对 Markdown 链接，`git log --follow` 与 `revision` 跨重命名无缝可读历史版本；
- 自动为列表流与搜索卡片提取纯文本摘要（`excerpt`）与多行预览（`preview`），同时保持所有 `read` / `grep` / `edit` / `search` 命中行 / 反链引用行号与文件行 1:1 对齐（派生索引以仅去 BOM、折叠 CRLF 而不 trim 的源文本定位，行号即原始文件行）。
- **可定位的搜索命中与引用级反链**：`search` 每条命中附带首个命中词所在的 `line`（`endLine` 仅跨行时出现）与索引内容 `revision`（SHA-256），`target` 以 `&anchor=L<start>[-L<end>][&revision=<sha256>]` 让 Web 直达命中行并在内容变化后提示定位失效（仅标题/路径命中无 `anchor`）；`read` 的 `backlinks` 改为「每条引用出现一项」，携带链接所在的 `line` / `endLine`、实际引用原文 `excerpt`（过长时以链接为中心截取 ≤240 字符）与所属章节 `heading`，跨 Vault 深链同样可用，rename / edit / delete 后即时重建，不引入持久私有 ID（仅扩展派生索引并经既有 schema 版本失效重建）。

### 3. 跨节点路径安全、离线诚实语义与工作区边界守卫

- **有效 Vault 根目录与跨节点路由**：默认库（`id: 'default'`）由 Notes 配置中的 `vaultNodeId` 和 `vaultDir` 共同定位。更换节点时请同时指定目标节点上的绝对路径。外挂库清单 `{ id, label, nodeId, path, bindingId }` 持久化于私有 `sources` 文档。界面监听公开的 `meta.rev`，再通过 `vaults` 获取可见清单。全部文件、资产与 Git 操作统一经由共享跨节点底座 `ctx.host.scopedFs`、`ctx.host.scanNodeTree`、`ctx.host.withTargetLock` 与 `ctx.host.readOnlyGitHistory` 执行（跨 POSIX/Windows 路径规则，绝不对远端路径调用本机 `fs.realpath`）。
- **0ms 离线快速失败与 FTS5 缓存保留**：远端节点离线时，单库操作与 `@` 引用解析 0ms 直接返回 `409 node_offline`（绝不回退本机）；`NotesSearchIndex.syncAllVaults` 通过 `preserveVaultIds` 完整保留离线挂载库的 SQLite FTS5 与反链缓存行（卸载外部库或更换默认库来源时清理对应记录），同时 `complete_notes` 与 `Mod+K` Omnibox 跳过离线库而不阻塞在线库；前端对离线库展示清晰空态，节点经 `node.changed` 重连后自动增量同步并恢复界面。
- **显式 `Profile.restrictToCwd` 工作区守卫**：默认 `notes` 角色不设 `restrictToCwd: true`，具备与人类同等跨目录/跨节点挂载平权；当用户对任意沙箱角色显式启用 `Profile.restrictToCwd === true` 时，`add_vault`、`import` 与 `import_asset` 在任何文件系统 IO 前严格强制 **同 `nodeId`** 且目标路径词法与规范路径包含于 `conversation.cwd` 内，越界或跨节点一律返回 `403 path_outside_workspace`。
- **严格边界校验与流式附件**：只允许 Vault 内相对 POSIX `.md` 路径（拒绝 `..`、绝对路径、反斜杠与 `.` 开头隐藏项），所有读写删均由 `ScopedNodeFs` 强制规范路径 containment 拒绝逃逸符号链接（`403 notes_path_escape`）；保存要求 `expectedSha256` 乐观锁（`409 conflict`）与 `SecretStash` 脱敏；`GET /assets` 通过 `scopedFs.openBinaryStream` 按 `1 MiB` 分块流式输出（避免 20 MiB 单帧 Base64 堆峰值），按魔数嗅探 MIME 并对非 `inlineSafe` 类型强制 `application/octet-stream` + `attachment`。

### 4. 外部文件变更与草稿保护

节点定期上报健康信息时，Notes 跳过同一连接的重复通知。节点上线或更换连接时，只同步这个节点关联的库。离线和删除节点会释放对应监听。更换默认库路径时，Notes 会取消旧的默认库同步，清理该库索引，再初始化在线的新目录。仅修改角色显示名称不会触发扫描。选择器在后台复核库和目录时保留当前树和已选项，复核完成前暂停保存。

笔记库、目录树和单篇笔记共享 `builtin:notes` 的 `watch` 频道。页面通过一次性票据提交 `vault`，由服务端查挂载表，按库建立递归监听。主舞台和分屏订阅同一库时共用目录快照。页面隐藏后释放订阅，最后一个读者离开后释放监听和快照。连接恢复时先建立监听再核对磁盘，随后发送 `ready`。目录和正文都会重新校验，覆盖断开期间的变更。

- **目录与正文**。在 VS Code、Obsidian 或终端中保存、替换、移动和删除 Markdown 文件，或新建与移除空文件夹，均会触发更新。库内动作也进入同一批次。服务端合并连续事件，按路径核对内容摘要、全文索引和反链。目录结构变化会核对当前库，事件溢出时执行全库对账。频道只发送库内相对路径和刷新范围，正文仍通过 `read` 读取。
- **读取与校验**。`notes.index` 和 `notes.read` 接受 `--live`。有活跃订阅且快照就绪时，`index` 使用已同步的目录快照，`read` 直接读取磁盘正文并查询索引反链。手动刷新请求完整目录校验。`meta.rev` 继续通知库配置变化及未订阅时的操作。无需打开页面，`notes` 角色回合结束仍会触发默认库索引对账。
- **编辑保护**。阅读或没有未保存内容时可以静默更新。存在草稿时保留本地修改并提示冲突。文件删除或移动后保留已打开的内容。恢复连接后重新核对磁盘，离线期间可以查看上次获取的内容。保存继续使用 `expectedSha256` 校验。
- **Git**。保存只更新文件，外部变化只刷新派生数据。`init_git` 由用户显式发起，初始化后由用户管理提交。已有仓库可查阅历史和恢复历史正文。

### 5. 资源授权与委托范围

Notes 使用宿主传入的身份和委托链。单篇笔记和附件沿自身、所属库依次查权，节点权限独立检查。重新挂载同一路径也会换发 `bindingId`。授权给单篇笔记不会开放库清单或同级条目。路径按库内相对位置授权，直接文件操作拒绝通过库内符号链接访问其他路径。

| 入口 | 执行时检查 |
| --- | --- |
| `vaults`、`index`、`search`、`complete_notes`、反链和项目资料 | `vaults` 只返回可读库。`index` 和项目目录浏览要求库读权，并按单篇读权过滤。跨库检索、补全、反链及项目范围内的指定路径按单篇读权交付。共享索引是内部派生数据。 |
| `read_text`、`read`、`grep`、`history`、`revision`、`edit`、`save` | 按指定路径检查读写权。编辑和条件保存还会在文件锁内复核库绑定及写权。 |
| `create`、`import`、`capture_conversation`、`create_folder` | 新建要求库写权。每次分配笔记文件名都检查目标写权，包括重名后的编号。导入会话产物和提炼对话要求来源会话可读，在写入前复核。 |
| `rename`、`rename_folder` | 要求库、源和目标写权。移动前扫描可处理的 Markdown，无法读取待检查笔记、扫描被截断或任一反链不可写时终止。目录操作还检查每个后代文件。移动后按预检摘要进行条件改写。 |
| `delete`、`delete_folder` | 检查目标写权，目录递归删除检查库及所有后代文件。请求清理孤立附件时先检查候选附件，排除项只需可读。剩余笔记的引用扫描不完整时保留附件。 |
| `list_assets`、`download_asset`、`import_asset`、`delete_asset` | 按附件检查读写权，引用路径按笔记读权过滤。下载到会话还要求目标会话可读、可写。上传指定 `notePath` 时要求该笔记可写。强制删除还要求库管理权。 |
| `watch` 和 Web 监听频道 | 要求库及节点可读。按订阅者过滤变更路径，每次交付复核。撤销库或节点访问后，下一次交付失败，频道断开。目录刷新和溢出仍可发送不含文件名的通知。 |
| 库管理和 Git 初始化 | `add_vault` 要求 Hub 管理权，`remove_vault` 同时要求 Hub 和库管理权。`update_vault` 修改显示名称需库管理权。`init_git` 需要库管理权和节点写权。 |

**委托限制**

- 从任意文件路径导入笔记或附件需要 Hub 管理权、来源节点读权，并受调用会话工作目录限制。来源落在已挂载库中时再检查对应笔记或附件。Web 监听票据和 `/assets` 上传下载仅供已认证用户使用。下载流逐块复核，已发送的字节无法撤回。
- 需要在撤权后重新交付历史结果的受限工作流，应使用 `read_text` 和 `save`。宿主可以复核它们的原始笔记链、库绑定和节点。集合、动态命名、跨会话和多文件操作的主目标不能代表每个返回项，当前回执无法逐项复核这些结果。不要将这类回执委托给受限主体重放。
- 同库的 Notes 写操作串行执行。文件系统的创建、移动和删除接口只能在派发前复核。外部程序直接修改文件、策略在派发后变化或跨节点失败，仍可能导致部分文件已经变更。多文件操作不提供事务回滚，重试前应先核对磁盘与当前引用。Shell 和直接访问文件系统的可信代码另受执行环境约束。

## 动作与界面扩展点速查

### 公开动作、认证附件路由与动态 CLI（`visibility: 'public'`，`exposeToPrompt: false`）

本插件不暴露直投模型工具，以下公开动作均按需通过 `run_action`、HTTP `/api/actions/builtin:notes/<id>`、Web「笔记库」与动态 CLI 调用（保留路径安全与 CAS 乐观锁不变量；`create` / `import` / `read` / `edit` / `save` / `rename` / `capture_conversation`、`search` 命中项及 `index` 顶层均由服务端单源返回 `vault`、`nodeId` 与可直接用于聊天 Markdown 的 `target` 深链）：

| 动作 ID | 动态 CLI | 幂等 | 说明 |
| :--- | :--- | :--- | :--- |
| `vaults` | `helmx notes vaults` | 是 | 列出默认笔记库（`default`）与全部外挂本地/远端文件夹笔记本 `{ vaults: [{ id, label, nodeId, path, isDefault, exists, online }] }` |
| `add_vault` | `helmx notes add-vault <path> [--node-id <nodeId>] [--id <id>] [--label <label>]` | 否 | 无侵入挂载本地或在线远端节点目录为外挂笔记本（同节点拒重叠 `409 notes_vault_overlap`、不同节点允许同路径；受限角色校验同节点与目录边界 `403 path_outside_workspace`）并通知订阅该库的页面 |
| `update_vault` | `helmx notes update-vault <id> --label <label>` | 否 | 更新外挂笔记本显示名称（`label` 必填）并递增 `meta.rev` |
| `remove_vault` | `helmx notes remove-vault <id>` | 否 | 取消关联外挂笔记本（仅移除注册项、绝不删除磁盘文件）并通知订阅该库的页面 |
| `index` | `helmx notes index [--vault <id>] [--folder <dir>]` | 是 | 扫描指定本地或远端 Vault，返回 `{ vaultDir, notes, tree }`（`notes` 按 `modifiedAt` 倒序，`tree` 为非空可见目录树）；传 `folder` 时只返回该目录（含子目录）下的笔记与对应子树 |
| `watch` | `helmx notes watch [--vault <id>] [--timeout-ms <n>]` | 是 | 等待一次 Markdown 或目录变更，与 Web 共用按库核对的监听。默认等 30 秒，最长 300 秒，支持取消。返回 `changed` 或 `timeout`，附 `vault`、`nodeId`、`paths`、`tree`、`overflow`。溢出或两次调用之间有间隔时，用 `index` 核对当前状态 |
| `search` | `helmx notes search <query> [--vault <id>] [--folder <dir>] [--limit <n>] [--offset <n>]` | 是 | 基于插件隔离 `<ctx.dataDir>/notes-index.sqlite` 执行混合 FTS5 `trigram` + 短词 `LIKE` 跨库全文检索，返回 `{ hits, hasMore }`；每条命中带纯文本片段 `snippet`、首个命中词的原始文件行 `line`（`endLine` 仅跨行时出现；仅标题/路径命中时缺省）、索引内容 `revision` 与 `target`（`&anchor=L<start>[-L<end>][&revision=<sha256>]`）；可按目录前缀（`folder`）过滤并支持 `offset` 翻页（空查询的浏览模式同样分页） |
| `read_text` | `helmx notes read-text <path> [--vault <id>] [--offset <n>] [--limit <n>] [--editable]` | 是 | 只读正文及行号信息。用于引用续读，不刷新或返回反向链接。 |
| `read` | `helmx notes read <path> [--vault <id>] [--offset <n>] [--limit <n>] [--editable]` | 是 | 普通读取返回 Markdown、反链、分页元数据和全文 `sha256`；`backlinks` 每条引用出现一项（`vault` / `path` / `title` / `line` / `endLine?` / `excerpt` 实际引用原文 / `heading?` 所属章节 / `revision?`，按来源笔记修改时间倒序、同行号升序）。`--editable` 返回完整的 `行号 \| 正文`、`revision` 和可用的续读位置 `nextOffset`。 |
| `grep` | `helmx notes grep <path> [query] [--vault <id>] [--queries <json>] [--ignore-case] [--context-lines <n>] [--max-matches <n>]` | 是 | 单篇笔记内按字面子串（`query` 或多词 OR `queries`，禁用正则）精准定位 1-based 行号与上下文行，返回 `{ path, totalLines, matches: [{ line, text, before?, after? }], truncated }`（单行 `<= 500` 字符、总输出 `<= 32 KiB`、脱敏防护） |
| `edit` | `helmx notes edit <path> [--vault <id>] [--revision <rev>] [--edits <json>]` | 否 | 支持精确替换、整行替换或删除、定向插入、行范围内精确替换、最多 50 项的原子批量编辑和文末追加。按行操作必须传 `revision`。返回笔记库绑定 `bindingId`、精简差异 `diff`、是否发生写入 `replaced` 和可用的新版本。 |
| `create` | `helmx notes create [--vault <id>] [--folder <dir>] [--title <title>] [--content <md>] [--open-in-workbench]` | 否 | 免覆盖原子新建标准 `.md` 笔记（直接以可读标题命名 `<标题>.md`，冲突自动追加 ` 2`/` 3`；空目录默认写入默认库 `inbox/YYYY-MM/` 或外挂库根目录）、更新索引并通知订阅该库的页面。`openInWorkbench` 只用于从会话工具结果请求展示，命令行创建文件不会控制浏览器。 |
| `import` | `helmx notes import [sourcePath] [--artifact-id <id>] [--conversation-id <id>] [--node-id <id>] [--vault <id>] [--folder <dir>] [--title <title>]` | 否 | 免复述无损导入本机/远端节点 Markdown 或 UTF-8 文本文件（`sourcePath`，相对路径按当前会话 `cwd` 解析并校验 `restrictToCwd`）或对话产物（`artifactId`，与 `sourcePath` 互斥）至指定 Vault；100% 原样脱敏落盘、同步索引并返回精简元数据与 `target` 深链 |
| `save` | `helmx notes save <path> --content <md> --expected-sha256 <sha> [--vault <id>] [--expected-binding-id <bindingId>]` | 否 | 仅保存已有笔记。必须带全文修订，冲突报 `409 conflict`。建议同时传读取时的 `bindingId`，笔记库改绑时拒绝保存。脱敏原子落盘后更新索引并通知订阅页面 |
| `rename` | `helmx notes rename <path> [--title <title>] [--new-path <relPath>] [--vault <id>]` | 否 | 原子重命名或跨目录移动单篇 `.md` 笔记（拒绝非法文件名字符与重名冲突 `409 already_exists`）、双向重写同库入向与出向相对 Markdown 及 `assets/` 链接、同步 FTS5 索引并通知订阅该库的页面 |
| `delete` | `helmx notes delete <path> [--vault <id>] [--delete-orphan-assets] [--exclude-assets <json>]` | 否 | 安全删除单篇 `.md`、移除索引并通知订阅该库的页面；显式传入 `deleteOrphanAssets` 时仅检查/清理 `assets/` 内确认无其他引用的孤儿附件，返回 `deletedAssets` 与 `retainedAssets` |
| `create_folder` | `helmx notes create-folder <path> [--vault <id>]` | 否 | 在笔记库内新建目录（拒绝保留目录 `assets`/隐藏段与重名冲突 `409 already_exists`，空目录在 `index` 树中可见）并通知订阅该库的页面 |
| `rename_folder` | `helmx notes rename-folder <path> --new-path <newPath> [--vault <id>]` | 否 | 原子重命名或移动目录（拒绝移入自身子目录与重名冲突）、双向重写子树内外相对 Markdown 与 `assets/` 链接、同步 FTS5并通知订阅该库的页面 |
| `delete_folder` | `helmx notes delete-folder <path> [--vault <id>] [--recursive] [--delete-orphan-assets]` | 否 | 删除空目录（非空默认报 `409 folder_not_empty` 并返回真实 `{ noteCount, otherFileCount }`；显式 `recursive: true` 时递归删除并可选清理孤儿附件）并通知订阅该库的页面 |
| `capture_conversation` | `helmx notes capture [--conversation-id <id>] [--vault <id>] [--hint <text>] [--model <model>]` | 否 | 显式 `conversationId` 指定提炼来源，省略时使用当前会话。经 `ctx.host.completeText` 静默提炼来源会话 `/clear` 后对话（头+中+尾预算裁剪 + 工具调用/截断结果证据，支持语义重点 `hint`）为标准 Markdown 笔记：提示词要求记录反转后的最终状态、标注未确认/失败回合、无证据的说法写明未验证，文末附标准引用链接 `> 来源：[对话 #<id>](conversation:<id>)` 与经校验的 `· 验证证据：entry <id>（…）` 并更新索引（未配模型报 `409 model_not_configured`） |
| `history` | `helmx notes history <path> [--vault <id>] [--limit <n>]` | 是 | 跨节点只读查询单篇笔记的 Git 提交历史（返回 `gitAvailable`、`canInitGit`、`isOwnRepo` 与提交列表） |
| `revision` | `helmx notes revision <path> --rev <sha> [--vault <id>]` | 是 | 经跨节点只读 `git show` 读取指定十六进制提交 SHA 对应的笔记历史正文（严禁修改工作区，恢复走 `save` + `expectedSha256`） |
| `init_git` | `helmx notes init-git [--vault <id>]` | 否 | 当目标 Vault 尚未位于任何 Git 仓库内时初始化 Git 仓库，由用户自行提交文件（已在仓库内拒以 `409 notes_git_already_initialized`） |
| `list_assets` | `helmx notes assets [--vault <id>] [--note-path <path>] [--include-references]` | 是 | 列出目标 Vault `assets/` 下全部可见附件或指定笔记引用的附件（含磁盘存在状态与全库引用方及 `referenceScanComplete` 标志） |
| `import_asset` | `helmx notes import-asset <sourcePath> [--vault <id>] [--filename <name>] [--note-path <path>]` | 否 | 导入本地常规文件（`<= 20 MiB`，禁 `.md`，受限会话校验 `403 path_outside_workspace`）到目标 Vault `assets/YYYY-MM/` 并通知订阅该库的页面 |
| `download_asset` | `helmx notes download-asset <path> [--vault <id>] [--conversation-id <id>]` | 否 | 按 `GET /assets` 的目录边界和 MIME 规则读取附件，创建指定会话的产物，默认使用当前会话。返回 `artifactId`、`target` 和文件元数据。附件上限为 20 MiB。超过单产物上限 15 MiB 时可分段下载。第一段传 `limit=10485760`，第二段传 `offset=10485760` 和第一段返回的 `sha256` 作为 `expectedSha256`。文件改变时返回 `409 notes_asset_changed` |
| `delete_asset` | `helmx notes delete-asset <path> [--vault <id>] [--force]` | 否 | 安全删除目标 Vault `assets/` 下单个附件（拒绝符号链接叶节点）并通知订阅该库的页面；非 `force` 模式下先检查全库引用，若仍被引用或扫描不完整则报 `409 notes_asset_in_use` |
| `complete_notes` | `helmx notes complete_notes [--query <q>] [--limit <n>]` | 是 | 基于 `NotesSearchIndex` 跨全部可用笔记本检索笔记并返回带结构化 `ContextReference` 的 `@` 输入框补全项（空查询按最近修改时间倒序返回最多 50 项）；查询形如 `<笔记>#<章节>` 时改为列出最佳匹配笔记的 ATX 章节（后缀文本筛选，仅一次有界读取）：各章节共享笔记的资源 ID，`range` 记录起止行，`expectedRevision` 记录所读全文的 SHA-256，`label` 为 `<笔记>#<章节>`，`target` 附 `&anchor=L<start>[-L<end>]&revision=<sha256>`，章节范围止于下一个同级或更高标题之前 |

按行修改时，先用 `helmx notes read topics/计划.md --editable --offset 12 --limit 10 --json` 读取目标段落，再把返回的 `revision` 传给 `helmx notes edit topics/计划.md --revision <rev> --start 12 --end 14 --new-text '更新后的段落'`。批量编辑的所有行号都对应修改前的笔记。版本过期返回 `409 revision_conflict`，可用时附上当前版本和附近行。`expectedSha256` 仍可用于按内容校验，Web 所见即所得编辑器通过 `notes.save` 保存整篇草稿。

此外插件挂载两条默认 Bearer 认证保护（`public: false`）的二进制附件路由（`/api/plugins/builtin%3Anotes/routes/assets`）：

- `POST /assets?name=<filename>[&notePath=<relMdPath>][&vault=<id>]`：接收原始 `application/octet-stream` 流（20 MiB 硬上限，超限立即返回 `413 notes_asset_too_large`），经 `ScopedNodeFs.writeBinary` 写入本机或远端目标 Vault `assets/YYYY-MM/` 并返回 `201` JSON 元数据（含 `relativePath` / `markdownLink`）；远端离线报 `409 node_offline`。
- `GET /assets?path=<relPath>[&download=1][&vault=<id>]`：默认库严格限定 `assets/...`，外挂库允许读取库根内任意非隐藏非 `.md` 相对路径以便无侵入预览既有图片；经 `ScopedNodeFs.openBinaryStream` 按 `1 MiB` 分块流式返回并基于头部字节魔数嗅探 MIME，支持 `ETag` / `304 Not Modified`、`X-Content-Type-Options: nosniff` 与 RFC 5987 `Content-Disposition`；指定 `download=1` 或非 `inlineSafe` 类型（如 SVG/HTML/XML/文本）一律强制 `application/octet-stream` + `attachment`。

### 前端扩展点与全局搜索

- **[笔记选择器](#在其他插件里选择笔记)** 注册 `builtin:notes/picker`，通过 `notes-picker.tsx` 导出 `NotesPicker`，支持跨库检索、单选和目录联选。
- **侧栏入口**：`notes-assistant`（`order: 10`，指向 `conversation:profile:notes`）、`notes-library`（`order: 19`，`quickEntry: true`，指向 `screen:builtin:notes/library`）。
- **全屏视图**：`screen:builtin:notes/library`（`NotesLibraryScreen`，左侧栏顶部内置 `28px` 笔记本切换器及`<ModalDialog>` 关联/重命名/取消关联管理弹窗，通过 `usePersistedState` 持久活跃笔记本并与 `?vault=` URL 协同；按 `vault` 隔离编辑器会话与标签页避免同名相对路径冲突，切库前自动刷盘脏草稿；阅读/编辑态统一划词「问 AI」携带 `ContextReference` 打开「问 AI」弹窗且不自动发送，编辑态触发前先保存标题与正文、成功退出编辑回到阅读态，失败则保留编辑态）。
- **输入框 `@` 补全与上下文解析**：注册 `ctx.ui.composerCompleter`（`id: 'note-references'`，`trigger: '@'`，`priority: 80`，动作源 `complete_notes`）与 `ctx.provide(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID)`；默认库与外挂库都用 `kind: 'note'` 和绑定到节点、库实例及库内路径的资源 ID。重新挂载后需要重选。整篇引用读取当前位置的内容，章节按 `range` 和 `expectedRevision` 校验原文，冻结选区仅发送选中的文字。`target` 用于导航。整篇或章节超过预算时按整行截断，并提供 `builtin:notes.read_text` 和 `grep` 续读提示。
- **沉淀到笔记**。会话右上角「···」中的菜单项通过 `CONVERSATION_HEADER_SLOT` 注册（`notes-capture-menu-item`，组件 `ConversationCaptureMenuItem`）。它和 `/capture` 命令都调用 `capture_conversation`。菜单项在处理期间显示「沉淀中…」并禁用。完成后可从通知打开笔记，当前会话和分屏保持原样。失败时通知显示原因。
- **预览工具栏「转为笔记」插槽**：注册 `PREVIEW_TOOLBAR_SLOT`（`notes-preview-save-button`，导出自 `client.tsx` `PreviewSaveToNotesButton`），在产物与工作区 Markdown 文件预览工具栏提供一键转存（单库直接存入 `inbox/YYYY-MM/`，多在线库经轻量 `DropdownMenu` 选择目标库），完成后可一键打开目标笔记；停用插件后即时消失。
- **命令面板**：全局入口 `open-library`（「打开笔记库」，指向 `screen:builtin:notes/library`）与 `create-note`（「新建笔记」，指向 `screen:builtin:notes/library?create=1`），会话命令 `capture-conversation`（`/capture`），以及 3 条 `screenIds: ['library']` 上下文命令：`view-all-notes`（重置筛选查看全部笔记）、`view-inbox`（筛选收件箱 `?folder=inbox`）与 `open-assistant`（打开笔记助手 `conversation:profile:notes`）。
- **全局搜索与空态推荐**：提供 `helmx.search` 能力（含 `meta`、`search` 与空态 `suggest`）——跨全部可用笔记本检索与推荐，外挂库副标题带笔记本名称前缀，命中深链在非默认库携带 `?vault=<enc>&path=<enc>`，停用即时释放。


### `/capture` 的材料边界与评测样本

材料由与 `/handoff` 共用的纯函数 `selectConversationEvidence`（[`packages/plugins/src/conversation-evidence.ts`](../../packages/plugins/src/conversation-evidence.ts)，仅依赖 `@helmx/protocol` 类型）统一产出，保证两条提炼路径看到同一段诚实历史：

| 边界 | 行为 |
| :--- | :--- |
| 范围 | 切到最后一个 `pi.reset`（`/clear`）；内核已隐藏被原地改写（`helmx.rewind`）覆盖的轮次与 `pi.system`，函数对原始条目再次防御性丢弃；最多回溯 5000 条，超出时在材料说明中写明「更早历史未加载」 |
| 不泄漏 | 全部文本经 `ctx.host.redact`，工具参数与键先经 `redactJsonValue` 逐值脱敏再序列化（含引号/反斜杠的秘密不会因 JSON 转义漏匹配），工具名同样脱敏；thinking 块永不进入材料；`pi.compaction` 只计数不采用其摘要文本 |
| 工具证据 | `toolCall` 参数（≤240 字符）与结果按 `toolCallId` 合并为一个单元，结果头尾裁剪（≤600 字符）并标 `truncated` / `sourceChars`，内核截断标记改写为紧凑标记；`isError` 结果保留 `ERROR:` 前缀；合并单元渲染在结果出现的位置（并行结果乱序返回时 entry 锚点仍按时间递增，调用条目保留在 `callEntryId`），没有结果的调用标 `pending` |
| 预算 | 以**用户轮为块**选择。最新一块先从末尾向前按预算保留：最新用户单元是唯一不可丢弃的单元（最多占一半预算，超出裁剪并标 `truncated`）；最终答复放不下时裁剪进剩余空间，中间预告放不下即停；块内工具结果按单轮配额（预算 10%，至少一条）只取最新的几条、其余折叠成一个缺口；只有工具结果的窗口强制保留最新一条。再按头部 25% + 尾部 40%、中间向外交错补块。按渲染后精确计费（规范头部 + 正文 + 分隔符 + 省略标记），超限先整块移除最靠中部的段（段内若含最新用户单元只释放其余单元）、再让出工具后对话，保证 `transcript.length ≤ maxChars`（修剪回归：中文 3 轮/38 条样本在 32 000 / 16 000 UTF-8 字节下最新用户 entry 与最终答复都在、渲染 ≤ 上限）。回归实测：4 998 条「输入→调用→结果」在 48 000 / 6 000 / 1 200 下 47 907 / 5 898 / 1 134；100 轮上下文后最新一轮 80 条工具输出的「撤销」在 48 000 下 47 919（7 条最新工具结果、3 个缺口），撤销在 48 000 / 6 000 / 1 200 下都在；一条输入后 15 条各 4 310 字符的续写回复在 48 000 / 6 000 下 44 443 / 5 561（最新输入与最终答复保留、其余显式省略）；`maxChars: 200` 下两条长输入只留最新（裁剪），「预告 + 短工具结果」的短轮为 127，只有工具结果的窗口保留最新一条且不抛错 |
| 未确认 | 调用保持活动直到结果返回或本轮以终止回复/失败收尾：原地 steer 插入的 `helmx.input` 不会丢掉未返回调用，并行调用只回一个也识别，开关工具证据均如此；工具调用前的预告文本标 `interim`，不算最终回复。本轮收尾时仍未返回的调用标 `abandoned`（渲染为「abandoned」，不算待返回，也**不可作为证据引用**；其迟到结果单独成单元），直到对话末尾仍未返回的才是 `pending`。`error` / `aborted` 回合（部分回复不进材料）、尾部未答问题、未返回与已放弃的调用写入 Material notes，提示词要求标为待定而非结论 |
| 证据引用 | 模型输出 `evidence[{entryId, note}]`（≤12 条、每条 ≤120 字符），服务端只保留材料中真实存在的工具结果 entry，笔记文末渲染 `· 验证证据：entry <id>（…）`；无工具证据时 Material notes 明示 `Tool evidence available: none`，提示词要求把验证说法写成「未验证」 |

**评测样本**（[`packages/plugins/test/notes-evidence-samples.ts`](../../packages/plugins/test/notes-evidence-samples.ts)，与真实 `getConversationDetail` 条目同形）：

| 样本 | 场景 | 确定性断言（CI 必跑） |
| :--- | :--- | :--- |
| `multi-reversal` | 缓存方案 Redis → 本地 LRU → Redis 7 两次反转，先失败后通过的验证，尾部夹带密钥 | 时间顺序保留；预算 1 200 时头部原决策、尾部最终状态与通过的验证（entry 31）都在，更早的失败验证随中段一起省略并标注；预算 2 400 起两次验证都在；失败结果 `isError`；密钥与 thinking 不泄漏 |
| `rewind-rollback` | `/clear` 前旧结论、一轮被原地改写、一次上下文压缩 | 旧结论与被改写轮次不出现；压缩只计数、不采用摘要 |
| `unconfirmed-tail` | 提案未批准、回合报错、尾部问题无人回答 | `pending = unanswered_input`；报错回合为占位（部分回复不进材料）且错误信息脱敏 |
| `pending-ask` | `ask_user` 没有结果 | `pending = pending_tool_call`；不开工具证据时同样识别，结果返回后即不再挂起 |
| `long-trim` | 60 轮穿插被截断的工具日志 | 总量不超预算；头、中段关键结论、尾都在；工具日志头尾裁剪并标 `truncated` |
| 审查回归（同文件内联） | 5 000 条短 `ok` 输出、4 998 条「输入→调用→结果」、100 轮后最新一轮 80 条工具输出的「撤销」、一条输入后 15 条 4 310 字符的续写回复；并行调用只返回后者；结果乱序返回；预告文本后没有最终回复；原地 steer 落在调用与结果之间；`maxChars: 200` 的两条长输入、「短旧输入 + 长最新输入」、「预告 + 短工具结果」短轮与只有工具结果的窗口；`input→call→final reply` 的放弃调用；含引号/反斜杠的秘密出现在参数键、值与工具名 | `prepareConversationTranscriptForCapture(...).transcript.length` 严格 ≤ 预算，最新用户约束在所有预算下保留、最新一轮的末尾答复优先，工具只保留单轮配额内最新的几条；`200` 兜底只留最新输入（标 `truncated`）且计入首部缺口，空选区不抛错；并行未返回仍标 `pending`；entry 锚点按结果位置递增且保留 `callEntryId`；预告 + 结果 → `unanswered_input`（两种模式）；steer 不丢未返回调用、`maxTurns: 1` 只选最新用户轮；放弃调用标 `abandoned`、不进 `evidenceEntryIds`、迟到结果不合并；序列化前脱敏无泄漏 |

以上样本在 [`notes-capture.test.ts`](../../packages/plugins/test/notes-capture.test.ts) 与 [`conversation-evidence.test.ts`](../../packages/plugins/test/conversation-evidence.test.ts) 中以**确定性测试**断言材料选择；「模型是否真的把反转后的最终状态写对、把无证据的说法标为未验证」属于模型行为，不在 CI 断言——需要人工评测时，把样本条目按真实对话逐轮发送到任意会话后执行 `helmx notes capture --conversation-id <id>`，对照样本的 `expectations` 逐条核对笔记正文。

## 配置、数据边界与停用语义

| 配置项 | 类型 | 缺省值 | 说明 |
| :--- | :--- | :--- | :--- |
| `vaultNodeId` | `string` | `local` | 默认笔记库所在的节点 |
| `vaultDir` | `string` | `""` | 默认笔记库的绝对路径。本机留空时使用 `<dataDir>/notes`，远端必须指定路径 |

- **两段式停用守卫**：
  - `liveTasks()`：存在状态为 `working` 或 `blocked` 的 `notes` 会话时，返回 `notes:conversation:<id>` 并以 `409 plugin_has_live_tasks` 硬阻断停用（不可 `--force`）。
  - `inUse()`：存在未删除的 `notes` 历史会话时，返回 `kind: 'profile_conversations'` 占用项（`409 plugin_in_use`，支持 `--force` 越过）。
- **停用净身**：停用 `builtin:notes` 后，两个侧栏入口、笔记库全屏视图、命令面板项、`helmx.search` 提供方及受管技能 `notes` 即时消失；磁盘上的 Vault Markdown 文件与既有会话记录均完整保留，重新启用即可恢复。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 插件入口、自举服务、动作与 Omnibox 搜索 | [`packages/plugins/src/notes.ts`](../../packages/plugins/src/notes.ts) |
| 契约与 JSON Schema | [`packages/plugins/src/notes/contracts.ts`](../../packages/plugins/src/notes/contracts.ts) |
| 默认 `SYSTEM.md` 与 4 条引导词 | [`packages/plugins/src/notes/defaults.ts`](../../packages/plugins/src/notes/defaults.ts) |
| 纯标准 Markdown 标题与摘要提取 | [`packages/plugins/src/notes/note-markdown.ts`](../../packages/plugins/src/notes/note-markdown.ts) |
| 安全 Vault 扫描、读写、CAS 保存、删除、导入、篇内搜行与局部编辑 | [`packages/plugins/src/notes/vault.ts`](../../packages/plugins/src/notes/vault.ts)、[`packages/plugins/src/notes/import-note.ts`](../../packages/plugins/src/notes/import-note.ts)、[`packages/plugins/src/notes/grep.ts`](../../packages/plugins/src/notes/grep.ts)、[`packages/plugins/src/notes/edit.ts`](../../packages/plugins/src/notes/edit.ts)、[`packages/plugins/src/notes/markdown-headings.ts`](../../packages/plugins/src/notes/markdown-headings.ts) |
| 插件隔离 SQLite FTS5 + 反向链接索引与纯标准 Markdown 链接解析 | [`packages/plugins/src/notes/search-index.ts`](../../packages/plugins/src/notes/search-index.ts)、[`packages/plugins/src/notes/markdown-links.ts`](../../packages/plugins/src/notes/markdown-links.ts) |
| 只读 Git 版本历史与对话沉淀提炼 | [`packages/plugins/src/notes/git-history.ts`](../../packages/plugins/src/notes/git-history.ts)、[`packages/plugins/src/notes/capture.ts`](../../packages/plugins/src/notes/capture.ts) |
| 与 `/handoff` 共用的有界对话证据选择纯函数 | [`packages/plugins/src/conversation-evidence.ts`](../../packages/plugins/src/conversation-evidence.ts) |
| 安全附件存储、魔数 MIME 嗅探与流式上传下载 | [`packages/plugins/src/notes/assets.ts`](../../packages/plugins/src/notes/assets.ts) |
| 受管技能资产 | [`packages/plugins/src/notes/skill/SKILL.md`](../../packages/plugins/src/notes/skill/SKILL.md) |
| 前端「笔记库」全屏视图、多文档工作区标签协同、所见即所得编辑器与知识中枢组件 | `packages/plugins/src/notes/client/`（`client.tsx`、`screen.tsx`、`notes-cache.ts`、`useNotesLibraryModel.ts`、`useNoteTabLifecycle.ts`、`useNoteEditorSession.ts`、`useNotesVaultsAndAssets.ts`、`useNotesFolderActions.ts`、`shortcuts.ts`、`NotesSidebar.tsx`、`NoteStreamView.tsx`、`NoteReaderPane.tsx`、`NoteBodySurface.tsx`、`NoteWysiwygEditor.tsx`、`NoteOutlinePopover.tsx`、`SelectionAskBar.tsx`、`NoteBacklinksSection.tsx`、`NoteLinkCompleter.tsx`、`NoteHistoryDrawer.tsx`、`ConversationCaptureMenuItem.tsx`、`PreviewSaveToNotesButton.tsx`、`toc.ts`、`selection-quote.ts`、`asset-cache.ts`、`note-title.ts`、`models.ts`、`copy.ts`、`styles.css`、`editor.css`、`hub-widgets.css`） |
| 后端、FTS5/反链、Git 历史、对话沉淀（含真实内核的工具证据/回滚/重置回归）、附件、Omnibox、无损往返与前端 DOM 测试 | [`packages/plugins/test/notes-plugin.test.ts`](../../packages/plugins/test/notes-plugin.test.ts)、[`packages/plugins/test/notes-search-index.test.ts`](../../packages/plugins/test/notes-search-index.test.ts)、[`packages/plugins/test/notes-git-history.test.ts`](../../packages/plugins/test/notes-git-history.test.ts)、[`packages/plugins/test/notes-capture.test.ts`](../../packages/plugins/test/notes-capture.test.ts)、[`packages/plugins/test/conversation-evidence.test.ts`](../../packages/plugins/test/conversation-evidence.test.ts)、[`packages/plugins/test/notes-assets.test.ts`](../../packages/plugins/test/notes-assets.test.ts)、[`packages/plugins/test/omnibox-search.test.ts`](../../packages/plugins/test/omnibox-search.test.ts)、[`packages/plugins/test/notes-wysiwyg-roundtrip.test.ts`](../../packages/plugins/test/notes-wysiwyg-roundtrip.test.ts)、[`packages/web/test/notes-client-interactions.test.tsx`](../../packages/web/test/notes-client-interactions.test.tsx)、[`packages/web/test/notes-client-editor.test.tsx`](../../packages/web/test/notes-client-editor.test.tsx)、[`packages/web/test/notes-client-multidoc.test.tsx`](../../packages/web/test/notes-client-multidoc.test.tsx)、[`packages/web/test/notes-hub-widgets.test.tsx`](../../packages/web/test/notes-hub-widgets.test.tsx) |

## 相关文档

- [插件系统设计与契约](overview.md)：内置插件全景、`visibility` 契约与两段式停用守卫
- [长期记忆插件（`builtin:memory`）](memory.md)：按角色维护的 `MEMORY.md` 长期偏好（与个人笔记库正交）
- [提及与引用插件（`builtin:mentions`）](mentions.md)：在其他仓库对话中通过 `@notes` 跨角色协作
- [Web 导航与分屏约定](../conventions/web-navigation.md)：`sp.*` / `ssp.*` URL Hash 深链与分屏协同
