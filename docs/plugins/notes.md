# 笔记与速记（`builtin:notes`）

`builtin:notes` 为 Helmx 提供内置的个人「笔记与速记」助手（受管角色 `notes` + 受管技能 `notes`）、配套「笔记库」全屏浏览与轻量编辑视图（`screen:builtin:notes/library`），以及 `Mod+K` 全局秒搜能力。所有笔记以纯 Markdown 文件落盘在独立 Vault 目录中，无私有数据库锁死。

## 为什么好用 / 适用场景

- **随手速记不扩写、长碎念保留原话**：内置防 AI 味速记规范——40 字以内的短句、灵感或纯代码片段原样轻润色落盘，绝不硬扩写成冗长模板；大段口语碎念提炼重组后，自动在文末保留纯 Markdown `### 原始记录` 区块，前端支持按需折叠展开。
- **左看克制目录树、按需多标签页、无框阅读与自动保存原地编辑**：在「笔记库」主视图中，左侧目录树与库内筛选框通过 `<Screen sidebar>` 托管至宿主侧栏，目录默认折叠（仅当前打开笔记祖先目录与搜索命中自动展开），文件行省略冗余图标为标题留出最大空间；顶栏右上角提供「新建笔记（`N`）」（空库/空目录空态及 `Mod+K` 命令面板同步直达），新建后自动落盘并在当前目录或 `inbox/YYYY-MM/` 打开并聚焦标题；主舞台在仅看列表时隐藏顶部标签栏、单行 `28px` 范围抬头收口目录面包屑与可检索 `# 标签` 筛选，点开笔记后才按需浮现 `36px` `<TabStrip variant="panel">`（`<Activity>` 有界保活草稿与基于 `@helmx/ui` `<MarkdownEditor />` 的 Undo/Redo 历史，阅读态右侧保留「问 AI（`A`）」与「编辑（`E`）」，「问 AI / 复制路径 / 重新加载 / 删除」收进文档头右上角 `...` 菜单）；详情页去掉 `<MonoId>` 与底部分割线，自动隐藏与 `title` 同名的首行 `# H1`，扩展 Frontmatter 属性默认收起为单行 `属性 (N)` 按需展开；进入编辑态时无缝过渡为无框纸面与原地标题编辑（无 Frontmatter 标题的纯 Markdown 绝不注入伪造头），标题输入框按 `Enter` 直接跳入正文，输入防抖自动静默保存（`800ms`）并在切标签或关闭前自动刷盘，顶部右侧展示静默保存状态与「完成（`Ctrl+Enter` / `Cmd+Enter`）」按钮（`Cmd/Ctrl+S` 立即刷盘并留在编辑态）；助手回合结束后静默刷新列表与干净标签页，绝不覆盖编辑中的草稿。
- **多笔记本（Multi-Vault）平权挂载与无侵入语义**：除默认笔记库（`id: 'default'`）外，支持通过侧栏顶部「笔记本切换器」或 `helmx notes add-vault` 原位关联任意本地文件夹（如 Obsidian 库、项目文档目录），享受 100% 同等读写、新建、编辑、删除与附件能力；挂载绝不自动创建 `inbox/topics/projects/assets` 子目录或执行 `git init`，取消关联仅移除注册记录、绝不删除磁盘文件，并自动拒绝重复及父子目录嵌套重叠（`409 notes_vault_overlap`）；外挂库空目录新建直写库根，预览相对图片支持库内任意非 `.md` 路径（仍强制魔数 MIME 嗅探、realpath 边界与非安全类型附件下载），上传与孤儿清理严格限定 `assets/`。
- **统一 `@` 笔记引用补全与上下文解析**：在对话输入框输入 `@` 即可跨全部可用笔记本实时补全笔记（注册 `note-references` 补全源与 `helmx.context-resolver` 能力），选中即附着结构化 `ContextReference` 胶囊，发送时由内核预算内解析注入；阅读态点击「问 AI（`A`）」同样携带结构化笔记引用唤出待命页。
- **附件闭环与 `assets/` 边界**：支持阅读态相对图片认证预览 + Lightbox、非 `.md` 附件拦截下载与文末附件条，以及编辑态工具栏选择 / 剪贴板粘贴 / 拖拽上传（自动落盘至 `assets/YYYY-MM/` 并插入相对 Markdown 链接）；底层强制魔数嗅探 MIME 与安全边界 containment，SVG/HTML 等非安全类型强制 `application/octet-stream` + `attachment` 下载。
- **零模型工具税与三端平权可达**：`vaults` / `add_vault` / `update_vault` / `remove_vault` / `index` / `search` / `read` / `create` / `save` / `delete` / `capture_conversation` / `history` / `revision` / `init_git` / `plan_inbox_cleanup` / `apply_proposal` / `rewrite_selection` / `list_assets` / `import_asset` / `delete_asset` / `complete_notes` 共二十一个业务动作均声明为 `visibility: 'public'` 且 `exposeToPrompt: false`——不向模型注入多余直投工具或系统提示词负担，同时在 Web 笔记库、HTTP `/api/actions`、`run_action`、工作流与 `helmx notes *` CLI 全端一致可用；日常写作在 `notes` 会话中可直接走通用文件工具，跨仓库会话也可按需调用 `builtin:notes.*` 或 `@notes` 委派检索与速记。
- **插件隔离 SQLite FTS5 全文检索与标准 Markdown 反向链接**：索引完全隔离在插件自有数据目录 `<ctx.dataDir>/notes-index.sqlite`（绝不污染内核 `state.sqlite`，磁盘 `.md` 仍是唯一真源，损坏或版本变更自动重建）。采用混合检索（`>=3` 码点走 FTS5 `trigram`，`1~2` 码点短中文词走参数化 `LIKE`）统一驱动 `notes.search`、`Mod+K` Omnibox 与 `@` 补全；仅解析纯标准 Markdown 链接（同库相对 `.md` 与跨库 `screen:builtin:notes/library?vault=...&path=...`，零 `[[WikiLink]]` 负担），阅读态底部安静呈现「提及此篇的笔记 (N)」，编辑态输入 `[[` 仅作为触发器插入标准 Markdown 链接。
- **静默对话沉淀（`/capture`）、选区问 AI 与 AI 改写、只读 Git 历史与收件箱整理**：对话输入框提供 `/capture` 斜杠命令与 `+` 菜单「沉淀到笔记」，无弹窗将对话提炼为带 `source: helmx://conversation/<id>` 溯源的笔记并在阅读头显示可点击「来自对话 #ID」芯片；阅读态提供紧凑 `28px` 大纲浮层（不占右侧栏）、划词浮条「问 AI」（唯一命中时注入 `#L<start>-L<end>` 精确行片上下文，否则回退引用摘录）与双击段落原地进入编辑；编辑态支持选区「AI 改写」预览 diff，仅点击「采纳」才以单次可撤销事务写入草稿；文档 `...` 菜单提供只读 Git「历史版本」抽屉（`git show` + `expectedSha256` CAS 恢复，绝不执行 `git checkout`/`reset`），顶栏提供可审查「整理收件箱」抽屉（每项独立 CAS 防覆盖并发编辑）。

## 快速上手

### 1. 打开助手与使用交互引导词

1. 在左侧栏点击「**笔记与速记**」（角色 `notes`，默认工作目录 `<dataDir>/notes` 并启用 `restrictToCwd: true`）。
2. 待命页预置 4 条带交互变量槽位的引导词：
   - **随手速记**：`记一下：\n{{内容}}`
   - **剪藏摘录**：`提炼以下内容要点存入 inbox（出处：{{出处=无}}）：\n{{原文内容}}`
   - **整理速记**：`扫描 inbox 最近 {{范围:7天|14天|30天}} 的速记，围绕 {{关注方向=全部主题}} 给出合并归档建议（先列方案，等我确认后再移动或修改）。`
   - **检索笔记库**：`在笔记库中检索与「{{关键词或问题}}」相关的速记与文档，汇总结论并附上文件链接。`

### 2. 浏览笔记库与 `Mod+K` 秒搜

- 点击左侧栏或快捷入口的「**笔记库**」（`#/views/builtin:notes/library`），或按 `Mod+K` 执行「**打开笔记库**」。
- 在 `Mod+K` 输入笔记标题、标签、路径或正文关键词，直接命中 Vault 内可见 `.md` 文件并统一深链直达笔记阅读视图（`?path=<encoded>`）。
- 阅读单篇笔记时，点击标签栏右侧或文档 `...` 菜单中的「**问 AI**」（或直接按快捷键 **`A`**），即可在右侧分屏打开 `notes` 待命页并将当前笔记挂载为可移除的文件引用胶囊（幂等去重、连续点击多篇笔记可叠加多个引用胶囊，聚焦输入框正文，首条发送后就地替换为真实会话标签；编辑态自动隐藏入口以防未落盘草稿与 AI 写盘冲突）。
- 常用快捷键（仅在笔记库面板激活、无弹窗遮挡且焦点不在输入区时响应单键）：
  - **`N`**：新建笔记并直接进入编辑态（自动聚焦标题栏，标题栏按 **`Enter`** 跳入正文）；
  - **`E`**：阅读态进入编辑模式（自动聚焦正文）；
  - **`A`**：阅读态携带当前笔记唤出笔记助手；
  - **`Ctrl+Enter` / `Cmd+Enter`**：编辑态立即刷盘保存并返回阅读模式；
  - **`Ctrl+S` / `Cmd+S`**：编辑态立即手动刷盘并留在编辑模式（同时支持 `800ms` 静默自动保存与切标签前自动刷盘）。

## 核心能力与工作机制

### 1. 受管角色 `notes` 自举与防抢占保护

服务启动（`service.start()`）时自动完成受管技能 `notes` 与默认 Vault 目录（`<dataDir>/notes`，若未配置 `vaultDir`）的自举：

- **首次初始化**：若尚不存在 `notes` 角色，则创建默认 Vault 目录及 `inbox/`、`topics/`、`projects/`、`assets/` 四个子目录（新建默认目录且尚无 `.git` 时尽力静默执行 `git init`，未安装 Git 或失败绝不阻塞启动），并保存 `id: 'notes'`、`name: 'Notes'`、`nodeId: 'local'`、`restrictToCwd: true`、`managedByPlugin: 'builtin:notes'` 的受管角色（含防 AI 味 `SYSTEM.md` 与 4 条引导词）。
- **重启保留用户定制**：若已存在 `managedByPlugin: 'builtin:notes'` 的 `notes` 角色，重启绝不覆盖用户在角色中心修改过的 `model`、`cwd`、`starters` 或 `SYSTEM.md`。
- **绝不抢占同名自定义角色**：若用户此前已自建同名 `notes` 角色（`managedByPlugin !== 'builtin:notes'`），插件只发出 warning 通知并完全保留用户原有角色不动。

### 2. 确定性 Frontmatter 解析与 `### 原始记录` 拆分

内置零外部依赖解析器（`packages/plugins/src/notes/frontmatter.ts`）：

- 支持标准 `---` YAML Frontmatter，兼容 JSON 双引号转义（冒号、引号、中文标签均安全）、单引号与普通单行标量、行内数组（`["a", "b"]` / `[a, b]`）与多行 `- item` 列表，遇畸形文本永不崩溃；
- 自动识别尾部 `\n---\n\n### 原始记录\n` 分隔块，将 `body` 与 `rawRecord` 拆分为纯 Markdown 字段，不使用 `<details>` 原始 HTML。

### 3. 路径安全与远端节点诚实语义

- **有效 Vault 根目录与多库路由**：默认库（`id: 'default'`）优先读取 `notes` 角色当前配置的 `(nodeId, cwd)`，缺失时回退插件配置 `vaultDir` 或默认 `<dataDir>/notes`（若角色绑定到非 `local` 远端节点，访问默认库显式返回 `501 notes_remote_node_unsupported`，绝不静默回退本机目录）；外挂库清单持久化于公开文档 `ctx.doc('sources', { vaults: [] }, { public: true, durable: true })`，所有读写/资产动作与 `/assets` 路由均接受可选 `vault` 参数（缺省 `'default'`）。
- **工作区边界守卫（`Profile.restrictToCwd`）**：当受 `restrictToCwd: true` 约束的会话调用 `add_vault` 或 `import_asset` 时，在任何文件系统 IO 之前严格校验目标宿主路径是否词法包含于调用方 `(local, conversation.cwd)` 内，越界直接返回 `403 path_outside_workspace`；人类 Web/CLI 调用（无 `conversationId`）可自由挂载或导入本机目录与文件。
- **严格边界校验与扫描忽略表**：只允许 Vault 内相对 POSIX `.md` 路径，拒绝 `..` 穿越、绝对路径、反斜杠与任何 `.` 开头隐藏目录/文件（如 `.git`、`.obsidian`），遍历自动跳过 `node_modules`、`dist`、`build`、`target`、`vendor`、`__pycache__`、`.next`、`coverage` 并配合按 `meta.rev` 与短 TTL 失效的有界内存扫描缓存提速 Omnibox 与 `@` 补全；所有读、写、删与遍历均经 `lstat` / `realpath` 复核，拒绝指向 Vault 外的符号链接（`403 notes_path_escape`）。
- **原子 CAS 保存与脱敏**：轻量编辑保存支持 `expectedSha256` 乐观锁（磁盘已变动时报 `409 conflict` 并在前端提示重新加载），在 `ctx.host.withFileLock` 文件锁内经 `ctx.host.redact` 脱敏并通过 `ctx.host.atomicWriteFile` 原子写盘。

### 4. 实时刷新与编辑草稿保护

- 插件维护瞬态公开文档 `ctx.doc('meta', { rev: 0 }, { public: true, durable: false })`；
- `onTurnSettled` 仅当结算会话的 `profileId === 'notes'` 时递增 `meta.rev`（`save` / `delete` 成功后同样递增）；
- 「笔记库」页面订阅 `usePluginDoc('meta')`，`rev` 推进时静默刷新列表与未处于脏编辑状态的当前阅读文档；若用户正在编辑且有未保存改动，绝不覆盖编辑区草稿。

## 动作与界面扩展点速查

### 公开动作、认证附件路由与动态 CLI（`visibility: 'public'`，`exposeToPrompt: false`）

本插件不暴露直投模型工具，以下 21 个公开动作均按需通过 `run_action`、HTTP `/api/actions/builtin:notes/<id>`、Web「笔记库」与动态 CLI 调用（保留路径安全与 CAS 乐观锁不变量）：

| 动作 ID | 动态 CLI | 幂等 | 说明 |
| :--- | :--- | :--- | :--- |
| `vaults` | `helmx notes vaults` | 是 | 列出默认笔记库（`default`）与全部外挂本地文件夹笔记本 `{ vaults: [{ id, label, path, isDefault, exists }] }` |
| `add_vault` | `helmx notes add-vault <path> [--id <id>] [--label <label>]` | 否 | 无侵入挂载本地目录为外挂笔记本（拒重叠 `409 notes_vault_overlap`、受限会话校验 `403 path_outside_workspace`）并递增 `meta.rev` |
| `update_vault` | `helmx notes update-vault <id> --label <label>` | 否 | 重命名外挂笔记本显示名称并递增 `meta.rev` |
| `remove_vault` | `helmx notes remove-vault <id>` | 否 | 取消关联外挂笔记本（仅移除注册项、绝不删除磁盘文件）并递增 `meta.rev` |
| `index` | `helmx notes index [--vault <id>]` | 是 | 扫描指定本地 Vault，返回 `{ vaultDir, notes, tree, tags }`（`notes` 按 `modifiedAt` 倒序，`tree` 为非空可见目录树，`tags` 按出现次数倒序汇总） |
| `search` | `helmx notes search <query> [--vault <id>] [--tag <tag>] [--limit <n>]` | 是 | 基于插件隔离 `<ctx.dataDir>/notes-index.sqlite` 执行混合 FTS5 `trigram` + 短词 `LIKE` 跨库全文检索，返回带片段与相关度分数的 `{ hits }` |
| `read` | `helmx notes read <path> [--vault <id>]` | 是 | 读取单篇 `.md`，返回 `{ path, title, content, body, rawRecord?, tags, capturedAt?, backlinks?, sourceConversation?, modifiedAt, size, sha256 }` |
| `create` | `helmx notes create [--vault <id>] [--folder <dir>] [--title <title>] [--content <md>] [--tags <json>]` | 否 | 免覆盖原子新建 `.md` 笔记（冲突自动追加 `-2`/`-3`；空目录默认写入默认库 `inbox/YYYY-MM/` 或外挂库根目录）、更新索引并递增 `meta.rev` |
| `save` | `helmx notes save <path> --content <md> [--vault <id>] [--expected-sha256 <sha>]` | 否 | 轻量编辑保存，支持 `expectedSha256` CAS 校验（冲突报 `409 conflict`）、脱敏原子落盘、更新索引并递增 `meta.rev` |
| `delete` | `helmx notes delete <path> [--vault <id>] [--delete-orphan-assets] [--exclude-assets <json>]` | 否 | 安全删除单篇 `.md`、移除索引并递增 `meta.rev`；显式传入 `deleteOrphanAssets` 时仅检查/清理 `assets/` 内确认无其他引用的孤儿附件，返回 `deletedAssets` 与 `retainedAssets` |
| `capture_conversation` | `helmx notes capture [--conversation-id <id>] [--vault <id>] [--hint <text>]` | 否 | 静默提炼指定对话为 `inbox/YYYY-MM/`（或外挂库根）下的 Markdown 笔记，写入 `source: helmx://conversation/<id>` 溯源并更新索引 |
| `history` | `helmx notes history <path> [--vault <id>] [--limit <n>]` | 是 | 只读查询单篇笔记的 Git 提交历史（返回 `gitAvailable`、`canInitGit` 与提交列表） |
| `revision` | `helmx notes revision <path> --rev <sha> [--vault <id>]` | 是 | 经只读 `git show` 读取指定十六进制提交 SHA 对应的笔记历史正文（严禁修改工作区，恢复走 `save` + `expectedSha256`） |
| `init_git` | `helmx notes init-git [--vault <id>]` | 否 | 当目标 Vault 尚未位于任何 Git 仓库内时初始化本地 Git 仓库（已在仓库内拒以 `409 notes_git_already_initialized`） |
| `plan_inbox_cleanup` | `helmx notes plan-inbox [--vault <id>] [--limit <n>]` | 是 | 扫描 `inbox/` 笔记并生成带 `beforeContent`、`newContent` 与 `expectedSha256` 的可审查整理建议（零落盘副作用） |
| `apply_proposal` | `helmx notes apply-proposal` | 否 | 按序执行用户勾选的整理建议（`update`/`create`/`move`/`delete`），单项遇 `409 conflict` 诚实跳过并回报，绝不静默覆盖并发编辑 |
| `rewrite_selection` | `helmx notes rewrite` | 是 | 复用宿主 `completeText` 为所选 Markdown 片段生成改写建议（支持 `concise`/`polish`/`bullets` 或自定义要求），不写磁盘；未配置模型时诚实报错 |
| `list_assets` | `helmx notes assets [--vault <id>] [--note-path <path>] [--include-references]` | 是 | 列出目标 Vault `assets/` 下全部可见附件或指定笔记引用的附件（含磁盘存在状态与全库引用方及 `referenceScanComplete` 标志） |
| `import_asset` | `helmx notes import-asset <sourcePath> [--vault <id>] [--filename <name>] [--note-path <path>]` | 否 | 导入本地常规文件（`<= 20 MiB`，禁 `.md`，受限会话校验 `403 path_outside_workspace`）到目标 Vault `assets/YYYY-MM/` 并递增 `meta.rev` |
| `delete_asset` | `helmx notes delete-asset <path> [--vault <id>] [--force]` | 否 | 安全删除目标 Vault `assets/` 下单个附件（拒绝符号链接叶节点）并递增 `meta.rev`；非 `force` 模式下先检查全库引用，若仍被引用或扫描不完整则报 `409 notes_asset_in_use` |
| `complete_notes` | `helmx notes complete_notes [--query <q>] [--limit <n>]` | 是 | 基于 `NotesSearchIndex` 跨全部可用笔记本检索笔记并返回带结构化 `ContextReference` 的 `@` 输入框补全项（空查询按最近修改时间倒序返回最多 50 项） |

此外插件挂载两条默认 Bearer 认证保护（`public: false`）的二进制附件路由（`/api/plugins/builtin%3Anotes/routes/assets`）：

- `POST /assets?name=<filename>[&notePath=<relMdPath>][&vault=<id>]`：接收原始 `application/octet-stream` 流（20 MiB 硬上限，超限立即返回 `413 notes_asset_too_large`），写入目标 Vault `assets/YYYY-MM/` 并返回 `201` JSON 元数据（含 `relativePath` / `markdownLink`）；远端节点角色报 `501 notes_remote_node_unsupported`。
- `GET /assets?path=<relPath>[&download=1][&vault=<id>]`：默认库严格限定 `assets/...`，外挂库允许读取库根内任意非隐藏非 `.md` 相对路径以便无侵入预览既有图片；按字节魔数嗅探 MIME，支持强 `ETag` / `304 Not Modified`、`X-Content-Type-Options: nosniff` 与 RFC 5987 `Content-Disposition`；指定 `download=1` 或非 `inlineSafe` 类型（如 SVG/HTML/XML/文本）一律强制 `application/octet-stream` + `attachment`。

### 前端扩展点与全局搜索

- **侧栏入口**：`notes-assistant`（`order: 10`，指向 `conversation:profile:notes`）、`notes-library`（`order: 19`，`quickEntry: true`，指向 `screen:builtin:notes/library`）。
- **全屏视图**：`screen:builtin:notes/library`（`NotesLibraryScreen`，左侧栏顶部内置 `28px` 笔记本切换器及右侧 `<DetailDrawer>` 关联/重命名/取消关联管理抽屉，通过 `usePersistedState` 持久活跃笔记本并与 `?vault=` URL 协同；按 `vault` 隔离编辑器会话与标签页避免同名相对路径冲突，切库前自动刷盘脏草稿；阅读态「问 AI」携带 `ContextReference` 唤出待命页）。
- **输入框 `@` 补全与上下文解析**：注册 `ctx.ui.composerCompleter`（`id: 'note-references'`，`trigger: '@'`，`priority: 80`，动作源 `complete_notes`）与 `ctx.provide(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID)`；默认库引用 ID 为 `<relPath>`，外挂库为 `<vaultId>:<relPath>`，并支持可选 `#L<start>(-L?<end>)?` 行片截取（供阅读态划词「问 AI」精确注入上下文），附带深链与截断时的 `builtin:notes.read` 续读提示。
- **对话 `+` 菜单与 `/capture` 斜杠命令**：注册 `COMPOSER_MENU_SLOT`（`notes-capture-menu-item`，导出自 `client.tsx` `ComposerCaptureMenuItem`）与会话命令 `/capture`（`id: 'capture-conversation'`，`surfaces: ['conversation']`，动作 `capture_conversation`），支持静默提炼对话入库并分屏直达新笔记。
- **命令面板**：全局入口 `open-library`（「打开笔记库」，指向 `screen:builtin:notes/library`）与 `create-note`（「新建笔记」，指向 `screen:builtin:notes/library?create=1`），会话命令 `capture-conversation`（`/capture`），以及 3 条 `screenIds: ['library']` 上下文命令：`view-all-notes`（重置筛选查看全部笔记）、`view-inbox`（筛选收件箱 `?folder=inbox`）与 `open-assistant`（打开笔记助手 `conversation:profile:notes`）。
- **全局搜索与空态推荐**：提供 `helmx.search` 能力（含 `meta`、`search` 与空态 `suggest`）——跨全部可用笔记本检索与推荐，外挂库副标题带笔记本名称前缀，命中深链在非默认库携带 `?vault=<enc>&path=<enc>`，停用即时释放。

## 配置、数据边界与停用语义

| 配置项 | 类型 | 缺省值 | 说明 |
| :--- | :--- | :--- | :--- |
| `vaultDir` | `string` | `""` | 默认本地 Vault 目录的可选绝对路径覆写；留空时使用 `<dataDir>/notes`（若 `notes` 角色已显式配置 `cwd`，以角色 `cwd` 为准） |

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
| 零依赖 Frontmatter 与原始记录解析器 | [`packages/plugins/src/notes/frontmatter.ts`](../../packages/plugins/src/notes/frontmatter.ts) |
| 安全 Vault 扫描、读写、CAS 保存与删除 | [`packages/plugins/src/notes/vault.ts`](../../packages/plugins/src/notes/vault.ts) |
| 插件隔离 SQLite FTS5 + 反向链接索引与纯标准 Markdown 链接解析 | [`packages/plugins/src/notes/search-index.ts`](../../packages/plugins/src/notes/search-index.ts)、[`packages/plugins/src/notes/markdown-links.ts`](../../packages/plugins/src/notes/markdown-links.ts) |
| 只读 Git 版本历史、对话沉淀提炼与 CAS 收件箱整理引擎 | [`packages/plugins/src/notes/git-history.ts`](../../packages/plugins/src/notes/git-history.ts)、[`packages/plugins/src/notes/capture.ts`](../../packages/plugins/src/notes/capture.ts)、[`packages/plugins/src/notes/organizer.ts`](../../packages/plugins/src/notes/organizer.ts) |
| 安全附件存储、魔数 MIME 嗅探与流式上传下载 | [`packages/plugins/src/notes/assets.ts`](../../packages/plugins/src/notes/assets.ts) |
| 受管技能资产 | [`packages/plugins/src/notes/skill/SKILL.md`](../../packages/plugins/src/notes/skill/SKILL.md) |
| 前端「笔记库」全屏视图、双模式编辑器与知识中枢组件 | `packages/plugins/src/notes/client/`（`client.tsx`、`screen.tsx`、`useNotesLibraryModel.ts`、`shortcuts.ts`、`NotesSidebar.tsx`、`NoteStreamView.tsx`、`NoteReaderPane.tsx`、`NoteBodySurface.tsx`、`NoteWysiwygEditor.tsx`、`NoteOutlinePopover.tsx`、`SelectionAskBar.tsx`、`NoteBacklinksSection.tsx`、`NoteLinkCompleter.tsx`、`SelectionRewriteCard.tsx`、`NoteHistoryDrawer.tsx`、`InboxOrganizerDrawer.tsx`、`ComposerCaptureMenuItem.tsx`、`toc.ts`、`selection-quote.ts`、`asset-cache.ts`、`note-segments.ts`、`models.ts`、`copy.ts`、`editor-copy.ts`、`styles.css`、`editor.css`、`hub-widgets.css`） |
| 后端、FTS5/反链、Git 历史、沉淀/整理、附件、Omnibox、无损往返与前端 DOM 测试 | [`packages/plugins/test/notes-plugin.test.ts`](../../packages/plugins/test/notes-plugin.test.ts)、[`packages/plugins/test/notes-search-index.test.ts`](../../packages/plugins/test/notes-search-index.test.ts)、[`packages/plugins/test/notes-git-history.test.ts`](../../packages/plugins/test/notes-git-history.test.ts)、[`packages/plugins/test/notes-capture-organizer.test.ts`](../../packages/plugins/test/notes-capture-organizer.test.ts)、[`packages/plugins/test/notes-assets.test.ts`](../../packages/plugins/test/notes-assets.test.ts)、[`packages/plugins/test/omnibox-search.test.ts`](../../packages/plugins/test/omnibox-search.test.ts)、[`packages/plugins/test/notes-wysiwyg-roundtrip.test.ts`](../../packages/plugins/test/notes-wysiwyg-roundtrip.test.ts)、[`packages/web/test/notes-client-interactions.test.tsx`](../../packages/web/test/notes-client-interactions.test.tsx)、[`packages/web/test/notes-hub-widgets.test.tsx`](../../packages/web/test/notes-hub-widgets.test.tsx) |

## 相关文档

- [插件系统设计与契约](overview.md)：内置插件全景、`visibility` 契约与两段式停用守卫
- [长期记忆插件（`builtin:memory`）](memory.md)：按角色维护的 `MEMORY.md` 长期偏好（与个人笔记库正交）
- [角色点名插件（`builtin:mentions`）](mentions.md)：在其他仓库对话中通过 `@notes` 跨角色协作
- [Web 导航与分屏约定](../conventions/web-navigation.md)：`sp.*` / `ssp.*` URL Hash 深链与分屏协同
