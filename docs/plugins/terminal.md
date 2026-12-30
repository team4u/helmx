# 跨节点持久终端（`builtin:terminal`）

`builtin:terminal` 为本地与远端计算节点提供零原生依赖的交互式持久化 Web 终端：POSIX 节点（Linux / macOS / WSL2）基于 `tmux >= 3.0`，原生 Windows 节点（`win32`）基于 `psmux >= 3.4.1`（或白名单 `3.4.0` commit `bfa1503` 构建）。两种后端共用同一套 `xterm.js` 浏览器、`/ws/plugins/builtin:terminal/attach` 通道协议与 EnvFabric `/ws/node-pipe` 管道，`@helmx/node` 在任何平台都保持零 `node-pty` / 零 C++ 原生依赖。按 Hub 实例隔离的命名空间（`-L helmx-<ownerId>`）承载真实内核 PTY（POSIX）或 ConPTY（Windows）与进程保活，支持开箱运行 `shell`、`agy`、`claude`、`codex` 及自定义声明式 CLI Preset。

## 为什么好用 / 适用场景

- **零原生依赖、免 SSH 直连远端节点、POSIX 与原生 Windows 同一条链路**：复用 EnvFabric 专用子进程双向管道通道（`openPipeProcess` / `/ws/node-pipe`），`@helmx/node` 维持零 C++ 编译（仅 `birpc` + `ws` 两个纯 JS 依赖），关闭浏览器、Hub 重启甚至 `@helmx/node` 自升级期间，节点上的 `tmux` / `psmux` pane 业务进程与 PTY 持续运行。Hub 只按目标节点 `node.platform` 路由后端，Linux / macOS / Windows Hub 连接本地或远端原生 Windows 节点走同一条代码路径。
- **主标签与工作台**。同一浏览器页面内，每个终端由一个可见视口控制输入和尺寸，焦点切换时交接。
- **证据化状态引擎与冷静状态灯**：将客观进程态（`processState`）、带来源与置信度的观测信号（`agentSignal`）与用户未读态（`unreadAttention`）彻底拆分，面向 `agy`、`claude`、`codex` 与通用 Shell 构建分层证据化状态机；前端 100% 对齐 Conversation 状态灯语义（空闲/未知/已读退出零绿灯、零「运行中」噪声胶囊），同步透传至顶层 `WorkspaceTabBar`、`TabStrip`、侧栏、节点槽位与 Activity Rail 状态灯；点开终端只清未读，不篡改等待人工确认的 `needs_attention` 态。
- **极简 Quiet Surface 视口与全端一致输入体验**：全屏与右侧工作台各自只保留一条统一顶栏（零重复头部栏），搜索栏、已复制提示与回底按钮均以零占位浮层悬停于画布四角；桌面端提供零重排悬浮 `SendBox`（支持 `[+]` 插入 `@ 文件` 与图片上传、行首 `/` 唤出自定义快捷宏补全、ESC/`0x9b` 消毒、40ms 提交延迟、仅插入模式与 `Esc` 收起）以及可固定（Pin/Unpin）的桌面端快捷宏浮层 `DesktopShortcutPopover` 与统一的右侧「快捷按键与宏」管理弹窗（`TerminalShortcutsDialog`，内含「快捷宏」与「移动按键栏」双页签，服务端 `preferences` 跨设备持久化同步）；移动端采用一体式 `--bg-subtle` 底坞托盘承载同族微圆角 `SendBox`、7×2 对齐网格/单行边缘渐隐按键栏（始终保留用户展开/收起状态与切换按钮，完整支持 `Ctrl` / `Alt` / `Shift` 三态状态机）与三页签底部扩展坞（`快捷宏` | `功能键 Fn & 符号` | `裸键 ABC`，三处同步暴露粘滞修饰键用于临时组合键且硬锁 xterm 隐藏输入框）。工作台尚无终端时，空态只在快启按钮旁提示已知的节点与目录（远端节点未指定目录时只显示节点），工具栏不再重复。
- **与 Helmx 编排和工作台深度融合**：既可在顶层标签与 Helmx 对话、`builtin:changes` 原生左右分屏，也可在对话右侧工作台一键就地拉起、在链接弹窗中对远端 `localhost` 端口一键联动 `builtin:port-forward`、通过 `@` 注入脱敏后的终端输出上下文、在 `Mod+K` 秒搜并跳转待确认终端，或交由主力助理与 `builtin:workflow` 经五端平权 `ctx.action` 编排与交接。

## 快速上手

### 1. Web 桌面与移动端使用

1. 点击左侧 Activity Rail 的「**终端**」（路由 `#/views/builtin:terminal/workspace`），或按 `Mod+K` 执行「**新建终端**」，也可在「节点管理」节点详情页或对话右侧工作台的「**终端**」面板一键新建。
2. 在`<ModalDialog>` 中选择目标计算节点、工作目录（内置跨节点 `<DirectoryInput>` 浏览，Windows 节点提示 `C:\workspace\...` 形态）、Preset（按目标节点平台自动探测后端：POSIX 为 `tmux >= 3.0`，Windows 为 `psmux >= 3.4.1` 或白名单 `3.4.0` 构建，并同时探测 `agy` / `claude` / `codex` 等二进制可用性）以及可选 **CLI 启动模型**（如 `agy` 自动经 `preset_models` 实时探测 `agy models` 并带 120s 缓存与推荐静态列表回退，支持自定义模型 ID 与强制刷新），还可选填**启动环境变量**（每行一条 `KEY=VALUE`，仅限非机密变量；变量名与保留变量由服务端校验，格式错误时前端直接提示不提交），创建后即进入实时终端视图。节点后端缺失或版本不兼容时，创建按钮被禁用并展示阻断原因，同时提供「**让助理安装**」（一键打开绑定该 `nodeId` 的待命对话并预填含目标目录、锁定下载源 + SHA256 与探测复核命令的结构化指引，用户按回车即可由助理自动完成安装与校验）与「**复制安装指引**」两个快捷动作。
3. **桌面与平板工作流**：
   - **单一 46px 顶栏与 `...` 菜单**：顶栏仅保留「快捷输入」、「分屏 Diff」（`builtin:changes` 启用时）、「更多 `...`」与唯一主按钮「+ 新建终端」；查找、提取链接、自由选区、字号调节/重置、刷新画面、管理预设、显示底部按键栏与重启/关闭均收敛于 `...` 下拉菜单（只放操作项）；`node · cwd`、运行状态、终端 ID 等元数据点击顶栏标题在详情浮层查看。
   - **悬浮 Composer 风格 `SendBox`**：点击顶栏「快捷输入」按钮在画布底部以零重排浮层展开 `<SendBox>`（不压缩 xterm 尺寸、不触发 tmux 重排闪烁），支持多行编辑、`[+]` 菜单（`@ 文件`、附件上传、按当前预设排序的 `target: 'sendbox'` 快捷片段、将当前草稿存为快捷片段与管理入口）、输入 `@` 自动补全当前终端工作区文件（调用 `list_workspace_files`）、行首输入 `/` 唤出自定义快捷宏补全（仅匹配名称、按当前预设推荐分组、无匹配时自动收起放行原生 CLI 命令、复用父层宏执行器或填入输入框微调）、对包含 `{{var}}` / `{{var=default}}` / `{{opt:a|b}}` / `{{path@file}}` / `{{dir@directory}}` 变量的快捷片段自动展开共享 `<TemplateSlotComposer compact />` 行内填空（支持下拉框、跨节点文件/目录选择、必填校验与一键转纯文本微调）、`仅插入` 不回车、圆形实心发送按钮（经 bracketed-paste 消毒与 `40ms` 提交延迟）以及按 `Esc` 收起并归还焦点。
   - **完整剪贴板套件与跨节点附件上传**：支持拖选超过 `4px` 自动复制并给出右上角轻量「已复制」浮标（可在插件设置开关）、智能 `Ctrl/Cmd+C`（有选区复制，无选区发送 `SIGINT`）、`Ctrl+Shift+C/V`（安全上下文下自动识别图片与文本）、有选区右键即复制、OSC 52 只写复制（`1 MiB` 上限，拒绝 `?` 读取探测）以及非 HTTPS 局域网下的 `execCommand` 回退（严格恢复原焦点）。支持在终端画布直接粘贴截图或文件（捕获阶段拦截并防 Excel/富文本伴生图误判，兼容 Finder 中文 `file://` URL；Agent Preset 下 `Ctrl+V` 智能分流且不破坏 `shell` 中 `vim` 块选；Agent Preset 下 `Ctrl+Z` / macOS `Cmd+Z` 自动映射为标准撤销 `\x1f`（避免直启 TUI 孤儿进程组收到 `SIGTSTP` 假死，同时保留 `shell` 下的作业挂起，且「刷新画面」对直启非 Shell 根进程附带发送 `SIGCONT` 唤醒））、拖放任意文件（同步拦截文件夹并提示），以及在 `SendBox` 内通过 `[+]` 菜单选文件、拖放或粘贴插入光标处；前端经 `POST /api/plugins/builtin%3Aterminal/routes/terminals/:id/attachments?name=...`（`50 MiB` 流式上限 + Shell 安全 UTF-8 文件名清洗与 200 字节上限截断 + 并发关停锁护栏 + 离线 `409` fail-fast）通过 `EnvFabric` 跨节点落盘（常规落节点私有缓存目录，开启 `Profile.restrictToCwd` 时严格落工作区内 `.helmx/terminal-attachments/`），终端关闭或 `reconcile` 时自动清理。
   - **终端链接提取与一键端口转发**：从 `...` 菜单进入「提取链接」打开`<ModalDialog>`（`UrlExtractorDialog`），自动拼接被终端宽度软折行的多行 URL 并按最新优先去重；在远端节点识别到 `localhost` / `127.0.0.1` / `0.0.0.0` 端口且 `builtin:port-forward` 已启用时，提供「一键端口转发」直通本地。
   - **零占位悬浮搜索、回底胶囊与宿主统一后台通知**：支持 `Ctrl/Cmd+Shift+F` 或 `...` 菜单呼出右上角磨砂搜索浮层（关闭时占 `0px`，显示 `当前 / 总数` 匹配计数、区分大小写 `Aa`、正则 `.*` 与正则错误提示）；向上回看历史时右下角自动浮现圆形回底按钮；终端后台进入待确认（含服务端解析的 Hook / OSC 9/777/99 / BEL）、完成或异常退出时，由服务端投影至 `summary` 公开文档并经宿主全局「后台浏览器通知」统一提醒（与对话共用同一开关及 Service Worker / 移动端适配，点击通知直达对应终端，即使终端未在前端打开也可正常触发）。
   - **桌面端快捷宏浮层与统一管理弹窗**：支持通过 `DesktopShortcutPopover` 搜索与一键执行多步快捷宏（支持 Pin/Unpin 固定为单行快捷条，仅展示当前生效进程专属与公共快捷宏，存在进程专属宏时支持单层胶囊在「自动识别进程」与「手动锁定指定进程 / 全部」间秒切），并在统一`<ModalDialog>`（`TerminalShortcutsDialog`）中通过「快捷宏」（支持按进程筛选、命令/文本、组合键、多步序列无损三态编辑、配置任意进程名 `processes`（留空为公共快捷键）、原地修改步骤与一键固定到移动端按键栏）与「移动按键栏」（所见即所得折行预览托盘拖拽与点选微调）经 `preferences_save` 同步至服务端。
4. **移动端工作流**：
   - **顶栏去重**：`<= 680px` 下隐藏顶栏独立「+ 新建终端」主按钮，新建入口收敛为 `...` 更多菜单首项；桌面端保持顶栏主按钮、该菜单项隐藏。
   - **一体式底坞、默认快捷输入与三合一底部扩展坞**：桌面细指针默认隐藏底部按键栏（可在 `...` 菜单按需开启，不抢占物理键盘），移动端创建/打开终端默认以常驻 `SendBox` 快捷输入框模式启动（锁住 xterm 隐藏输入框且不主动聚焦拉起软键盘；仅主动点击输入框或切换打开时聚焦），底部按键栏支持 7 列等分网格/单行边缘渐隐横滑条（始终保留用户展开偏好与展开按钮）及 `Ctrl` / `Alt` / `Shift` 三态修饰键（单击 `once` 淡色描边、350ms 双击 `locked` 实心高亮，并跨按键栏、`SendBox` `beforeinput`、`功能键` 盘与 `裸键 ABC` 实时同步）；三页签底部扩展坞统一承载 `快捷宏`（2 列 Preset 优先宏盘）、`功能键` 与 `裸键`（零输入法 QWERTY），点击完快捷宏自动收起或关闭扩展坞后默认无感恢复 `SendBox` 且不主动聚焦。
   - **xterm 隐藏输入框硬锁与 GPU 视口平移**：打开 `SendBox`、`MobileShortcutDeck` 或内置虚拟键盘时均硬锁 `.xterm-helper-textarea`，防止轻点画布唤醒系统输入法；弹出系统软键盘或底部面板时冻结 `FitAddon`（绝不压缩远端 `tmux` 行数）并启用 GPU `translate3d` 平滑平移，同时支持单指惯性滚屏、380ms 长按呼出纯文本自由选区层与双指捏合缩放字号。

### 2. CLI 与受管技能

```bash
# 探测节点后端能力（按目标节点平台：POSIX tmux / 原生 Windows psmux）与已安装 CLI Preset
helmx terminal probe --node-id local --json

# 探测远端原生 Windows 节点并强制刷新探测缓存（安装 psmux 后立即生效，无需重启 helmx-node）
helmx terminal probe --node-id win-01 --refresh --json

# 探测 agy 预设在目标节点上的可用 CLI 模型（带 120s 缓存，可加 --refresh 强制重探）
helmx terminal preset-models --preset-id agy --node-id gpu-01 --json

# 在远端节点工作区创建一个指定模型的 agy 持久终端（带 requestId 防重试重复创建）
helmx terminal create --node-id gpu-01 --cwd /workspace/app --preset-id agy --model gemini-3-pro --request-id term-app-1

# 查看全部终端与三轴运行状态
helmx terminal list --json

# 发送多行文本 + 回车（对 agy/claude/codex 自动安全 bracketed-paste 消毒 + 40ms 提交延迟；支持 expected-generation CAS 与多步 --steps）
helmx terminal send --id <termId> --text "git status" --enter --expected-generation 1
helmx terminal send --id <termId> --steps '[{"key":"Down"},{"delayMs":40},{"key":"Enter"}]'

# 等待终端输出匹配子串（match-text 线性子串匹配，缺省 targets 自动收窄为 exited/offline 防 idle_hint 误唤醒）或状态跃迁
helmx terminal wait --id <termId> --match-text "BUILD_SUCCEEDED" --timeout-ms 60000

# 分页或线性检索终端回滚（支持 10000 行历史、offset 翻页、grep/context-lines、alternateScreen 诚实检测；离线仅允许纯尾部 cached_tail，分页/grep 报 409）
helmx terminal read --id <termId> --lines 120 --offset 0
helmx terminal read --id <termId> --grep "ERROR" --context-lines 3

# 按关键词检索终端工作区文件（与 SendBox @ 补全同源）
helmx terminal workspace-files --id <termId> --query actor --limit 15 --json

# 查看或更新服务端同步的快捷宏与移动端工具栏偏好
helmx terminal preferences --json
helmx terminal preferences-save --mobile-toolbar-ids '["keyboard","shortcuts","esc","ctrl-c","tab","ctrl","alt","shift","arrow-up","arrow-down","arrow-left","arrow-right","sendbox"]'

# 关闭终端并销毁隔离 tmux / psmux 会话（节点离线则写入 closing 墓碑待重连补杀）
helmx terminal close --id <termId>

# 清空终端画面与历史回滚（POSIX 走 tmux 控制模式 clear-history；Windows 走 psmux CLI exec clear-history）
helmx terminal clear --id <termId>

# 批量清理已退出终端（可加 --node-id 过滤或 --only-clean 保留非零崩溃日志）
helmx terminal prune-exited --only-clean

# 同节点同目录原样复制已有终端（保留预设/模型与私有启动配置，自动分配不重名标题 #2/#3）
helmx terminal duplicate --id <termId>

# 查询自动聚合的常用工作区目录（受 restrictToCwd 过滤）
helmx terminal workspaces --limit 20 --json
```

在对话回合中，助理按需加载受管技能 **`terminal`**，以 **Agent 优先自主驾驶**方式通过 `run_action` 编排外部 CLI Agent（按绿/黄/红三级护栏矩阵：工作区内读写与测试确认经 `read` 核验后自主驱动，跑偏或循环自主 `Escape`/`C-c` 纠偏，仅越权敏感路径、破坏性删除、远端推送/发布或登录/CAPTCHA 等红线事项停下并附原始提示移交人类在 Web 终端接管）。

### 3. 原生 Windows 节点准备（安装合格 `psmux`）

与 POSIX 节点一致，Helmx 运行时（Hub、`@helmx/node`、`builtin:terminal`）**不内置二进制下载器**，也不改动 `@helmx/node` 严格锁定的双外部依赖发版契约。Windows 节点通过**受控目录寻址 + 一键引导助理安装**闭环：

1. 在前端新建终端抽屉选中 Windows 节点后，`probe_node` 若返回 `status: 'missing'` / `'incompatible'`，创建按钮禁用并展示阻断原因与 `installHint`；点击「**让助理安装**」一键打开绑定该 `nodeId` / `cwd` 的待命对话并预填结构化指引（含目标目录、锁定下载源 + 预期 `SHA256`、验收命令），按回车即由助理自动下载校验落盘；「**复制安装指引**」可将同一份提示词复制到任意既有会话。无外网或需自编译时，可从上游仓库干净 `git clone` 后按锁定 commit 自行 `cargo build --release --target x86_64-pc-windows-gnu`（commit 字段取决于编译时是否为真实干净 git 检出，不得从 tarball 构建）。
2. 合格二进制落盘到 `<nodeDataDir>\terminal\bin\psmux-<commitOrVer>-<arch>\psmux.exe`（**镜像名必须保持 `psmux.exe`**，版本与架构放目录名；`nodeDataDir` 默认 `%USERPROFILE%\.helmx`，由 `helmx-node` 的 `--data-dir` / `HELMX_DATA_DIR` 决定）。该目录普通用户权限可写、不占用 Hub `installCliBinDir` 管理的 `<dataDir>/bin`，且**无需重启 `helmx-node` 刷新进程 `PATH`**。
3. 执行 `helmx terminal probe --node-id <id> --refresh --json` 复核 `capabilities.backend === 'psmux'` 且 `status === 'ready'`（版本门禁：`>= 3.4.1`，或 `3.4.0` 且 `buildCommit` 命中白名单 `bfa1503`），随后即可创建 PowerShell / `claude` / `codex` 等持久终端。`HELMX_PSMUX_PATH` 可显式 fail-closed 指定绝对 `psmux.exe` 路径（设置后不再探测其他位置）。

## 核心能力与工作机制

### 1. 隔离复用器单例 Actor 与水合协议（POSIX `tmux -C` / Windows `psmux -C`）

- **实例级命名空间隔离**：插件私有持久化文档 `identity` 生成 12 位 hex `ownerId`，所有后端命令统一加 `-L helmx-<ownerId>`（POSIX 另加 `-f /dev/null`，Windows 加 `-f <托管 psmux.conf>` 或 CLI 的 `-f NUL`），建会话即原子开启 `remain-on-exit on` 与 `history-limit 10000` 并打标 `@helmx_owner` 与 `@helmx_term_id`；`reconcile()` 严格校验归属后接管或清理离线 `closing` 墓碑，绝不触碰异主或未知会话。
- **Hub 单例扇出与诚实水合**：每活跃终端在 Hub 仅维持 1 条 `detachable: true` 的控制模式管道，按原始字节 `0x0A` 切行解码 `%output` 八进制转义（跨块多字节 UTF-8 零撕裂，Windows 行尾 `\r` 干净剥离），向在线浏览器按独立 `512 KiB` 背压扇出；连接/重连时以 `{ type: 'reset' }` + `capture-pane` 快照 + `256 KiB` 有界水合队列同步可见画面，序号失步自动重水合，顶栏亦提供「刷新画面」手动重绘入口（同时卸载重挂 WebGL 上下文并重建纹理图集，确保偶发 GPU/图集异常可原地恢复）。
- **公开 API WebGL 租约与浅/深色主题**：采用自适应有界 LRU WebGL 租约池（桌面 12 / 移动端 6，`preserveDrawingBuffer: true`），后台标签或 `<Activity mode="hidden">` 阻断 `0x0` `ResizeObserver` 误缩放并在超限后优雅回收最久未用实例；终端画布默认跟随界面浅/深色主题切换（浅色采用与 Markdown 同源的 Helmx Quiet Paper `#f4f4f6` 纸面 + OKHSL 降饱和纸墨色系 + `minimumContrastRatio: 2.5` 低侵入兜底，深色采用 Dracula 风格 `#1e1e1e` 画布），并可在 `...` 菜单或终端设置中单独固定为浅色或深色；主题切换与上下文恢复完全基于 xterm 公开 `clearTextureAtlas()` 与无碰撞顺序分配的 ANSI 通道微偏移实现纹理隔离（零 `_core` 私有属性侵入）。
- **节点升级协同**：`detachable: true` 管道不计入 EnvFabric 阻塞管道计数，节点 `draining` 排空时主动摘除控制管道放行升级（不杀独立进程组的 `tmux` pane 进程，Windows 上亦仅断开 `psmux -C` 客户端而不触碰 `psmux server`）；仅当存在最近 `30s` 内有真实人类交互的活跃查看终端或未结单 `wait` 时，`nodeBusyReason` 才会推迟自动升级。

### 2. 原生 Windows `psmux` 后端

- **按目标节点平台动态路由**：Hub 以 `node.platform === 'win32'` 选择 `PsmuxAdapter`，其余平台一律 `TmuxAdapter`（`getAdapter`）。适配器是**无状态纯函数**：只负责 argv、环境变量与控制指令构造，不推导远端磁盘路径、不做文件 I/O；Windows 节点的二进制路径、`<nodeDataDir>\terminal\psmux-data`、托管 `psmux.conf` 与默认 Shell 全部在 `probe` 阶段于目标节点初始化，并作为不可变 `NodeTerminalRuntimeContext` 缓存在 Hub 内存（`TerminalManager`），**不进入公开文档或前端 DTO**。
- **零 Shell 包装执行**：所有 `psmux.exe` 命令一律经 `openPipeProcess` 以 `argv` 数组直启（`shell: false`），杜绝经 `cmd.exe` 拼串导致的引号注入、代码页乱码与 `%` / `$` / `;` 展开。
- **受控二进制寻址与严格白名单门禁**：
  - 显式覆盖 **fail-closed**：节点设置 `HELMX_PSMUX_PATH` 时仅校验该路径（必须是绝对盘符 / UNC 路径且镜像名严格为 `psmux.exe`），缺失或未通过门禁直接报错，绝不静默回退其他路径；
  - 自动择优：未设置时同时探测系统 `PATH` 中的 `psmux.exe`（**禁止 `tmux.exe` 别名**，因其隐藏 commit hash）与受控目录 `<nodeDataDir>\terminal\bin\psmux-*\psmux.exe`，在所有通过门禁的候选中优先更高版本（同版本优先 `PATH`）；
  - 目录布局固定为 `<nodeDataDir>\terminal\bin\psmux-<commitOrVer>-<arch>\psmux.exe`（如 `psmux-bfa1503-x64\psmux.exe`）：**可执行文件名必须保持 `psmux.exe`**，因为 psmux 以镜像名查找自己的 server，改名为 `psmux-<commit>-x64.exe` 会启动一个永远找不到的 server；版本化目录名规避 Windows 对运行中 `.exe` 的文件写锁，升级新构建无需强杀存活终端，`probe(refresh: true)` 即时生效且无需重启 `helmx-node`；
  - 版本门禁：`>= 3.4.1` 判定 `ready`；`3.4.0` 仅当 commit 命中静态白名单（`bfa1503`，含控制模式 `send-keys -H` / `capture-pane` / `C-c` / `respawn-pane -k` / Win10 conhost 键入等全部上游修复）才 `ready`，其余一律 `incompatible`（无黑名单、无日期判定）。官方 `v3.4.0 (20aa1d7)` 因明文 `cc_debug.log` 与控制模式故障被拦截。
- **完全状态隔离**：每次执行注入 `PSMUX_DATA_DIR=<nodeDataDir>\terminal\psmux-data` 与 `PSMUX_NO_WARM=1`（两者为受管保留键，调用方与自定义 Preset 禁止覆写），彻底隔离 `%USERPROFILE%\.psmux`，避免污染宿主机个人配置或被外部 `kill-server` 误伤；`unsetEnv` 剔除 `PSMUX_*_DEBUG`（中缀通配符）、`PSMUX_LATENCY_LOG`、`TMUX`、`PSMUX`、`SHELL`，防止宿主机残留调试开关重新开启明文日志、嵌套复用器拒绝启动或 Git Bash / MSYS2 的 `SHELL` 劫持默认 Shell。显式 `env` 永远优先于剔除清单，且 `buildExecEnv` 同步过滤调用方 env 中的同类键。
- **托管 `psmux.conf`**：`probe` 在节点按内容 SHA256 幂等原子写入，`new-session -f` 加载；**每行必须 `set -g <opt> <val>`**（psmux 对裸 `option value` 行静默不生效）。固定项：`warm off`、`default-shell "<探测到的 PowerShell 绝对路径>"`、`default-terminal "xterm-256color"`、`escape-time 10`、`history-limit 10000`、`status off`、`remain-on-exit on`、`focus-events on`、`mouse off`、`allow-passthrough off`（阻止 DCS 透传直达浏览器）、`claude-code-fix-tty off`（避免 psmux 默认注入 `--teammate-mode` 触发后台 `split-window`，破坏单窗格 `xterm.js` 视图）、`conpty-host auto`。
- **默认 Shell**：优先 `pwsh.exe`（PowerShell 7+），缺失时回退 `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`，实际 `defaultShell` 在 `probe_node` 与前端显式展示。
- **命令差异**：所有短参数拆开（如 `-p -e -S - -t <target>`），每条命令显式携带 `-t <target>`（per-session server 模型）；resize 为 `refresh-client -C <cols>,<rows>`（逗号分隔）；控制模式附着为 `-L <ns> -f NUL -C attach-session -t <s>`（实测选用 `-C`，`-CC` 的 `\x1bP1000p` 分帧会污染字节流）；`clear-history` 在控制模式报 unknown command，统一走 CLI `exec`；`list-sessions` 无 server 时 exit 1 + `no server running on <dir>` 被归类为"空列表"而非查询失败，避免关闭最后一个会话后留下永久 `closing` 墓碑。
- **控制模式协议加固**：`TmuxControlParser` 对 `%output` / `%extended-output` 统一剥离行尾 `\r`，忽略空行；`%begin` 的 `flags` 恒为 `1`；向控制 stdin 写入非 UTF-8 字节会立刻断连，因此字面输入统一十六进制编码，并以 UTF-8 码点与完整 ANSI/VT 序列为边界分片（单批 `256B`），中文与方向键永不劈开；`Ctrl+C` 统一走命名键 `C-c`；单条控制命令 `5s` 超时熔断后 `detach()` 并重连，防止静默死锁。
- **建会话与归属打标**：`new-session -d -s <s> -c <cwd> -x <cols> -y <rows> [-e K=V ...] -P -F "#{pane_id}" [-- command args]`，随后单次 `set-option -t <s> @helmx_owner <ownerId> ; set-option -t <s> @helmx_term_id <id>` 原子打标，失败立即 `kill-session` 回滚；`new-session` / 控制连接启动失败时自动 best-effort 读取 `<PSMUX_DATA_DIR>\server-startup.log` 尾部（经 `ScopedNodeFs.readTextTail()` 与 `ctx.host.redact` 脱敏）附入诊断，便于定位 ConPTY / Job Object / 环境变量块超限（>32KB）等 Win32 底层错误。
- **跨重启存活**：浏览器断开、Hub `stop()`、Node 断开重连均只断开控制客户端，绝不发送 `kill-session`；psmux server 以脱离守护进程生命周期的方式常驻，Windows `@helmx/node` 重启（`schtasks` 任务或手工停止）后，通过 `-L helmx-<ownerId>` 与 `@helmx_owner` / `@helmx_term_id` 准确找回并恢复画面。
- **Windows 工作目录边界**：创建 / 重启要求目标目录已存在且为目录，经 EnvFabric `scopedFs.canonicalRoot()`（本地与远端均直接调用 Node `fs.realpath`，零子进程）一次性穿透 Symlink、Directory Junction（`mklink /J`）、挂载点、`SUBST` 盘符与 8.3 短路径；入参预检在进入远端解析前即拒绝控制字符、NT 设备 / 扩展长度前缀（`\\.\`、`\\?\`）、盘符相对路径（`C:foo`）、Alternate Data Streams（去掉盘符后其余含 `:`）与各路径段的 Windows 保留设备名（`CON`、`PRN`、`AUX`、`NUL`、`COM1`–`COM9`、`LPT1`–`LPT9`，含 `NUL.txt` 形式）；远端返回的真实路径剥离 `\\?\UNC\` / `\\?\` 前缀后必须为完整盘符绝对路径或标准 UNC 路径，按大小写不敏感段边界前缀匹配做包含判定（`C:\work2` 无法绕过 `C:\work`，盘符根与 UNC 共享根尾斜杠保留）。
- **Preset 命令解析**：psmux 从不搜索 `PATH`，`.ps1` 也无法被 `CreateProcessW` 直启。Windows 节点的 Preset 命令 fail-closed 解析为探测到的绝对 `.exe` / `.cmd` / `.bat` / `.ps1` 路径（`.ps1` 以 `powershell -NoProfile -ExecutionPolicy Bypass -File` 包装），裸名或相对路径直接 `400 validation_error` 并附诊断。
- **首期限制**：Windows 节点沿用跳过 POSIX `ps` 后代进程树探测的降级策略，状态判定依赖屏幕渲染启发式、OSC/BEL 与控制通道元数据刷新；非受限远端 Windows 节点的附件缓存维持显式 `501 not_supported`（`Profile.restrictToCwd` 场景仍经 `scopedFs` 落盘到工作区 `.helmx/terminal-attachments/`）。

### 3. 声明式 Preset、CLI 模型探测与权限安全

- 内置 `shell`、`agy`、`claude`、`codex` 四个预设（支持 `modelFlag`、`defaultModel` 与静态推荐 `models`），支持零代码增删改或覆写（上限 `50` 条）。
- **`preset_models` 实时探测与回退**：对 `agy` 预设按 `(nodeId, presetId)` 带 `120s` TTL 缓存执行纯 argv `agy models` 探测并解析可用模型列表；探测失败、超时或节点离线时诚实返回 `probed: false`、`probeReason` 及静态推荐列表，绝不伪造实时结果。
- 严格纯 argv 传参（绝不拼 `sh -c`），模型参数严格校验 `MODEL_ID_PATTERN` 防止选项注入，禁用 `HELMX_TOKEN`、`HELMX_EXECUTION_SCOPE`、`HELMX_TERMINAL_ID`、`HELMX_TMUX_SOCKET`、`LD_PRELOAD`、`LD_LIBRARY_PATH`、`DYLD_INSERT_LIBRARIES`、`PSMUX_DATA_DIR`、`PSMUX_NO_WARM` 等保留环境变量；创建时仅注入 `HELMX_TERMINAL_ID` 与 `HELMX_TMUX_SOCKET`。
- **资源绑定 WS Ticket + `Origin` 强校验**：浏览器通过 Bearer 鉴权的 `POST /api/plugins/builtin%3Aterminal/channels/attach/ticket` 换取绑定 `{ terminalId }` 的 `10s` 单次 Ticket，`/ws/plugins/builtin%3Aterminal/attach` 在 `upgrade` 阶段拒绝 `Origin: null` 与跨站第三方源（`403`），首帧纯 Ticket 认证严禁篡改授权目标。
- **`Profile.restrictToCwd` 与 Plan Mode**：受限会话调用 `create` / `list` / `read` / `send` / `wait` / `restart` / `rename` / `close` / `probe_node` / `list_workspace_files` 全链路校验同节点与词法/规范工作目录边界（越界报 `403 path_outside_workspace`）且禁止任意非预设命令覆写；`preset_save` / `preset_delete` / `preferences_save` 允许普通非受限会话、CLI 与 Web UI 平权调用，在 `Profile.restrictToCwd` 受限会话或无法核验作用域时 fail-closed 拒绝（`403 path_outside_workspace`）；Plan Mode 自动拦截全部非幂等写动作。
- **平台边界（按目标节点能力门控，零硬编码拦截）**：`probe_node` 按目标节点 `node.platform` 路由后端并返回 `capabilities.backend`（`'tmux' | 'psmux'`）与 `status`（`'ready' | 'missing' | 'incompatible' | 'error'`），仅在 `ready` 时允许创建；POSIX 节点缺 `tmux >= 3.0` 报 `409 terminal_tmux_unavailable`，Windows 节点缺合格 `psmux` 报 `409 terminal_psmux_unavailable`，仅不支持架构（非 `x64` / `arm64`）才报 `400 terminal_platform_unsupported`。任意平台的浏览器与 Hub 连接任意平台的远端节点均正常可用。
- **`probe_node` 返回契约**：`capabilities` 除 `platform` / `supported` / `backend` / `status` / `available` / `version` / `installedBinaries` / `probedAt` / `errorCode` / `errorMessage` 与各项 `supports*` 能力位外，Windows 节点额外返回 `arch`（`x64` / `arm64`，经 `PROCESSOR_ARCHITEW6432` 识别真实系统架构）、`buildCommit` / `buildDate`（`psmux -V` 括号内字段）、`defaultShell`（实际解析到的 PowerShell 绝对路径）、`managedBinDir`（`<nodeDataDir>\terminal\bin`）与 `installHint`（后端缺失 / 不兼容时的可执行安装指引，含推荐落盘路径）。前端在 `status !== 'ready'` 时禁用创建按钮、展示阻断原因，并提供「让助理安装」（经 `ctx.openAgentStandby(defaultProfileId, { split: true, nodeId, cwd, appendText, dedupeToken })` 一键打开绑定该节点的待命对话并预填结构化指引）与「复制安装指引」两个快捷动作。

#### 资源授权与撤权

[本机策略](../guides/resource-access.md)按当前调用者和上游委托生效。下表中的实例、预设、偏好与终端节点入口均使用 `provider: builtin:terminal`。计算节点另用 `core:nodes` 的 `node`，ID 为实际节点 ID。实例授权和计算节点授权都必须满足。

| 操作 | Terminal 资源与权限 | 计算节点权限 |
| --- | --- | --- |
| 读取、等待、搜索、补全、引用、解析工作区 | `terminal/<终端 ID>` 的 `read` | `read` |
| 输入、交互通道 | 实例 `send` | `run` |
| 重启、关闭、清屏、调整尺寸、重绘、重新同步 | 实例 `control` | `run` |
| 改名、标为已读 | 实例 `write` | `read` |
| 上传附件 | 实例 `write` | `write`，远端缓存初始化还要 `run` |
| 创建、探测 | `node/<节点 ID>` 的 `run`，可继承计算节点授权 | `run` |
| 复制 | 源实例和终端节点入口的 `run` | `run` |
| 读取和管理预设 | `preset/<预设 ID>` 的 `read` 和 `manage` 分别控制读取和变更 | 模型列表检查 `read`，`agy` 探测检查 `run` |
| 读取和修改快捷宏、工具栏 | `preferences/all` 的 `read` 和 `manage` 分别控制读取和变更 | 无 |

- 创建和复制还需读取所选预设和新实例。按 `requestId` 命中已有实例时，检查实际返回的实例和节点。关闭前记录授权目标，删除记录后仍按原 ID 与节点复核读取权。已落盘的关闭意图和未提交进程的回收由插件负责，节点离线时保留关闭墓碑。
- `list`、补全、搜索、最近工作区与批量操作先过滤再计数或截断。项目工作区另查项目、节点和工作区读取权。文件清单和附件来源按 `core:workspace` 的目录、相对文件链检查，缓存命中也复核。产物读取遵循宿主的来源会话与分叉规则。上传在写入前再次核对会话归属、实例和节点。
- `sessions`、`summary`、`presets` 和 `preferences` 按读取者投影。角标与工作状态只统计可见终端。隐藏的内置预设不会因浏览器加载默认目录而重新出现。
- WS 签票与连接均检查当前权限。带初始尺寸的票还要求 `control`。连接按签票委托复核输入、控制消息和输出帧，撤权后在下一次检查时以 `4003` 关闭。等待、延迟输入、引用提交和异步结果交付同样复核。撤权无法追回已送达的数据或撤销节点已经执行的命令。

### 4. 证据化三轴状态引擎与数据面脱敏

- **`processState`**：`'starting' | 'running' | 'exited' | 'offline' | 'error'`。
- **`agentSignal`**：`{ kind: 'unknown' | 'working' | 'needs_attention' | 'idle_hint', source: 'none' | 'hook' | 'osc_bell' | 'tmux_meta' | 'output_heuristic', confidence: 'high' | 'medium' | 'low', summary?, updatedAt }`。
  - **多源分层证据**：① 最高优先级显式 Hook（`tmux -L "$HELMX_TMUX_SOCKET" set-option -p @helmx_state "<kind>[:<summary>]"`）；② OSC 9/777/99 与 BEL（结合输入/输出上下文防光标噪声误报）；③ `tmux` 前台进程元数据（`pane_current_command` 精确区分空闲 Shell 与执行中的命令，以及 `agy`/`claude`/`codex` 等 Agent 进程）；④ 带可见行窗口与去抖的 `agy`/`claude`/`codex` 专属 TUI 特征检测（精准区分思考/执行动画、等待审批/确认提示与空闲输入提示，屏蔽单纯回车回显或时钟刷新误触发）。
  - **顶层标签与多处视图一致**：通过 `@helmx/ui` `<Screen tabStatusTone tabStatusLabel>` 通用状态灯协议将同一套 `resolveTerminalStatusPresentation` 映射同步到 `WorkspaceTabBar`、`TabStrip`、侧栏、节点详情与视口顶栏。
- **`SecretStash` 脱敏**：所有 `ctx.action` 出参、`@` 上下文解析（`HELMX_CONTEXT_RESOLVER_CAPABILITY_ID`）、`Mod+K` 搜索结果与 `ctx.doc` 强制脱敏；浏览器交互 WS 二进制流面向人类原样直通。

## 动作、通道与 CLI 速查

本插件不注册模型工具，共暴露 **26 个**公开 `ctx.action`（均设 `visibility: 'public'`、`exposeToPrompt: false`）与 **1 条**交互式 WS 通道 `attach`：

| 动作 | CLI 命令 | 幂等 | 说明 |
| :--- | :--- | :---: | :--- |
| `list` | `helmx terminal list` | 是 | 列出全部受管终端及三轴运行态、`nodeOnline` |
| `mark_read` | `helmx terminal mark-read [--id <id>] [--all]` | 是 | 清除单个或全部可访问终端的未读提醒状态（`unreadAttention`） |
| `probe_node` | `helmx terminal probe --node-id <id> [--refresh]` | 是 | 按目标节点平台探测后端（POSIX `tmux` / 原生 Windows `psmux`）能力、版本白名单门禁结果与已安装 Preset；Windows 节点同时幂等初始化托管 `psmux.conf` 与隔离数据目录，`--refresh` 在安装 / 升级二进制后即时生效 |
| `create` | `helmx terminal create --node-id <id> --cwd <dir>` | 否 | 创建持久终端；支持 `--preset-id`、`--model`、`--title`、`--command`、`--args`、`--env`、`--request-id` 去重；省略 `--title` 时在提交锁内自动分配不重名标题（`<Preset> (<folder>)`、`<Preset> #2 (<folder>)`…） |
| `duplicate` | `helmx terminal duplicate --id <id> [--title <str>] [--cols <n>] [--rows <n>] [--request-id <id>]` | 否 | 在原终端同一节点与工作目录下克隆新终端，保留预设、模型与私有启动配置并自动去重命名（受 `restrictToCwd` 守卫） |
| `recent_workspaces` | `helmx terminal workspaces [--node-id <id>] [--limit <n>]` | 是 | 列出常用工作区目录并去重（受 `restrictToCwd` 守卫） |
| `read` | `helmx terminal read --id <id> [--lines <n>] [--offset <n>] [--grep <s>] [--case-sensitive] [--context-lines <n>] [--ansi]` | 是 | 读取或检索回滚（单页默认 `120`、上限 `500` 行，支持 `offset` 确定性翻页、零正则线性 `grep` + 上下文、`alternateScreen` 诚实上报；在线 `live_tmux`，离线纯尾部 `cached_tail`、分页/搜索诚实报 `409 node_offline`；全量脱敏） |
| `send` | `helmx terminal send --id <id> [--text <s>] [--enter] [--keys <json>] [--bracketed-paste <mode>] [--enter-delay-ms <n>] [--steps <json>]` | 否 | 发送字面文本（`<= 64 KiB`，对已知 TUI/Agent 多行自动消毒并启用 bracketed paste 与 `40ms` 提交延迟，普通 Shell 不污染）、白名单具名按键（每帧最多 `32` 个，越界或含非法项整帧拒绝）或受控多步 `steps`（`1..32` 步、每步至少含 `text`/`key`/`delayMs` 之一、总延迟 `<= 30s`、计入 `liveTasks` 且可取消）；同一终端的 `send` 与 `restart` 共用串行锁（按键永不交叉写入），`requestId` 对在途重试去重，支持 `expectedGeneration` CAS |
| `wait` | `helmx terminal wait --id <id> [--targets <json>] [--match-text <s>] [--match-case-sensitive] [--timeout-ms <n>]` | 是 | 等待线性子串 `matchText` 出现（`matchedTarget: 'match_text'` + 脱敏 `matchedLine`，缺省 `targets` 自动收窄为 `exited`/`offline`）或进入 `needs_attention` / `idle_hint` / `exited` / `offline`（默认 `60s`、上限 `300s`，响应取消信号） |
| `restart` | `helmx terminal restart --id <id> [--expected-generation <n>]` | 否 | 重启已退出终端并递增 `generation`（支持 CAS；沿用私有存储的 `command`/`args`/`env` 与 `model`） |
| `rename` | `helmx terminal rename --id <id> --title <str>` | 否 | 修改终端标题（`1..120` 可打印字符） |
| `close` | `helmx terminal close --id <id>` | 否 | 销毁远端 `tmux` / `psmux` 会话并移除记录；仅在确认远端会话已不存在或 `kill-session` 成功后才删除，节点离线或未确认时保留 `closing` 墓碑由 `reconcile` 重试（`tombstoned: true`） |
| `presets_list` | `helmx terminal presets` | 是 | 列出可读的内置与自定义 Preset（公开投影不含 `command`/`args`/`env`） |
| `preset_save` | `helmx terminal preset-save --id <id> --name <name>` | 否 | 新增或覆写声明式 CLI Preset（支持 `statusStrategy`、`blockedPatterns`、`workingPatterns`、`modelFlag`、`defaultModel`、`models`、`env`，保存后策略即时热更新到运行中终端）；`command`/`args`/`env` 私有存储且不回显，已存在预设省略即保留原值；非受限会话取得预设管理权后可写，`Profile.restrictToCwd` 受限会话报 `403 path_outside_workspace` |
| `preset_delete` | `helmx terminal preset-delete --id <id>` | 否 | 删除自定义 Preset 或重置内置 Preset 覆写；非受限会话取得预设管理权后可写，`Profile.restrictToCwd` 受限会话报 `403 path_outside_workspace` |
| `preset_models` | `helmx terminal preset-models --preset-id <id> [--node-id <id>] [--refresh]` | 是 | 列出指定 Preset 的静态推荐模型与节点实时 CLI 探测模型（`agy models`，120s 缓存） |
| `list_workspace_files` | `helmx terminal workspace-files --id <id> [--query <q>] [--limit <n>]` | 是 | 检索终端工作目录内的文件候选（驱动 `SendBox` `@` 补全，受 `restrictToCwd` 守卫） |
| `complete_terminals` | `helmx terminal complete` | 是 | 返回 `@` 补全器结构化 `ContextReference` 候选项 |
| `preferences_get` | `helmx terminal preferences` | 是 | 获取服务端同步的快捷宏列表与移动端工具栏配置 |
| `preferences_save` | `helmx terminal preferences-save` | 否 | 校验并保存服务端同步的快捷宏（上限 `64` 条、每条 `1..32` 步，`delay` 步骤可省略 `value`，支持 `processes` 进程作用域（留空为公共快捷键）与 `target: 'terminal' \| 'sendbox'`）与移动端工具栏顺序（上限 `32` 项）；支持全量 `keybindings` 覆盖或互斥的增量 `upsertKeybindings` / `removeKeybindingIds`（删除时联动清理 `mobileToolbarIds` 中的 `kb:<id>`）；`Profile.restrictToCwd` 受限会话报 `403 path_outside_workspace` |
| `upload_attachment` | `helmx terminal upload-attachment --id <id> [--artifact-id <id> [--conversation-id <id>]] [--source-path <path>] [--filename <name>]` | 否 | `artifactId` 与 `sourcePath` 二选一。前者读取有权访问的产物，可指定所属会话。后者读取终端节点工作目录内的相对路径，使用 `/` 分隔，最大 50 MiB。与 Web 上传共用文件名清洗、存储和关闭清理。调用会话或终端绑定会话任一受限时，核验工作区后落在 `.helmx/terminal-attachments/`。只返回节点、受管路径与元数据，发送路径需另调 `send` |
| `resize` | `helmx terminal resize --id <id> --cols <n> --rows <n> [--expected-generation <n>]` | 否 | 请求 10–500 列、4–200 行，回读实际尺寸。后续聚焦的 Web 视口可再次调整 |
| `redraw` | `helmx terminal redraw --id <id> [--expected-generation <n>]` | 否 | 重绘并保留历史，POSIX 下会尝试唤醒直接启动的非 Shell 根进程 |
| `resync` | `helmx terminal resync --id <id> [--expected-generation <n>]` | 否 | 必要时重新附着，发起已连接视图的快照刷新并返回脱敏后的实时可见文本 `content`。三种视口动作均返回 `generation`、`cols`、`rows`、`alternateScreen`，离线时拒绝操作 |
| `clear` | `helmx terminal clear --id <id>` | 否 | 清空正常缓冲区的终端画面与历史回滚（POSIX 走 `tmux` 控制模式 `clear-history`，Windows 走 `psmux` CLI `exec clear-history`；`alternateScreen` 模式下仅重绘不抹除历史） |
| `prune_exited` | `helmx terminal prune-exited [--node-id <id>] [--only-clean]` | 否 | 按作用域批量关闭已退出终端并销毁隔离 `tmux` 会话（`--only-clean` 仅清理 `exitCode === 0`） |

## 存储与停用语义

工作区和远端缓存可能由多个 Hub 共用。终端附件在这些位置使用 `<终端 ID>.<ownerId>` 子目录，关闭终端时只清理本实例记录的位置。本地非受限缓存位于独立数据目录内，按终端 ID 分目录。

- **分层存储**：`identity`（私有持久化 `ownerId`）、`sessions`（公开持久化终端目录，上限 `100`，不含启动配置）、`presets`（公开持久化预设元数据，上限 `50`，不含启动配置）、`launch`（**私有**持久化：每个终端 / 预设的 `command`/`args`/`env` 启动配置，可能携带凭据，永不进入公开文档、SSE 或动作 DTO；`restart` 据此原样重启）、`preferences`（公开持久化快捷宏与移动端工具栏偏好，跨设备同步）、`summary`（瞬态轻量公开文档，仅含角标 3 标量与每终端离散标题/状态灯字段，零高频时间戳）。
- **作用域 fail-closed**：绑定对话的动作与 `@` 上下文解析按角色的 `restrictToCwd` 和会话实际节点、目录校验；Profile 读取失败或对话不存在时拒绝（`403 path_outside_workspace`），`Mod+K` 搜索 / 建议在无法核实作用域时不返回任何终端。
- **设备本地视图态**：字号、终端配色模式（跟随界面 / 浅色 / 深色）、侧栏折叠、划词自动复制、桌面快捷浮层固定态、底部按键栏显隐/展开态与移动端当前展开的底部面板均经 `@helmx/ui` `usePersistedState` 按 `local`/`session` 分层管理，严禁直读写裸 `localStorage`。
- **两段式停用**：存在 `open` 终端、活跃浏览器 WS 连接或进行中的 `wait` 时，停用插件被 `inUse()` 拦下报 `409 plugin_in_use`；使用 `--force` 停用时，插件按确定性 5 步释放资源（中止 `wait` -> 撤销 Ticket 并以 `4009 plugin_stopped` 断开 WS -> 仅关闭复用器控制客户端管道，**绝不杀节点 `tmux` Server / `psmux server`** -> 清理定时器与事件监听 -> 落盘文档）。停用后界面入口、动作、CLI 与受管技能 `terminal` 即时消失；重新启用后 `reconcile()` 无损接回存量 `tmux` / `psmux` 会话。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 插件入口、通道、22 动作、搜索与上下文解析 | `packages/plugins/src/terminal.ts` |
| 契约、常量与 22 动作 JSON Schema（含跨后端 `probe_node` 能力结构） | `packages/plugins/src/terminal/contracts.ts` |
| 单例 Actor、Manager、模型探测缓存与按节点平台的双后端路由 | `packages/plugins/src/terminal/actor-manager.ts`、`actor-session.ts` |
| 无状态双后端适配器：`TmuxAdapter` / `PsmuxAdapter`、`psmux` 版本白名单门禁、Windows 节点探测脚本、托管 `psmux.conf`、UTF-8 / VT 感知分片器 | `packages/plugins/src/terminal/multiplexer-adapter.ts` |
| 控制模式字节级协议解析（含 CRLF 剥离）与纯 argv 命令构建 | `packages/plugins/src/terminal/tmux-protocol.ts`、`tmux-commands.ts` |
| 证据化三轴状态机、尾窗缓冲与 Preset/偏好/跨平台路径守卫（含 Windows 路径边界） | `packages/plugins/src/terminal/state-machine.ts`、`ring-buffer.ts`、`presets.ts` |
| 跨节点附件与 `restrictToCwd` 落盘 | `packages/plugins/src/terminal/attachments.ts` |
| 受管技能资产 | `packages/plugins/src/terminal/skill/SKILL.md` |
| 桌面/移动端前端组件（视口、SendBox/流式按键栏/快捷宏抽屉/虚拟键盘/剪贴板链接） | `packages/plugins/src/terminal/client/` |
| 测试 | `packages/plugins/test/terminal-core.test.ts`、`packages/plugins/test/terminal-multiplexer-adapter.test.ts`、`packages/plugins/test/terminal-client.test.tsx`、`packages/plugins/test/terminal-shortcuts-mobile.test.tsx`、`packages/hub/test/terminal-e2e.integration.test.ts`（POSIX `tmux` 全栈套件 + win32 `psmux` 验收套件，按目标节点能力门控） |

## Windows 节点运维风险与排查兜底

| 风险场景 | 现象 | 排查与兜底方式 |
| :--- | :--- | :--- |
| 任务计划程序或外部服务包装器重启连杀进程树 | 重启 Node 守护进程后终端 `$PID` 消失 | 核查 `schtasks` / 服务包装器 Job Object 配置与 `<PSMUX_DATA_DIR>\server-startup.log`；`psmux server` 必须以脱离守护进程生命周期的方式常驻 |
| 端点防火墙或代理拦截 `127.0.0.1` 回环 | `psmux` 命令间歇触发 `5s` 超时或重连 | 在端点安全软件放行 `psmux.exe` 本地回环通信 |
| 节点进程账号或完整性级别变更 | `Ctrl+C` 静默无反应或目录权限失败 | 保持 Node 守护进程重启前后账号与 Integrity Level 一致，排查 `server-startup.log` 中 `AttachConsole err=5` |
| Win10 / Server 缺少 OpenConsole | 部分全屏 TUI 折行异常或 `alternate_on` 恒为 `0` | 保持 `conpty-host auto`，建议节点安装 Windows Terminal / OpenConsole 或升级 Windows 11 22H2+ |
| 节点未安装 PowerShell 7 | 默认进入 PowerShell 5.1 | `probe` 自动降级 `powershell.exe` 并在前端显式展示实际 `defaultShell` |
| 旧版 `@helmx/node` 未同步升级 | 带 `unsetEnv` 的管道请求被拒为 `invalid` | `unsetEnv` 属协议扩展字段，先升级或同步升级 `@helmx/node` 再由 Hub 向该节点下发带 `unsetEnv` 的请求 |
| 非受限远端 Windows 节点上传附件 | `501 not_supported` | 首期仅支持 `Profile.restrictToCwd` 场景经 `scopedFs` 落盘到工作区 `.helmx/terminal-attachments/`；非受限缓存后续按需扩展 |
| 残留的 `psmux` 会话需独立清理 | Hub 已回退或会话失去归属 | 在节点执行 `PSMUX_DATA_DIR=<nodeDataDir>\terminal\psmux-data psmux.exe -L helmx-<ownerId> kill-server`（仅清该 Hub 命名空间，不触碰 `%USERPROFILE%\.psmux`） |

## 相关文档

- [EnvFabric 节点执行与通道](../architecture/envfabric.md)：跨节点 `openPipeProcess`（`/ws/node-pipe`、`unsetEnv`）与节点升级排空机制
- [插件系统设计与契约](overview.md)：`ctx.channel`、`prepare -> start -> reconcile` 与两段式停用
- [CLI 命令参考](../cli/reference.md)：`helmx terminal` 动态子命令参考
