# 通用改动检视插件（`builtin:changes`）

`builtin:changes` 在会话工作台中按对话轮次展示文件和笔记的改动。工作台与独立检视页也能查看普通工作区和受管工作树的 Git 差异。两种检视均为只读。

## 为什么好用 / 适用场景

- **不用离开对话即可核对全部代码改动**：无论是助理在本地或远端节点主工作区做的修改，还是子代理与 Swarm 成员在隔离工作树分支里提交的改动，点开工作台「改动」页签即可获得 50% 基准宽度与共享 `<MasterDetail>` + `<DiffViewer>` 体验，左侧对话和输入全程保持可用，也可一键放大右侧舞台专注审阅。
- **对大仓库和大文件友好**：采用「轻量概览 + 按需单文件」两段式探测，跳过整仓全量 `git diff` 避免触发 1 MiB 输出限制；二进制文件、超大补丁、指向仓库外的软链均给出明确诊断与复核命令，不会拖卡浏览器。
- **纯只读边界**：只负责检视文件列表、提交与差异，不混入合入、提交或删除工作树等写操作。

## 快速上手

### Web 入口

1. **右侧工作台「改动」面板**。在时间线的改动摘要或单个文件的差异预览中点击「查看改动」，可直接定位到对应轮次或文件。也可以在会话工作台点击「改动」（`workbenchPanel: changes`，声明 `layout: 'full-bleed'`、`preferredWidth: 'wide'`、`purpose: 'workspace-changes'`），宿主通过显式 `purpose` 能力声明零硬编码发现该面板，默认以 `50%` 宽度（且支持自动扩宽与右上角「放大/还原」）承载统一 `<ChangesInspectorStage>`；当会话存在活跃受管工作树时，顶部可直接在「当前工作区」与各工作树分支间切换。
2. **工作流 / Swarm 直达入口**：在「工作流与子代理」面板、子代理轨迹行或「Swarm 协同编组」面板中，点击工作树旁的「查看改动」/ Diff 图标，可直接跳转到工作台「改动」页签并自动选中对应工作树；若已在右侧查看某子代理会话，则会直接在当前会话内联切换到「改动」页签，不另开嵌套抽屉。
3. **独立 / 全屏检视台**：经 `⌘K` Omnibox 搜索「改动」或在无会话上下文的受管工作树动作处进入 `screen:builtin:changes/inspector`。

### CLI 速用示例

```bash
# 查看当前会话工作区的未提交改动概览
helmx changes inspect --current --json

# 查看尚未推送到上游分支的提交与文件统计
helmx changes inspect --current --scope unpushed --json

# 按需读取单个文件的彩色 Diff 上下文（或未跟踪新文件有界预览）
helmx changes file --current --file-path packages/plugins/src/changes.ts --context-lines 3 --json
```

## 核心能力与工作机制

### 1. 统一自适应检视舞台（`ChangesInspectorStage`：工作台与独立屏共用）

- **范围分段与目标切换**：
  - 顶栏左侧切换对比范围：**普通工作区**支持 `未提交`（`working`）/ `未推送`（`unpushed`）/ `提交`（`commit`；选中后出现提交选择器；若通过参数传入 `since` + `base` 则支持相对基线提交对比）；**受管工作树**支持 `全部`（`all`）/ `已提交`（`committed`）/ `未提交`（`uncommitted`）。只收无效筛选：会话工作区在已加载窗口内没有文件改动时不显示「按轮」（会话详情仍有未加载历史时保留，判断时会按需读取一次有界会话详情），没有提交列表时不显示「提交」/「已提交」；当前生效范围与深链指定的范围始终显示。
  - 顶栏按需提供「刷新」与工作树/工作区切换下拉框（仅当 `builtin:worktree` 启用且本会话关联有活跃受管工作树或经参数指定时展示），右侧舞台全屏放大与关闭统一由宿主顶栏控制，不在工作台内叠放第二套「分屏检视」按钮；左侧会话回合一旦 settle，工作台会自动清理缓存并刷新最新状态。
- **单列 `<MasterDetail>` + 吸顶 `<DiffViewer>` 自适应容器**：
  - 当文件数达到搜索阈值（`>= 8`，`SEARCH_VISIBILITY_THRESHOLD = 8`）时自动显示文件筛选框，支持文件列表 `ArrowUp` / `ArrowDown` 键盘切换与一键复制路径；
  - 宽容器（`@container > 680px`）渲染左右双栏（左栏文件列表 + 右侧吸顶行号彩色 Diff，工作台模式默认 `240px`、独立屏模式 `300px`）；
  - 窄容器（`@container <= 680px`）自动折叠为单栏视图：仅单文件改动时直接进入 Diff，顶部提供 `< i/n >` 快速翻页与「返回文件列表」按钮，同时 `screen` 模式将筛选与文件切换同步到 URL 参数 `?wt` / `?conv` / `?scope` / `?commit` / `?base` / `?file`。
  - 支持增删行词级高亮（`computeWordDiffSegments`）、横向滚动 / `wrap-text` 自动换行切换、一键「打开完整文件」（按当前工作区 `repoRoot` 或受管工作树权威目录拼接路径并跳到首个变更行，已删除文件或无会话上下文时自动隐藏），以及超过阈值时自动折叠保护；显式指定 `file` 参数在当前范围无差异时诚实提示，不静默跳转到其他文件。

#### 在工作台按轮核对改动

「按轮」读取来源会话已加载的历史，即使工作目录没有 Git 仓库也能使用。轮次选择器显示提问摘要和增删行数。「在对话中定位」跳回对应回合。时间线与工作台共用宿主的 `useTurnChanges(detail)`，由宿主处理回退、工具执行结果和统计。

- 时间线通过 `scope=turn`、`turnEntryId` 和可选的 `file` 打开工作台。`file` 传入宿主提供的 `TurnTouchedFile.key`。列表、选中项和翻页沿用同一标识。不同笔记库里的同路径笔记与同名工作区文件各自列出，可通过文件名和库提示辨认。
- 同一文件的多次编辑按执行顺序展示，保留每次的增删行数和省略提示。若历史只保留了摘要，选中文件时通过 `useLoadTurnEditDiff()` 从来源会话读取对应的工具结果。切换文件会取消未完成的请求。单次读取失败时可单独重试，其他差异仍然可见。
- 普通文件写入预览最多展示 400 行。笔记创建记录没有差异时显示创建提示。打开笔记会沿用引用中的库绑定并带上来源会话。若引用缺少可用的页面目标，工作台隐藏打开按钮。引用到输入框和划词提问均保留资源身份。插件文档不参与工作区文件拖拽、目录拼接或 Git 探测。

### 2. 入口模式差异（`workbench` vs `screen`）

- **`workbench`（`ChangesWorkbenchPanel`）**：面向会话与子代理伴随检视，声明 `layout: 'full-bleed'` 与 `preferredWidth: 'wide'`，使用组件局部文件选中态，配合宿主右侧舞台「放大/还原」即时聚焦全屏 Diff；
- **`screen`（`screen:builtin:changes/inspector`）**：通过 `useScreenParams` 与 URL 深度链接协同（不注册全局侧栏项），适配跨会话工作树深链审阅或 Omnibox 直达。

### 3. 两段式只读 Git 探测与安全边界（`git-diff-probe.ts`）

```mermaid
flowchart LR
    Q1["1. 概览探测 (probeGitSummary)"] -->|"git status/numstat/name-status -z + git log"| L1["文件统计 (上限 500) + 提交列表 (30/50)"]
    L1 -->|"用户展开或选中单文件"| Q2["2. 单文件按需探测 (probeGitFileDiff)"]
    Q2 -->|"--numstat 预检"| Kind{"类型与预算判定"}
    Kind -->|"文本 <= 4000 行且 <= 256 KiB"| Diff["hunks 彩色 Diff (64 项 LRU 缓存)"]
    Kind -->|"未跟踪普通文件"| Untracked["TOCTOU 安全有界预览"]
    Kind -->|"超限 / 二进制 / 越界软链"| Safe["返回 too_large / binary / special_file + 复核命令"]
```

- **绝不跑全量 `git diff`**：第一阶段仅拉取 `-z` 元数据（单次最多返回 `500` 个文件，`MAX_SUMMARY_FILES = 500`，统计数字仍覆盖全部文件；工作区最多返回 `30` 条提交、工作树最多 `50` 条提交），非 Git 目录或裸仓库如实返回 `isGitRepo: false`（`not_a_git_repo` / `bare_repository`）。
- **单文件预算与路径安全**：第二阶段先通过 `--numstat` 检查，超过 `4,000` 行或 `256 KiB` 显式返回 `too_large`（并附可直接复制在节点终端运行的 `git diff` / `git show` 命令），二进制返回 `binary`，已移除或无差异返回 `absent` / `unchanged`，符号链接指向仓库外或非常规文件返回 `special_file`（`symlink_outside_repo`）。前端维护最多 `64` 项 LRU 单文件缓存（`MAX_FILE_CACHE_ENTRIES = 64`）。
- **工作区来源与授权**。`inspect_workspace` 和 `inspect_workspace_file` 用 `conversationId` 或 `--current` 选择会话。指定 `terminalId` 时以注册终端为准，按解析提供方、`terminal` 和实际终端 ID 检查 `read`。会话路径沿用会话读取权和项目归属。探测期间重复核验来源与位置，终端消失时会停止读取。
- **实际文件范围**。两项动作均核验节点和工作区根的读取权，执行 Git 还需节点 `run`。若 Git 仓库根与工作目录不同，两处都要可读。目录内文件同时按仓库相对路径和工作目录相对路径核验，重命名检查新旧路径。汇总统计覆盖完整集合，任一参与统计的文件不可读时拒绝整份汇总。单文件参数按字面路径匹配，未跟踪文件还会核验仓内软链接目标。详见[资源授权](../guides/resource-access.md)。

检视受管工作树的摘要和单文件差异前，服务端核对主仓的工作树登记、目标目录的树根和 Git 公共目录。若原路径已被其他仓库占用，返回 `409 worktree_mismatch`。

### 4. 跨插件与预览只读插槽（零静态依赖）

本插件注册四个只读 UI 插槽。

- `builtin:workflow/worktree-actions` 和 `builtin:swarm/worktree-actions` 共用 `WorktreeActionsSlot`。工作台卡片、派工详情、汇报、保留分支和黑板快照都优先按登记的 `worktreeId` 定位。只有路径时按节点和路径定位。在详情中点击会先关闭详情，再打开工作台「改动」。没有会话上下文时打开分屏检视 `screen:builtin:changes/inspector?wt=...`。
- `builtin:collaboration/result-changes` 在回报详情按委托登记核对关联工作树，通过所属页面的导航打开 `screen:builtin:changes/inspector?wt=...` 查看当前改动。
- 向宿主文件预览工具栏（`builtin:preview/toolbar`，`PreviewFileDiffSlot`）贡献「查看改动」按钮：仅当预览的工作区文件按 `repoRoot` 路径对齐后确实存在于当前未提交改动列表时才渲染，点击直达工作台「改动」页签并选中该文件（非 Git 仓、仓外文件、干净文件与产物均不渲染）。

## 动作、工具与 CLI 速查

本插件不向模型暴露任何直接工具（全部动作声明 `exposeToPrompt: false` 与 `idempotent: true`），在规划模式下也可经 `run_action` 安全调用：

| 动作 ID | CLI 命令 | 核心参数 | 说明 |
| :--- | :--- | :--- | :--- |
| `inspect_workspace` | `helmx changes inspect` | `conversationId?`（默认 `--current`）, `terminalId?`, `scope?` (`working \| unpushed \| commit \| since`), `commit?`, `baseCommit?`（`since` 时必填） | 解析会话或终端的 `(nodeId, cwd)`，返回 Git 状态、提交列表与变更文件统计 |
| `inspect_workspace_file` | `helmx changes file` | `conversationId?`, `terminalId?`, `filePath`（必填，仓内相对路径）, `oldPath?`, `scope?`, `commit?`, `baseCommit?`, `contextLines?`（`0..20`，默认 `3`） | 返回单文件 `diff` / `untracked` / `binary` / `too_large` / `special_file` / `unchanged` / `absent` |

注：受管工作树的只读摘要与单文件检视由 [`builtin:worktree`](worktree.md) 的 `inspect_worktree` / `inspect_worktree_file` 提供，前端面板统一调度两套只读动作。

## 配置、数据边界与停用语义

- **配置与持久存储**：无插件配置项，也不创建任何 `ctx.kv`、`ctx.doc` 或 `ctx.sessionDoc`；所有探测实时执行（单次 Git 探测超时 `120,000` ms），路径与异常消息均经 `ctx.host.redact` 脱敏。
- **停用语义**：停用本插件后，工作台「改动」面板、分屏检视台、`helmx changes` 命令、`⌘K` 深链以及向 Workflow、Swarm、会话协作和文件预览贡献的四个只读插槽全部即时消失；停用 `builtin:worktree` 不影响本插件检视普通会话工作区。

## 源码与测试入口 + 相关文档

| 内容 | 位置 |
| :--- | :--- |
| 插件入口与 UI 注册 | [`packages/plugins/src/changes.ts`](../../packages/plugins/src/changes.ts) |
| 工作区只读动作与授权 | [`actions.ts`](../../packages/plugins/src/changes/actions.ts)、[`access.ts`](../../packages/plugins/src/changes/access.ts) |
| 共享只读 Git 探测引擎 | `packages/plugins/src/git-diff/`（`git-diff-probe.ts`、`git-diff-parser.ts`、`git-diff-schemas.ts`、`git-diff-types.ts`） |
| 前端共享舞台、工作台、独立屏与插槽 | `packages/plugins/src/changes/client/`（`ChangesInspectorStage.tsx`、`workbench.tsx`、`screen.tsx`、`slots.tsx`、`DiffViewer.tsx`、`useChangesInspectorModel.ts`、`turn-changes-model.ts`、`diff-model.ts`、`inspector-helpers.ts`、`copy.ts`、`styles.css`） |
| 单测、集成与前端测试 | [`packages/plugins/test/git-diff.test.ts`](../../packages/plugins/test/git-diff.test.ts)、[`packages/hub/test/changes-inspect.integration.test.ts`](../../packages/hub/test/changes-inspect.integration.test.ts)、[`packages/web/test/changes-client-interactions.test.tsx`](../../packages/web/test/changes-client-interactions.test.tsx)、[`packages/web/test/changes-inspector-model.test.tsx`](../../packages/web/test/changes-inspector-model.test.tsx) |

相关文档：
- [插件系统设计与契约](overview.md)
- [受管工作树插件（`builtin:worktree`）](worktree.md)
- [工作流与子代理编排插件（`builtin:workflow`）](workflow.md)
- [Swarm 对等协同插件（`builtin:swarm`）](swarm.md)
- [统一右侧舞台、分屏与深链约定](../conventions/web-navigation.md)
