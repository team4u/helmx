# 角色、技能与长期记忆指南

当你长期使用 Helmx 处理不同项目和任务时，最省心的做法不是每次新开对话都重新粘贴一遍背景说明，而是把「常驻身份」、「可复用操作手册」和「长期个人偏好」沉淀为三套资产：**智能体角色（Profiles）**、**技能（Skills）**与**长期记忆（Memory & Dream）**。

> 完整用法见[排障结论的存取闭环](../scenarios/notes-knowledge-loop.md)和[一件事的四种形态](../scenarios/reuse-flywheel.md)。

```mermaid
flowchart LR
    P["智能体角色 (Profile)"] -->|"绑定默认节点 / 目录 / 模型"| C["顶层人类会话"]
    S["技能 (Skills)"] -->|"/skill:id 按需读取 SOP"| C
    M["长期记忆 (MEMORY.md)"] -->|"自动注入偏好 + update_memory"| C
    C -->|"回合结束后自动收集候选"| D["每日 Dream 整理"]
    D -->|"精简合并写回"| M
    P2["跨角色 @点名 (Mentions)"] -->|"带入角色摘要与定位"| C
```

---

## 一、智能体角色（Profiles）：固化专属工作位

### 1. 解决什么问题

比如你经常做三类事：在本地仓库写后端代码、在远端 GPU 节点调训练脚本、做每周项目周报。把它们分别建成 `backend-dev`、`gpu-trainer`、`weekly-writer` 三个角色，每次新建话题就能直接落到对应的机器、目录、模型和行为准则上。

### 2. 在 Web 中创建与配置角色

从左侧边栏进入**「设置 -> 角色」**打开「智能体角色中心」，点击右上角**「新建角色」**或点击已有角色卡片，在右侧详情抽屉中配置：

- **角色 ID 与名称**：ID 仅限小写字母、数字和连字符（例如 `code-reviewer`），创建后作为 `@` 点名和 CLI 的唯一标识。
- **默认模型与思考档位**：留空则跟随「模型与凭证中心 -> 全局默认」；也可以直接绑定具体模型（如 `anthropic/claude-sonnet-4-5`）或语义档位（如 `tier/coding`）并顺带选好思考档位。
- **默认节点与工作目录**：绑定执行节点（`local` 或远端节点）后，点击工作目录旁的**「浏览」**按钮即可跨节点逐层选择目录。
- **限定在工作目录内（`restrictToCwd`）**：勾选后，文件工具（`read`、`write`、`edit`、`register_artifact`）和子代理的工作目录只允许落在该会话的工作目录内部，防止模型误改工作区之外的文件。
  > **边界说明**：`限定在工作目录内` 是面向模型文件工具的应用层护栏，不是操作系统级沙箱；`bash` 命令依然遵循节点所在系统的权限边界。
- **系统提示词（`SYSTEM.md`）**：用 Markdown 写明角色职责、代码规范或汇报格式。保存后对新发起和后续对话即时生效。
- **空白会话引导词（`starters`）**：最多配置 6 条（每条标题不超过 24 个字符码点，提示词不超过 4000 个码点）。在待命页点击引导词只会把文本回填到输入框让你核对补充，不会自动发出。
- **可用技能白名单**：
  - 默认允许使用所有可用技能；
  - 关闭全量开关后，可按名称、ID 或描述搜索勾选允许该角色加载的技能子集（也可以全部取消勾选以禁用技能）。

> **受保护角色**：系统默认角色 `assistant` 与插件托管角色（如 `swarm` 相关角色）带有「系统」徽章且受保护不可删除；任何仍关联着未删除会话的角色也无法直接删除。

### 3. 在 CLI 中管理角色

`helmx profiles update` 在传入语义参数时会自动读取并合并原配置，未修改的字段（如已绑定的 `nodeId`、`cwd`、`model`）不会被清空：

```bash
# 查看全部角色
helmx profiles list

# 创建角色（从本地文件读取系统提示词，并限定工作目录）
helmx profiles create code-reviewer \
  --name "代码评审员" \
  --model tier/coding \
  --node local \
  --cwd /root/code/my-app \
  --restrict-to-cwd \
  --system-file ./reviewer-system.md

# 局部更新已有角色的技能白名单与引导词
helmx profiles update code-reviewer \
  --skills '["git-commit","plugin-dev"]' \
  --starters '[{"label":"评审当前改动","prompt":"请检查 git diff 中的边界条件与测试覆盖"}]'

# 恢复使用全部可用技能
helmx profiles update code-reviewer --all-skills
```

更多模型档位与模板复用技巧，参见 [Model Tiers 插件](../plugins/tiers.md)。

<a id="profile-resources"></a>

### 4. 让角色关联多个工作目录和资料

在角色设置的「角色资料」里点「添加资料」，选择工作目录、文件或引用。设好节点和路径后点「应用」，最后保存角色。移除资料只会解除关联。新建或调整会话执行环境时，在「角色工作目录」里选择已关联的目录，节点和路径会一起切换。已锁定环境的会话仍遵守原有约束。

即使没有加入项目，角色也可以关联多台节点上的工作目录、文件和插件引用。角色和[项目](../plugins/projects.md)使用相同的三种资源格式，各自保存列表。停用 Projects 后，角色资源仍可用。`noteScope` 只适用于项目。

例如，给上面的 `code-reviewer` 关联本机仓库、远端仓库和一份本机评审指南。

```bash
helmx profiles update code-reviewer --resources '[
  {"id":"app","kind":"workspace","name":"应用仓库","nodeId":"local","cwd":"/root/code/my-app"},
  {"id":"api","kind":"workspace","name":"接口仓库","nodeId":"build","cwd":"/srv/api"},
  {"id":"guide","kind":"file","name":"评审指南","nodeId":"local","path":"/root/code/my-app/REVIEW.md"}
]'
helmx profiles get code-reviewer --json
helmx profiles read-resource code-reviewer guide --offset 1 --limit 50 --json
```

- **默认环境**仍由角色的 `nodeId` 和 `cwd` 指定。新建会话时显式传入的节点和目录优先。要在远端仓库工作，可用 `helmx conversations create --profile-id code-reviewer --node build --cwd /srv/api`。保存或读取资源都不会改变当前会话环境。
- **插件引用**使用 `{"id":"spec","kind":"reference","name":"接口说明","reference":{"provider":"…","id":"…","label":"…"}}`。将 `reference` 换成提供方返回的完整引用。命令行读取时用 `--conversation <会话编号>` 指定解析会话，在受管会话中可用 `--current`。
- **修改列表**时先查看已有配置。`--resources` 整组替换，`--resources '[]'` 清空指针，源文件和笔记会保留。每个角色最多关联 64 项。资源 ID 由 1 到 80 个英文字母、数字或连字符组成。名称去掉首尾空白后不得为空，最多 120 个字符。ID 和名称分别唯一，名称忽略大小写。目录和文件使用目标节点上的绝对路径，禁止 `..` 路径段。
- **按需读取**时，Agent 通常先看到前 12 项的名称、类型、ID 和适用的节点，可用 `core:profiles.get` 获取完整列表。只允许只读动作的临时问直接列出全部指针摘要。`core:profiles.read_resource` 按需读取文件或引用。读取保存的角色引用只提供资料，不表示用户在当前回合点名。文件必须是 UTF-8 文本，最大 2 MiB。将返回的 `nextOffset` 作为下一次的 `offset`。正文不会自动载入角色提示词或写入记忆。
- **访问范围**沿用调用会话的限制。启用 `restrictToCwd` 后，角色文件只能从当前节点的会话工作目录内读取。指定其他会话编号无法扩大范围。节点离线会返回 `node_offline`，引用提供方停用会返回 `reference_provider_unavailable`。

---

## 二、跨角色 `@` 点名协作（`builtin:mentions`）

### 1. 怎么用

当你正在主对话里干活，想把某块评审或排查交给另一个专长角色时，直接在输入框键入 **`@`**：

- 补全浮层会列出除当前角色之外的所有活跃角色，并展示它的**默认节点/目录位置**和从 `SYSTEM.md` 首段提取的**职责摘要**。
- 回车选中 `@code-reviewer`，再说明要它做什么。单次审查可以用子代理，独立委托交给另一个会话并跟进结果。点名本身不会创建工作。

### 2. 协作边界与开关

- **不自动传全部历史**：被点名的角色只会收到当前会话明确转述的任务说明和指定产物，**不会**自动读取原会话的全部对话历史或对方的完整 `MEMORY.md`。
- **不跨节点同步文件**：如果 `@code-reviewer` 绑定在另一台远端节点或另一个目录，两者之间不会自动同步未提交的文件。
- **可独立停用**：在「扩展插件中心」停用 `builtin:mentions` 后，输入框 `@` 角色补全与协作目录提示会立即消失。详情参见 [Mentions 插件](../plugins/mentions.md)。

### 3. 把当前对话交给另一个角色（`/handoff`）

如果希望另一角色接管整段对话，在输入框执行 **`/handoff [@<角色>] <目标>`**（`builtin:plan`，不必先走计划审批）：

- **角色缺省为当前会话的 Profile**；只有参数首位的 `@<角色>` 才算角色，目标文本里的 `@`（邮箱、文件引用）保持为正文。
- **给了目标：先出可编辑开场，确认后才建会话。** 助手围绕目标从当前对话提炼开场，提示词要求写清早期决定、后续纠正与反转、验证只引用工具结果（没有就写「未知」）和待办问题，并内联 `conversation:<会话id>#<entryId>` 引用；当前会话已有计划时只以按目标筛选的摘录进入，不整份拼接。弹窗里可以改标题和正文，确认后原文发送并跳转到新会话，取消不创建会话。开场是模型写的摘要，发送前请核对——系统保证的只有：材料有界且脱敏；最新一条用户输入优先入选（预算不足时裁剪并标注，更早的纠正可能随中段一起省略）；引用只能锚定材料内真实存在的条目，材料外的引用会被拒绝。这只说明引用有出处，不证明摘要说的就是对的。
- **不给目标：直接交接，不调用模型。** 有计划就交计划原文，没有计划就交最近几轮的中性摘录，随即在新会话开始执行。
- **不会误投到别的环境。** 提交时校验生成开场时解析出的目标节点与目录；角色的节点或目录在那之后被改动会报 `409 handoff_target_changed`，弹窗会提示重新生成草稿，核对后再确认。
- **只建新会话，不搬状态。** 源会话的计划模式、草稿、审批与工作树归属都不变，新会话可按需回查源对话。
- **需要插件界面。** 确认弹窗由计划插件界面提供；界面未加载时执行 `/handoff` 会明确提示「不可用、未执行任何操作」并保留输入，不会直接创建会话。

CLI 与 Agent 同权但不经弹窗：`helmx plan handoff_draft --profile-id <id> --current --goal "<目标>"` 只提炼不建会话；`helmx plan handoff` 直接创建，可把核对/编辑后的草稿用 `--draft <text>` 或 `--draft-file <path|->`（JSON 字符串）传入并带上锚点。细节见[计划模式手册](../plugins/plan.md)。

---

## 三、技能系统（Skills）：跨节点共享与按需加载

### 1. 为什么用技能而不是全写进提示词

技能是以目录形式存在的标准规程包（入口为 `SKILL.md`，可附带 `references/` 参考文档）。模型只在真正需要时才通过 `load_skill` 按需读取对应文件（单文件上限 **256 KiB**），日常对话只占极少量的目录索引，既省上下文又不降智。

### 2. 技能来源、优先级与目录继承

Helmx 根据会话所在的节点和工作目录发现技能。同名技能按以下顺序选择。

| 优先级 | 来源位置 | 说明 |
| --- | --- | --- |
| 1 | 内核与启用的插件托管技能 | 由宿主维护，优先使用对应当前能力的版本 |
| 2 | 当前目录及仓库内的父目录 | 逐层查看 `.helmx/skills/<id>/` 和 `.agents/skills/<id>/`。目录越近越优先，同层 `.helmx/skills` 优先 |
| 3 | 远端执行节点的机器级技能 | 依次查 `~/.helmx/skills/<id>/` 和 `~/.agents/skills/<id>/` |
| 4 | Hub 全局技能 | 依次查 Hub 自定义技能 `<dataDir>/skills/<id>/` 和共享技能 `~/.agents/skills/<id>/` |

在 Hub 本机执行时，项目技能之后直接查 Hub 全局技能。`load_skill`、技能预览、Workflow 伴生脚本和 Skill Kit 使用同一个生效技能包。请求的文件在该包内缺失时，返回文件不存在。

例如会话从 `packages/web` 启动时，会依次查找 `packages/web`、`packages` 和仓库根目录中的技能。最近的 `.git` 文件或目录标记查找终点，因此 Git worktree 和子模块各有自己的边界。非 Git 目录只查当前目录。开启 `restrictToCwd` 的会话将项目技能发现限制在会话工作目录内。

项目可以将技能目录链接到共享仓库或依赖包，包括通过 `npx skills sync` 创建的链接。读取 `SKILL.md` 和参考文件时，以技能实际目录为边界。受限会话还会核验项目技能目标是否位于会话工作目录内。技能详情会显示生效位置和被覆盖的同名来源。

### 3. 内核与插件自带的受管技能

- **5 个内核受管技能**（随系统启动自动更新维护）：
  - `helmx-cli`：Helmx CLI 速查手册；
  - `plugin-dev`：插件与全栈微应用开发自包含手册（包含后端 API、前端 SDK 与 UI 规范）；
  - `conversations`：会话检索、条目回溯与精简读取（命中后先核对是否在最近一次 `/clear` 之前、之后有没有被纠正或撤销、验证说法背后有没有真实工具结果，再当作当前事实）；
  - `profiles`：角色配置与护栏管理；
  - `nodes`：计算节点排查、升级与跨节点命令执行。
- **插件受管技能**：由内置插件按自身启停动态维护（如 `memory`、`triggers`、`port-forward`、`generative-ui`、`visual-cards`、`model-tiers`、`swarm`、`skill-kits` 等）；插件一旦停用，其受管技能立即不可加载，不留失效说明。其中 `skill-kits`（`builtin:skill-kits`）是伴生技能套件（`helmx/kit.json`）同步更新与脱敏导出规程。

### 4. 在「技能中心」跨节点浏览与在对话中调用

- 打开左侧边栏**「设置 -> 技能」**：
  - 顶部**「技能节点」**下拉框默认显示 `Hub（全局）`，你可以直接切换成任意在线的远端节点，查看该节点上的机器级技能；目录会标出被覆盖的技能 ID。
  - 按分类标签（`全部` / `内核` / `内置` / `插件` / `共享` / `节点` / `工作区`）或关键字筛选；点开任意卡片可以在右侧抽屉用**「富文本 / 源码」**模式阅读 `SKILL.md` 及通过顶栏文件选择器切换参考文档（文件较多或跨多子目录时自动升级为按目录分组的搜索浮层，快速定位 `references/`、`workflows/`、`helmx/profiles/` 与 `helmx/plugins/` 文件）。
  - 含 `helmx/kit.json` 伴生套件的技能卡片会显示**「套件」**或**「套件 · 待同步」**徽标；在抽屉头部点击**「交由助手同步」**会跳转至默认本地助手待命页并预填同步指令草稿（供你确认后再发送，不会自动静默执行）。
- **对话中使用技能**：输入 `/skill:<技能ID>`（可在后面直接空格接上任务描述），或点技能卡片上的复制命令按钮粘贴到输入框。一条消息也可以同时引用多个技能（`/skill:<a> /skill:<b> 任务`，最多 5 个）：按顺序全部注入首轮，气泡顶部显示为技能标签。对于含大量源码或伴生插件目录的技能，`<skill_files>` 会自动把密集子目录折叠为单行计数摘要，模型需要时可通过 `load_skill({ skillId, path })` 按子目录路径展开列表或读取文件。

### 5. 编写你自己的技能 & CLI 查看

在 Hub 全局目录 `~/.helmx/skills/deploy-check/SKILL.md`，或项目的 `.helmx/skills/deploy-check/SKILL.md` 或 `.agents/skills/deploy-check/SKILL.md` 新建文件。

```markdown
---
name: deploy-check
description: 发布前检查环境变量、数据库迁移与健康探针。
---

# 发布前检查清单

1. 检查构建产物与配置差异。
2. 若需要参考详情，请读取 `references/checklist.md`。
```

终端按节点或当前会话查看技能目录：

```bash
# 查看 Hub 全局技能，或按关键词过滤（匹配 id、名称、描述、来源与托管插件）
helmx skills list
helmx skills list --q "deploy"

# 从会话子目录查看继承的技能
helmx skills list --current
helmx skills list --node gpu-worker-1 --cwd /workspace/train-repo/packages/web

# 读取某项技能的正文或参考文件
helmx skills read deploy-check --node gpu-worker-1 --cwd /workspace/train-repo --path references/checklist.md
```

### 6. 伴生套件分享与同步更新（`helmx/kit.json` + `npx skills`）

当你需要把一套调优成熟的角色、全局提示模板与外部插件随 Skill 一起分享给他人（并通过 `npx skills` 持续分发更新）时，可在技能目录下放置伴生套件清单 `helmx/kit.json`：

```text
<skill-root>/
├── SKILL.md
├── workflows/                      # 可选：伴生工作流脚本（免安装直接运行）
└── helmx/
    ├── kit.json                    # 伴生套件清单（schemaVersion: 1）
    ├── profiles/<profileId>/       # 便携 profile.json + SYSTEM.md（无 nodeId/cwd/resources/MEMORY.md）
    ├── templates/templates.json    # { "templates": [...] }
    └── plugins/<pluginId>/         # 可选：bundle 单产物或 source 源码目录
```

#### 一键脱敏导出（三种插件模式 + 两级密钥门禁）

在会话中调用 `builtin:skill-kits.export` 或在终端运行 `helmx skill-kits export`，可得到脱敏后的 UTF-8 文件树。只有显式传入 `--write-files <dir>` 时，CLI 才会写入本地目录。停用插件后，动态命令和受管技能一起消失。

```bash
helmx skill-kits export --skill-id review-kit \
  --name "Review Kit" --description "代码审查伴生套件" \
  --profiles '["code-reviewer"]' --templates '["diff-checklist"]' \
  --plugins '[{"id":"review-panel","mode":"bundle"},{"id":"helper-plugin","mode":"source"},{"id":"remote-tool","mode":"reference","source":"npm:remote-tool@1.0.0"}]' \
  --include-referenced-skills --write-files ./my-review-kit
```

- **三种插件导出模式**（每个插件须指定 `mode`）
  - `bundle`：把插件后端及纯 JS 第三方依赖打包成免 `npm install` 的单文件 `index.mjs` + 无 `.gz` 纯文本 `dist-client/`，并在临时目录完成 4 阶段 `doctor` 自检；适合含第三方依赖的本机自研插件（`.node` 原生模块或私有 `@helmx/*` 依赖会显式拒绝）。
  - `source`：拷贝干净源码树（自动排除 `node_modules`、`.git`、`.helmx`、`dist`、`dist-client`），适合零依赖且方便接收方直接阅读/修改的轻量插件。
  - `reference`：仅在 `helmx/kit.json` 记录远端 `npm:` / `git:` 地址（支持 `source` 字段显式覆写），适合已发布或体积较大的插件。
- **自动净身与两级密钥门禁**：
  - 自动剥离本机 `nodeId`、`cwd`、`MEMORY.md`，并将具体 `provider/model` 转为只读提示字段 `modelHint`（`tier/*` 语义档位原样保留）。
  - 第一级硬红线：命中 `SecretStash` 已登记真实凭据时强制拒绝（`422 kit_export_secret_detected`，**不可绕过**）；第二级启发式扫描：命中 PEM 私钥头或疑似 Token 前缀时默认拒绝（`422 kit_export_secret_suspected`），人工核实确为无害示例后可传 `--allow-suspected-secrets` 放行。

#### 跟随 `npx skills` 增量同步与三方合并

接收方通过 `npx skills add/update` 拉取或更新技能到 `~/.agents/skills/<id>/` 后，可在顶层人类会话通过 `/skill:<id>` 或「技能中心 -> 交由助手同步」触发协同更新（也可在终端用 `helmx skill-kits status` / `helmx skill-kits record <id>` 查看或记录基线）：

- **基线对账（`<dataDir>/kits-state.json`）**：`builtin:skill-kits` 插件记录上次同步快照并计算五态差异：
  - `clean_update`：本地未改动且上游有更新时静默快进 L1 便携字段（`model`/`thinkingLevel` 仅在本地未覆写且对应 `tier/*` 可用时同步），**本机 `cwd`、`nodeId`、本地覆写模型与 `MEMORY.md` 零损保留**；
  - `conflict`：本地与上游同时修改时返回 `(base, local, upstream)` 三方原文，由助手拟定合并稿并经 `ask_user` 确认后再写入；
  - `deleted_locally`：默认跳过，尊重本地删除意图；
  - `owned_by_other_kit`：同一资产已被其他套件认领时硬阻断互踩；
  - **插件显式审批红线**：遇到 `missing`（未安装）或 `source_changed`（换源/路径变化）插件时，必须先经 `ask_user` 提示「Hub 进程内无沙箱可执行代码」并获人工确认，再执行 `helmx plugins install <sourceOrResolvedPath> --enable` 或 `helmx plugins update <id> --source <sourceOrResolvedPath>`；已安装同源插件仅需 `helmx plugins update <id>`。
- **远端节点边界**：若伴生技能仅位于远端计算节点工作区且清单声明了内嵌相对路径 `path` 插件，系统会诚实标记 `remote_plugin_path_unsupported`（需在 Hub 主机同步该技能或改用远端 `npm:`/`git:` 引用）。

---

## 四、分层长期记忆与自动 Dream 整理（`builtin:memory`）

如果多个角色共同处理一个长期目标，可以创建[项目](../plugins/projects.md)。顶层项目会话同时读取角色与项目记忆。项目回合的 Dream 候选只进入所属项目。`update_memory` 默认写入当前项目，显式通用偏好用 `scope: "profile"`。在项目「资料」中可查看与修订项目记忆，或检查上次整理的差异。

### 1. 核心机制与红线

- **两层按角色独立存储**：
  - **L0 主记忆（`MEMORY.md`）**：存放跨项目通用偏好、沟通习惯与全局硬红线（硬上限 **4,000 字符**），顶层对话每回合固定注入，保持 Prompt Cache 稳定。
  - **L1 主题记忆（`memory/<topic>.md`）**：仅用于高频复用领域的跨会话偏好、隐性踩坑红线或无代码仓时的固定背景（单篇正文上限 **8,000 字符**，每角色最多 **32 篇**），不为单次偶发任务建主题，也不抄录仓库文档或成篇复盘（长篇复盘存 `builtin:notes`，记忆最多留一句检索指针）。每回合只向模型注入一行目录索引，需要时再通过 `builtin:memory.get` / `search` 按需读取，在普通模式与 `/plan` 只读模式下均可使用。
- **仅顶层会话生效**：子代理、工作流节点与 Swarm 成员不会收到记忆注入，也无法调用 `update_memory`，保证子任务上下文轻装上阵且不会并发写坏角色记忆。
- **独立开关**：关闭某个角色的长期记忆后，不再注入记忆与主题目录，也不再提供 `update_memory` 工具，但磁盘上已写好的 `MEMORY.md` 与 `memory/*.md` 会原封不动保留，重新开启即可恢复。

### 2. 在 Web 中编辑记忆与管理 Dream

前往**「设置 -> 角色」**，点开任意一个已创建角色的详情抽屉，找到**「长期记忆 (MEMORY.md)」**卡片：

1. 通过右上角开关随时启用或关闭该角色的长期记忆。
2. 使用顶部下拉框在 `MEMORY.md（主记忆）` 与各 `memory/<topic>.md` 之间切换编辑，或点击「**新建主题**」创建主题（各目标未保存的草稿互相独立；删除主题需弹窗二次确认）。
   > **注意**：「保存记忆」是独立保存的，点击抽屉底部的「取消角色编辑」不会回滚你已经写到编辑器里的记忆改动。
3. 下方的**「每日自动整理（Dream）」**区域显示主题篇数、待整理候选条数、下次定时运行时间与上次整理结果：
   - 点击**「立即整理」**：马上把最近积攒的候选分流整合进 `MEMORY.md` 与主题记忆；
   - 点击**「暂停自动」/「恢复自动」**：控制全角色共用的自动整理开关（暂停定时后，日常对话依然正常收集候选，你随时可以点「立即整理」手动触发）。

### 3. 什么时候自己记，什么时候交给 Dream？

- **即时写入（`update_memory`）**。说「以后都先给结论」就足以表达长期偏好，无需额外说「记住」。说「这次先讲过程」只改变当前回答。助手会结合上下文判断，讨论中的提议和一次性授权不会视为长期规则。
- **规则冲突**。遵守上层约束的前提下，依次采用本次明确要求、当前项目规范、项目记忆、角色默认偏好。主记忆和专题的优先级相同，同一范围以用户最新明确更正为准。实时状态要重新查证，历史授权仅适用于原操作。
- **更正与遗忘**。可以要求只改或忘掉一条约定。删除专题或改写已有条款后，为避免旧内容被自动写回，系统会清空该角色或项目此前尚未整理的候选。已保存的其他条款、其他范围的候选和原始会话历史保持独立。
- **日常保守自动沉淀（Dream）**：
  - 每当顶层人类对话正常结束（`turn_settled`），系统会脱敏采集人类输入及用于指代消歧的只读助手上下文摘要；当待整理候选池达 32 条或 20,000 字符时异步触发一次整理，配合每天凌晨 **03:00**（宿主机本地时区）定时兜底。
  - Dream 作为保守过滤器运行：日常干活无跨会话增量时默认原样返回（保住 Prompt Cache），绝不记录任务完成进度或可从仓库文档/工具实时查到的事实，同时主动清理存量记忆中混入的过期进度与自指元规则；单次超限触发一次压缩修复轮，并在同一把文件锁内做多文件联合 CAS 校验，**绝不覆盖你整理期间的手写改动**。

### 4. CLI 管理长期记忆

```bash
# 读取指定角色或当前会话的 L0 主记忆与 L1 主题目录（传 --topic 读单篇主题）
helmx memory get --profile-id assistant --json
helmx memory get --current --topic deploy-topology --json

# 写入 L0 主记忆或 L1 主题记忆，或关键词检索 / 删除主题
helmx memory set --profile-id assistant --mode append --text "- 测试库只读账号为 readonly"
helmx memory set --current --topic deploy-topology --description "部署拓扑与端口" --text "# Deploy\n- Hub: 3202"
# 单个角色内做多词 AND 检索，或跨全部角色检索（每条结果带 profileId）
helmx memory search --current --query "3202" --json
helmx memory search --all-profiles --query "端口 3202" --limit 50 --json
helmx memory delete --current --topic deploy-topology

# 开启或关闭某角色的长期记忆
helmx memory configure --profile-id assistant --enabled true

# 查看 Dream 状态与全局排期，或立即手动整理
helmx memory dream_status --json
helmx memory dream --profile-id assistant
helmx memory dream_configure --enabled true --hour 4 --timezone Asia/Shanghai
```

更多内部规则与错误码见 [Memory 插件](../plugins/memory.md)。
