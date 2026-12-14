# 跨节点持久终端（`builtin:terminal`）

`builtin:terminal` 为本地与远端 POSIX 计算节点（Linux / macOS / WSL2）提供零原生依赖的交互式持久化 Web 终端，基于按 Hub 实例隔离的 `tmux -L helmx-<ownerId> -f /dev/null -C`（Control Mode）承载真实内核 PTY 与进程保活，支持开箱运行 `shell`、`agy`、`claude`、`codex` 及自定义声明式 CLI Preset。

## 为什么好用 / 适用场景

- **零原生依赖、免 SSH 直连远端节点**：复用 EnvFabric 专用子进程双向管道通道（`openPipeProcess` / `/ws/node-pipe`），`@helmx/node` 维持零 C++ 编译（仅 `birpc` + `ws` 两个纯 JS 依赖），关闭浏览器、Hub 重启甚至 `@helmx/node` 自升级期间，节点上的 `tmux` pane 业务进程与 PTY 持续运行。
- **证据化状态引擎与冷静状态灯**：将客观进程态（`processState`）、带来源与置信度的观测信号（`agentSignal`）与用户未读态（`unreadAttention`）彻底拆分，面向 `agy`、`claude`、`codex` 与通用 Shell 构建分层证据化状态机；前端 100% 对齐 Conversation 状态灯语义（空闲/未知/已读退出零绿灯、零「运行中」噪声胶囊），同步透传至顶层 `WorkspaceTabBar`、`TabStrip`、侧栏、节点槽位与 Activity Rail 状态灯；点开终端只清未读，不篡改等待人工确认的 `needs_attention` 态。
- **极简 Quiet Surface 视口与全端一致输入体验**：全屏与右侧工作台各自只保留一条统一顶栏（零重复头部栏），搜索栏、已复制提示与回底按钮均以零占位浮层悬停于画布四角；桌面端提供零重排悬浮 `SendBox`（支持 `[+]` 插入 `@ 文件` 与图片上传、行首 `/` 唤出自定义快捷宏补全、ESC/`0x9b` 消毒、40ms 提交延迟、仅插入模式与 `Esc` 收起）以及可固定（Pin/Unpin）的桌面端快捷宏浮层 `DesktopShortcutPopover` 与统一的右侧「快捷按键与宏」管理抽屉（`TerminalShortcutsDrawer`，内含「快捷宏」与「移动按键栏」双页签，服务端 `preferences` 跨设备持久化同步）；移动端采用一体式 `--bg-subtle` 底坞托盘承载同族微圆角 `SendBox`、7×2 对齐网格/单行边缘渐隐按键栏（始终保留用户展开/收起状态与切换按钮，完整支持 `Ctrl` / `Alt` / `Shift` 三态状态机）与三页签底部扩展坞（`快捷宏` | `功能键 Fn & 符号` | `裸键 ABC`，三处同步暴露粘滞修饰键用于临时组合键且硬锁 xterm 隐藏输入框）。
- **与 Helmx 编排和工作台深度融合**：既可在顶层标签与 Helmx 对话、`builtin:changes` 原生左右分屏，也可在对话右侧工作台一键就地拉起、在链接抽屉中对远端 `localhost` 端口一键联动 `builtin:port-forward`、通过 `@` 注入脱敏后的终端输出上下文、在 `Mod+K` 秒搜并跳转待确认终端，或交由主力助理与 `builtin:workflow` 经五端平权 `ctx.action` 编排与交接。

## 快速上手

### 1. Web 桌面与移动端使用

1. 点击左侧 Activity Rail 的「**终端**」（路由 `#/views/builtin:terminal/workspace`），或按 `Mod+K` 执行「**新建终端**」，也可在「节点管理」节点详情页或对话右侧工作台的「**终端**」面板一键新建。
2. 在右侧 `<DetailDrawer>` 中选择目标计算节点、工作目录（内置跨节点 `<DirectoryInput>` 浏览）、Preset（自动探测节点 `tmux >= 3.0` 能力及 `agy` / `claude` / `codex` 等二进制可用性）以及可选 **CLI 启动模型**（如 `agy` 自动经 `preset_models` 实时探测 `agy models` 并带 120s 缓存与推荐静态列表回退，支持自定义模型 ID 与强制刷新），还可选填**启动环境变量**（每行一条 `KEY=VALUE`，仅限非机密变量；变量名与保留变量由服务端校验，格式错误时前端直接提示不提交），创建后即进入实时终端视图。
3. **桌面与平板工作流**：
   - **单一 46px 顶栏与 `...` 菜单**：顶栏仅保留「快捷输入」、「分屏 Diff」（`builtin:changes` 启用时）、「更多 `...`」与唯一主按钮「+ 新建终端」；查找、提取链接、自由选区、字号调节/重置、刷新画面、管理预设、显示底部按键栏与重启/关闭均收敛于 `...` 下拉菜单（只放操作项）；`node · cwd`、运行状态、终端 ID 等元数据点击顶栏标题在详情浮层查看。
   - **悬浮 Composer 风格 `SendBox`**：点击顶栏「快捷输入」按钮在画布底部以零重排浮层展开 `<SendBox>`（不压缩 xterm 尺寸、不触发 tmux 重排闪烁），支持多行编辑、`[+]` 菜单（`@ 文件`、附件上传、按当前预设排序的 `target: 'sendbox'` 快捷片段、将当前草稿存为快捷片段与管理入口）、输入 `@` 自动补全当前终端工作区文件（调用 `list_workspace_files`）、行首输入 `/` 唤出自定义快捷宏补全（仅匹配名称、按当前预设推荐分组、无匹配时自动收起放行原生 CLI 命令、复用父层宏执行器或填入输入框微调）、对包含 `{{var}}` / `{{var=default}}` / `{{opt:a|b}}` / `{{path@file}}` / `{{dir@directory}}` 变量的快捷片段自动展开共享 `<TemplateSlotComposer compact />` 行内填空（支持下拉框、跨节点文件/目录选择、必填校验与一键转纯文本微调）、`仅插入` 不回车、圆形实心发送按钮（经 bracketed-paste 消毒与 `40ms` 提交延迟）以及按 `Esc` 收起并归还焦点。
   - **完整剪贴板套件与跨节点附件上传**：支持拖选超过 `4px` 自动复制并给出右上角轻量「已复制」浮标（可在插件设置开关）、智能 `Ctrl/Cmd+C`（有选区复制，无选区发送 `SIGINT`）、`Ctrl+Shift+C/V`（安全上下文下自动识别图片与文本）、有选区右键即复制、OSC 52 只写复制（`1 MiB` 上限，拒绝 `?` 读取探测）以及非 HTTPS 局域网下的 `execCommand` 回退（严格恢复原焦点）。支持在终端画布直接粘贴截图或文件（捕获阶段拦截并防 Excel/富文本伴生图误判，兼容 Finder 中文 `file://` URL；Agent Preset 下 `Ctrl+V` 智能分流且不破坏 `shell` 中 `vim` 块选；Agent Preset 下 `Ctrl+Z` / macOS `Cmd+Z` 自动映射为标准撤销 `\x1f`（避免直启 TUI 孤儿进程组收到 `SIGTSTP` 假死，同时保留 `shell` 下的作业挂起，且「刷新画面」对直启非 Shell 根进程附带发送 `SIGCONT` 唤醒））、拖放任意文件（同步拦截文件夹并提示），以及在 `SendBox` 内通过 `[+]` 菜单选文件、拖放或粘贴插入光标处；前端经 `POST /api/plugins/builtin%3Aterminal/routes/terminals/:id/attachments?name=...`（`50 MiB` 流式上限 + Shell 安全 UTF-8 文件名清洗与 200 字节上限截断 + 并发关停锁护栏 + 离线 `409` fail-fast）通过 `EnvFabric` 跨节点落盘（常规落节点私有缓存目录，开启 `Profile.restrictToCwd` 时严格落工作区内 `.helmx/terminal-attachments/`），终端关闭或 `reconcile` 时自动清理。
   - **终端链接提取与一键端口转发**：从 `...` 菜单进入「提取链接」打开右侧 `<DetailDrawer>`（`UrlExtractorDrawer`），自动拼接被终端宽度软折行的多行 URL 并按最新优先去重；在远端节点识别到 `localhost` / `127.0.0.1` / `0.0.0.0` 端口且 `builtin:port-forward` 已启用时，提供「一键端口转发」直通本地。
   - **零占位悬浮搜索、回底胶囊与宿主统一后台通知**：支持 `Ctrl/Cmd+Shift+F` 或 `...` 菜单呼出右上角磨砂搜索浮层（关闭时占 `0px`，显示 `当前 / 总数` 匹配计数、区分大小写 `Aa`、正则 `.*` 与正则错误提示）；向上回看历史时右下角自动浮现圆形回底按钮；终端后台进入待确认（含服务端解析的 Hook / OSC 9/777/99 / BEL）、完成或异常退出时，由服务端投影至 `summary` 公开文档并经宿主全局「后台浏览器通知」统一提醒（与对话共用同一开关及 Service Worker / 移动端适配，点击通知直达对应终端，即使终端未在前端打开也可正常触发）。
   - **桌面端快捷宏浮层与统一管理抽屉**：支持通过 `DesktopShortcutPopover` 搜索与一键执行多步快捷宏（支持 Pin/Unpin 固定为单行快捷条，仅展示当前生效进程专属与公共快捷宏，存在进程专属宏时支持单层胶囊在「自动识别进程」与「手动锁定指定进程 / 全部」间秒切），并在统一右侧 `<DetailDrawer>`（`TerminalShortcutsDrawer`）中通过「快捷宏」（支持按进程筛选、命令/文本、组合键、多步序列无损三态编辑、配置任意进程名 `processes`（留空为公共快捷键）、原地修改步骤与一键固定到移动端按键栏）与「移动按键栏」（所见即所得折行预览托盘拖拽与点选微调）经 `preferences_save` 同步至服务端。
4. **移动端工作流**：
   - **顶栏去重**：`<= 680px` 下隐藏顶栏独立「+ 新建终端」主按钮，新建入口收敛为 `...` 更多菜单首项；桌面端保持顶栏主按钮、该菜单项隐藏。
   - **一体式底坞、默认快捷输入与三合一底部扩展坞**：桌面细指针默认隐藏底部按键栏（可在 `...` 菜单按需开启，不抢占物理键盘），移动端创建/打开终端默认以常驻 `SendBox` 快捷输入框模式启动（锁住 xterm 隐藏输入框且不主动聚焦拉起软键盘；仅主动点击输入框或切换打开时聚焦），底部按键栏支持 7 列等分网格/单行边缘渐隐横滑条（始终保留用户展开偏好与展开按钮）及 `Ctrl` / `Alt` / `Shift` 三态修饰键（单击 `once` 淡色描边、350ms 双击 `locked` 实心高亮，并跨按键栏、`SendBox` `beforeinput`、`功能键` 盘与 `裸键 ABC` 实时同步）；三页签底部扩展坞统一承载 `快捷宏`（2 列 Preset 优先宏盘）、`功能键` 与 `裸键`（零输入法 QWERTY），点击完快捷宏自动收起或关闭扩展坞后默认无感恢复 `SendBox` 且不主动聚焦。
   - **xterm 隐藏输入框硬锁与 GPU 视口平移**：打开 `SendBox`、`MobileShortcutDeck` 或内置虚拟键盘时均硬锁 `.xterm-helper-textarea`，防止轻点画布唤醒系统输入法；弹出系统软键盘或底部面板时冻结 `FitAddon`（绝不压缩远端 `tmux` 行数）并启用 GPU `translate3d` 平滑平移，同时支持单指惯性滚屏、380ms 长按呼出纯文本自由选区层与双指捏合缩放字号。

### 2. CLI 与受管技能

```bash
# 探测节点 tmux 能力与已安装 CLI Preset
helmx terminal probe --node-id local --json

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

# 关闭终端并销毁隔离 tmux 会话（节点离线则写入 closing 墓碑待重连补杀）
helmx terminal close --id <termId>

# 清空终端画面与 tmux 历史回滚（全屏 TUI/alternateScreen 模式下仅重绘不清历史）
helmx terminal clear --id <termId>

# 批量清理已退出终端（可加 --node-id 过滤或 --only-clean 保留非零崩溃日志）
helmx terminal prune-exited --only-clean

# 同节点同目录原样复制已有终端（保留预设/模型与私有启动配置，自动分配不重名标题 #2/#3）
helmx terminal duplicate --id <termId>

# 查询自动聚合的常用工作区目录（活跃终端 + Profile，受 restrictToCwd 过滤）
helmx terminal workspaces --limit 20 --json
```

在对话回合中，助理按需加载受管技能 **`terminal`**，以 **Agent 优先自主驾驶**方式通过 `run_action` 编排外部 CLI Agent（按绿/黄/红三级护栏矩阵：工作区内读写与测试确认经 `read` 核验后自主驱动，跑偏或循环自主 `Escape`/`C-c` 纠偏，仅越权敏感路径、破坏性删除、远端推送/发布或登录/CAPTCHA 等红线事项停下并附原始提示移交人类在 Web 终端接管）。

## 核心能力与工作机制

### 1. 隔离 `tmux -C` 单例 Actor 与水合协议

- **实例级 Socket 隔离**：插件私有持久化文档 `identity` 生成 12 位 hex `ownerId`，所有 `tmux` 命令统一加 `-L helmx-<ownerId> -f /dev/null`，建会话即原子开启 `remain-on-exit on` 与 `history-limit 10000` 并打标 `@helmx_owner` 与 `@helmx_term_id`；`reconcile()` 严格校验归属后接管或清理离线 `closing` 墓碑，绝不触碰异主或未知会话。
- **Hub 单例扇出与诚实水合**：每活跃终端在 Hub 仅维持 1 条 `detachable: true` 的 `tmux -C` 控制管道，按原始字节 `0x0A` 切行解码 `%output` 八进制转义（跨块多字节 UTF-8 零撕裂），向在线浏览器按独立 `512 KiB` 背压扇出；连接/重连时以 `{ type: 'reset' }` + `capture-pane` 快照 + `256 KiB` 有界水合队列同步可见画面，序号失步自动重水合，顶栏亦提供「刷新画面」手动重绘入口（同时卸载重挂 WebGL 上下文并重建纹理图集，确保偶发 GPU/图集异常可原地恢复）。
- **公开 API WebGL 租约与浅/深色主题**：采用自适应有界 LRU WebGL 租约池（桌面 12 / 移动端 6，`preserveDrawingBuffer: true`），后台标签或 `<Activity mode="hidden">` 阻断 `0x0` `ResizeObserver` 误缩放并在超限后优雅回收最久未用实例；终端画布默认跟随界面浅/深色主题切换（浅色采用与 Markdown 同源的 Helmx Quiet Paper `#f4f4f6` 纸面 + OKHSL 降饱和纸墨色系 + `minimumContrastRatio: 2.5` 低侵入兜底，深色采用 Dracula 风格 `#1e1e1e` 画布），并可在 `...` 菜单或终端设置中单独固定为浅色或深色；主题切换与上下文恢复完全基于 xterm 公开 `clearTextureAtlas()` 与无碰撞顺序分配的 ANSI 通道微偏移实现纹理隔离（零 `_core` 私有属性侵入）。
- **节点升级协同**：`detachable: true` 管道不计入 EnvFabric 阻塞管道计数，节点 `draining` 排空时主动摘除控制管道放行升级（不杀独立进程组的 `tmux` pane 进程）；仅当存在最近 `30s` 内有真实人类交互的活跃查看终端或未结单 `wait` 时，`nodeBusyReason` 才会推迟自动升级。

### 2. 声明式 Preset、CLI 模型探测与权限安全

- 内置 `shell`、`agy`、`claude`、`codex` 四个预设（支持 `modelFlag`、`defaultModel` 与静态推荐 `models`），支持零代码增删改或覆写（上限 `50` 条）。
- **`preset_models` 实时探测与回退**：对 `agy` 预设按 `(nodeId, presetId)` 带 `120s` TTL 缓存执行纯 argv `agy models` 探测并解析可用模型列表；探测失败、超时或节点离线时诚实返回 `probed: false`、`probeReason` 及静态推荐列表，绝不伪造实时结果。
- 严格纯 argv 传参（绝不拼 `sh -c`），模型参数严格校验 `MODEL_ID_PATTERN` 防止选项注入，禁用 `HELMX_TOKEN`、`HELMX_EXECUTION_SCOPE`、`HELMX_TERMINAL_ID`、`HELMX_TMUX_SOCKET`、`LD_PRELOAD`、`LD_LIBRARY_PATH`、`DYLD_INSERT_LIBRARIES` 等保留环境变量；创建时仅注入 `HELMX_TERMINAL_ID` 与 `HELMX_TMUX_SOCKET`。
- **资源绑定 WS Ticket + `Origin` 强校验**：浏览器通过 Bearer 鉴权的 `POST /api/plugins/builtin%3Aterminal/channels/attach/ticket` 换取绑定 `{ terminalId }` 的 `10s` 单次 Ticket，`/ws/plugins/builtin%3Aterminal/attach` 在 `upgrade` 阶段拒绝 `Origin: null` 与跨站第三方源（`403`），首帧纯 Ticket 认证严禁篡改授权目标。
- **`Profile.restrictToCwd` 与 Plan Mode**：受限会话调用 `create` / `list` / `read` / `send` / `wait` / `restart` / `rename` / `close` / `probe_node` / `list_workspace_files` 全链路校验同节点与词法/规范工作目录边界（越界报 `403 path_outside_workspace`）且禁止任意非预设命令覆写；`preset_save` / `preset_delete` / `preferences_save` 允许普通非受限会话、CLI 与 Web UI 平权调用，在 `Profile.restrictToCwd` 受限会话或无法核验作用域时 fail-closed 拒绝（`403 path_outside_workspace`）；Plan Mode 自动拦截全部非幂等写动作。
- **平台边界**：原生 `win32` 节点显式返回 `400 terminal_platform_unsupported`；Windows 浏览器或 Windows Hub 连接 POSIX 远端节点完全正常可用。

### 3. 证据化三轴状态引擎与数据面脱敏

- **`processState`**：`'starting' | 'running' | 'exited' | 'offline' | 'error'`。
- **`agentSignal`**：`{ kind: 'unknown' | 'working' | 'needs_attention' | 'idle_hint', source: 'none' | 'hook' | 'osc_bell' | 'tmux_meta' | 'output_heuristic', confidence: 'high' | 'medium' | 'low', summary?, updatedAt }`。
  - **多源分层证据**：① 最高优先级显式 Hook（`tmux -L "$HELMX_TMUX_SOCKET" set-option -p @helmx_state "<kind>[:<summary>]"`）；② OSC 9/777/99 与 BEL（结合输入/输出上下文防光标噪声误报）；③ `tmux` 前台进程元数据（`pane_current_command` 精确区分空闲 Shell 与执行中的命令，以及 `agy`/`claude`/`codex` 等 Agent 进程）；④ 带可见行窗口与去抖的 `agy`/`claude`/`codex` 专属 TUI 特征检测（精准区分思考/执行动画、等待审批/确认提示与空闲输入提示，屏蔽单纯回车回显或时钟刷新误触发）。
  - **顶层标签与多处视图一致**：通过 `@helmx/ui` `<Screen tabStatusTone tabStatusLabel>` 通用状态灯协议将同一套 `resolveTerminalStatusPresentation` 映射同步到 `WorkspaceTabBar`、`TabStrip`、侧栏、节点详情与视口顶栏。
- **`SecretStash` 脱敏**：所有 `ctx.action` 出参、`@` 上下文解析（`HELMX_CONTEXT_RESOLVER_CAPABILITY_ID`）、`Mod+K` 搜索结果与 `ctx.doc` 强制脱敏；浏览器交互 WS 二进制流面向人类原样直通。

## 动作、通道与 CLI 速查

本插件不注册模型工具，共暴露 **21 个**公开 `ctx.action`（均设 `visibility: 'public'`、`exposeToPrompt: false`）与 **1 条**交互式 WS 通道 `attach`：

| 动作 | CLI 命令 | 幂等 | 说明 |
| :--- | :--- | :---: | :--- |
| `list` | `helmx terminal list` | 是 | 列出全部受管终端及三轴运行态、`nodeOnline` |
| `mark_read` | `helmx terminal mark-read [--id <id>] [--all]` | 是 | 清除单个或全部可访问终端的未读提醒状态（`unreadAttention`） |
| `probe_node` | `helmx terminal probe --node-id <id>` | 是 | 探测目标节点平台支持、`tmux` 能力与已安装 Preset |
| `create` | `helmx terminal create --node-id <id> --cwd <dir>` | 否 | 创建持久终端；支持 `--preset-id`、`--model`、`--title`、`--command`、`--args`、`--env`、`--request-id` 去重；省略 `--title` 时在提交锁内自动分配不重名标题（`<Preset> (<folder>)`、`<Preset> #2 (<folder>)`…） |
| `duplicate` | `helmx terminal duplicate --id <id> [--title <str>] [--cols <n>] [--rows <n>] [--request-id <id>]` | 否 | 在原终端同一节点与工作目录下克隆新终端，保留预设、模型与私有启动配置并自动去重命名（受 `restrictToCwd` 守卫） |
| `recent_workspaces` | `helmx terminal workspaces [--node-id <id>] [--limit <n>]` | 是 | 自动聚合活跃终端与 Profile 的去重工作区目录（受 `restrictToCwd` 守卫） |
| `read` | `helmx terminal read --id <id> [--lines <n>] [--offset <n>] [--grep <s>] [--case-sensitive] [--context-lines <n>] [--ansi]` | 是 | 读取或检索回滚（单页默认 `120`、上限 `500` 行，支持 `offset` 确定性翻页、零正则线性 `grep` + 上下文、`alternateScreen` 诚实上报；在线 `live_tmux`，离线纯尾部 `cached_tail`、分页/搜索诚实报 `409 node_offline`；全量脱敏） |
| `send` | `helmx terminal send --id <id> [--text <s>] [--enter] [--keys <json>] [--bracketed-paste <mode>] [--enter-delay-ms <n>] [--steps <json>]` | 否 | 发送字面文本（`<= 64 KiB`，对已知 TUI/Agent 多行自动消毒并启用 bracketed paste 与 `40ms` 提交延迟，普通 Shell 不污染）、白名单具名按键（每帧最多 `32` 个，越界或含非法项整帧拒绝）或受控多步 `steps`（`1..32` 步、每步至少含 `text`/`key`/`delayMs` 之一、总延迟 `<= 30s`、计入 `liveTasks` 且可取消）；同一终端的 `send` 与 `restart` 共用串行锁（按键永不交叉写入），`requestId` 对在途重试去重，支持 `expectedGeneration` CAS |
| `wait` | `helmx terminal wait --id <id> [--targets <json>] [--match-text <s>] [--match-case-sensitive] [--timeout-ms <n>]` | 是 | 等待线性子串 `matchText` 出现（`matchedTarget: 'match_text'` + 脱敏 `matchedLine`，缺省 `targets` 自动收窄为 `exited`/`offline`）或进入 `needs_attention` / `idle_hint` / `exited` / `offline`（默认 `60s`、上限 `300s`，响应取消信号） |
| `restart` | `helmx terminal restart --id <id> [--expected-generation <n>]` | 否 | 重启已退出终端并递增 `generation`（支持 CAS；沿用私有存储的 `command`/`args`/`env` 与 `model`） |
| `rename` | `helmx terminal rename --id <id> --title <str>` | 否 | 修改终端标题（`1..120` 可打印字符） |
| `close` | `helmx terminal close --id <id>` | 否 | 销毁远端 `tmux` 会话并移除记录；仅在确认远端会话已不存在或 `kill-session` 成功后才删除，节点离线或未确认时保留 `closing` 墓碑由 `reconcile` 重试（`tombstoned: true`） |
| `presets_list` | `helmx terminal presets` | 是 | 列出全部生效的内置与自定义 Preset（公开投影不含 `command`/`args`/`env`） |
| `preset_save` | `helmx terminal preset-save --id <id> --name <name>` | 否 | 新增或覆写声明式 CLI Preset（支持 `statusStrategy`、`blockedPatterns`、`workingPatterns`、`modelFlag`、`defaultModel`、`models`、`env`，保存后策略即时热更新到运行中终端）；`command`/`args`/`env` 私有存储且不回显，已存在预设省略即保留原值；非受限会话平权可写，`Profile.restrictToCwd` 受限会话报 `403 path_outside_workspace` |
| `preset_delete` | `helmx terminal preset-delete --id <id>` | 否 | 删除自定义 Preset 或重置内置 Preset 覆写；非受限会话平权可写，`Profile.restrictToCwd` 受限会话报 `403 path_outside_workspace` |
| `preset_models` | `helmx terminal preset-models --preset-id <id> [--node-id <id>] [--refresh]` | 是 | 列出指定 Preset 的静态推荐模型与节点实时 CLI 探测模型（`agy models`，120s 缓存） |
| `list_workspace_files` | `helmx terminal workspace-files --id <id> [--query <q>] [--limit <n>]` | 是 | 检索终端工作目录内的文件候选（驱动 `SendBox` `@` 补全，受 `restrictToCwd` 守卫） |
| `complete_terminals` | `helmx terminal complete` | 是 | 返回 `@` 补全器结构化 `ContextReference` 候选项 |
| `preferences_get` | `helmx terminal preferences` | 是 | 获取服务端同步的快捷宏列表与移动端工具栏配置 |
| `preferences_save` | `helmx terminal preferences-save` | 否 | 校验并保存服务端同步的快捷宏（上限 `64` 条、每条 `1..32` 步，`delay` 步骤可省略 `value`，支持 `processes` 进程作用域（留空为公共快捷键）与 `target: 'terminal' \| 'sendbox'`）与移动端工具栏顺序（上限 `32` 项）；支持全量 `keybindings` 覆盖或互斥的增量 `upsertKeybindings` / `removeKeybindingIds`（删除时联动清理 `mobileToolbarIds` 中的 `kb:<id>`）；`Profile.restrictToCwd` 受限会话报 `403 path_outside_workspace` |
| `clear` | `helmx terminal clear --id <id>` | 否 | 清空正常缓冲区的终端画面与 `tmux` 历史回滚（`alternateScreen` 模式下仅重绘不抹除历史） |
| `prune_exited` | `helmx terminal prune-exited [--node-id <id>] [--only-clean]` | 否 | 按作用域批量关闭已退出终端并销毁隔离 `tmux` 会话（`--only-clean` 仅清理 `exitCode === 0`） |

## 存储与停用语义

- **分层存储**：`identity`（私有持久化 `ownerId`）、`sessions`（公开持久化终端目录，上限 `100`，不含启动配置）、`presets`（公开持久化预设元数据，上限 `50`，不含启动配置）、`launch`（**私有**持久化：每个终端 / 预设的 `command`/`args`/`env` 启动配置，可能携带凭据，永不进入公开文档、SSE 或动作 DTO；`restart` 据此原样重启）、`preferences`（公开持久化快捷宏与移动端工具栏偏好，跨设备同步）、`summary`（瞬态轻量公开文档，仅含角标 3 标量与每终端离散标题/状态灯字段，零高频时间戳）。
- **作用域 fail-closed**：绑定对话的动作与 `@` 上下文解析按该对话 Profile 的 `restrictToCwd`/节点/`cwd` 守卫；Profile 读取失败或对话不存在时拒绝（`403 path_outside_workspace`），`Mod+K` 搜索 / 建议在无法核实作用域时不返回任何终端。
- **设备本地视图态**：字号、终端配色模式（跟随界面 / 浅色 / 深色）、侧栏折叠、划词自动复制、桌面快捷浮层固定态、底部按键栏显隐/展开态与移动端当前展开的底部面板均经 `@helmx/ui` `usePersistedState` 按 `local`/`session` 分层管理，严禁直读写裸 `localStorage`。
- **两段式停用**：存在 `open` 终端、活跃浏览器 WS 连接或进行中的 `wait` 时，停用插件被 `inUse()` 拦下报 `409 plugin_in_use`；使用 `--force` 停用时，插件按确定性 5 步释放资源（中止 `wait` -> 撤销 Ticket 并以 `4009 plugin_stopped` 断开 WS -> 仅关闭 `tmux -C` 客户端管道，**绝不杀节点 `tmux` Server** -> 清理定时器与事件监听 -> 落盘文档）。停用后界面入口、动作、CLI 与受管技能 `terminal` 即时消失；重新启用后 `reconcile()` 无损接回存量 `tmux` 会话。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 插件入口、通道、17 动作、搜索与上下文解析 | `packages/plugins/src/terminal.ts` |
| 契约、常量与 17 动作 JSON Schema | `packages/plugins/src/terminal/contracts.ts` |
| 单例 Actor、Manager 与模型探测缓存 | `packages/plugins/src/terminal/actor.ts` |
| `tmux -C` 字节级协议解析与纯 argv 命令构建 | `packages/plugins/src/terminal/tmux-protocol.ts`、`tmux-commands.ts` |
| 证据化三轴状态机、尾窗缓冲与 Preset/偏好/路径守卫 | `packages/plugins/src/terminal/state-machine.ts`、`ring-buffer.ts`、`presets.ts` |
| 受管技能资产 | `packages/plugins/src/terminal/skill/SKILL.md` |
| 桌面/移动端前端组件（视口、SendBox/流式按键栏/快捷宏抽屉/虚拟键盘/剪贴板链接） | `packages/plugins/src/terminal/client/` |
| 测试 | `packages/plugins/test/terminal-core.test.ts`、`packages/plugins/test/terminal-client.test.tsx`、`packages/plugins/test/terminal-shortcuts-mobile.test.tsx`、`packages/hub/test/terminal-e2e.integration.test.ts` |

## 相关文档

- [EnvFabric 节点执行与通道](../architecture/envfabric.md)：跨节点 `openPipeProcess`（`/ws/node-pipe`）与节点升级排空机制
- [插件系统设计与契约](overview.md)：`ctx.channel`、`prepare -> start -> reconcile` 与两段式停用
- [CLI 命令参考](../cli/reference.md)：`helmx terminal` 动态子命令参考
