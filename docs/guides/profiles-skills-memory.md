# 角色、技能与长期记忆指南

当你长期使用 Helmx 处理不同项目和任务时，最省心的做法不是每次新开对话都重新粘贴一遍背景说明，而是把「常驻身份」、「可复用操作手册」和「长期个人偏好」沉淀为三套资产：**智能体角色（Profiles）**、**技能（Skills）**与**长期记忆（Memory & Dream）**。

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

---

## 二、跨角色 `@` 点名协作（`builtin:mentions`）

### 1. 怎么用

当你正在主对话里干活，想把某块评审或排查交给另一个专长角色时，直接在输入框键入 **`@`**：

- 补全浮层会列出除当前角色之外的所有活跃角色，并展示它的**默认节点/目录位置**和从 `SYSTEM.md` 首段提取的**职责摘要**。
- 回车选中（如 `@code-reviewer`），配合 `subagent` 或 Swarm 派工时，助手就能根据上下文把对应子任务派给该角色执行。

### 2. 协作边界与开关

- **不自动传全部历史**：被点名的角色只会收到当前会话明确转述的任务说明和指定产物，**不会**自动读取原会话的全部对话历史或对方的完整 `MEMORY.md`。
- **不跨节点同步文件**：如果 `@code-reviewer` 绑定在另一台远端节点或另一个目录，两者之间不会自动同步未提交的文件。
- **可独立停用**：在「扩展插件中心」停用 `builtin:mentions` 后，输入框 `@` 角色补全与协作目录提示会立即消失。详情参见 [Mentions 插件](../plugins/mentions.md)。

---

## 三、技能系统（Skills）：跨节点共享与按需加载

### 1. 为什么用技能而不是全写进提示词

技能是以目录形式存在的标准规程包（入口为 `SKILL.md`，可附带 `references/` 参考文档）。模型只在真正需要时才通过 `load_skill` 按需读取对应文件（单文件上限 **256 KiB**），日常对话只占极少量的目录索引，既省上下文又不降智。

### 2. 技能来源与五级合并优先级

Helmx 会按会话所在的节点和工作区，自动合并多处来源的技能；**如果不同位置存在同名技能 ID，排在前面的来源优先生效**（节点侧同名副本会被覆盖并在界面标出）：

| 优先级 | 来源位置 | 说明 |
| --- | --- | --- |
| 1（最高） | Hub 数据目录 `<dataDir>/skills/<id>/` | 默认位于 `~/.helmx/skills/`（或 `$HELMX_DATA_DIR/skills/`），包含系统受管技能与你在 Hub 创建的全局自定义技能 |
| 2 | Hub 本机共享库 `~/.agents/skills/<id>/` | 只读扫描兼容生态共享技能库 |
| 3 | 远端节点机器级目录 `~/.helmx/skills/<id>/` | 会话跑在远端节点时自动加载该机器上的技能 |
| 4 | 远端节点共享目录 `~/.agents/skills/<id>/` | 远端节点上的只读共享技能 |
| 5 | 项目工作区 `<cwd>/.helmx/skills/<id>/` | 跟随项目 Git 仓库走，团队成员拉下代码即可共用 |

### 3. 内核与插件自带的受管技能

- **5 个内核受管技能**（随系统启动自动更新维护）：
  - `helmx-cli`：Helmx CLI 速查手册；
  - `plugin-dev`：插件与全栈微应用开发自包含手册（包含后端 API、前端 SDK 与 UI 规范）；
  - `conversations`：会话检索、条目回溯与精简读取；
  - `profiles`：角色配置与护栏管理；
  - `nodes`：计算节点排查、升级与跨节点命令执行。
- **插件受管技能**：由内置插件按自身启停动态维护（如 `memory`、`triggers`、`port-forward`、`generative-ui`、`model-tiers`、`swarm` 等）；插件一旦停用，其受管技能立即从目录中移除，不留失效说明。

### 4. 在「技能中心」跨节点浏览与在对话中调用

- 打开左侧边栏**「设置 -> 技能」**：
  - 顶部**「技能节点」**下拉框默认显示 `Hub（全局）`，你可以直接切换成任意在线的远端节点，查看该节点上的机器级技能；如果某个节点技能与 Hub 同名而被覆盖，页面顶部会明确提示受覆盖的技能 ID。
  - 按分类标签（`全部` / `内核` / `内置` / `插件` / `共享` / `节点` / `工作区`）或关键字筛选；点开任意卡片可以在右侧抽屉用**「富文本 / 源码」**模式阅读 `SKILL.md` 及下拉切换 `references/` 下的参考文档。
- **对话中使用技能**：输入 `/skill:<技能ID>`（可在后面直接空格接上任务描述），或点技能卡片上的复制命令按钮粘贴到输入框。

### 5. 编写你自己的技能 & CLI 查看

在 Hub 全局目录（`~/.helmx/skills/deploy-check/SKILL.md`）或项目目录（`<cwd>/.helmx/skills/deploy-check/SKILL.md`）新建文件：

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
# 查看 Hub 全局技能
helmx skills list

# 查看指定节点及工作区的合并技能目录
helmx skills list --node gpu-worker-1 --cwd /workspace/train-repo

# 读取某项技能的正文或参考文件
helmx skills read deploy-check --node gpu-worker-1 --cwd /workspace/train-repo --path references/checklist.md
```

---

## 四、长期记忆与每日 Dream 自动整理（`builtin:memory`）

### 1. 核心机制与红线

- **按角色独立存储**：每个角色的长期记忆存放在 `<dataDir>/profiles/<profileId>/MEMORY.md`。
- **4,000 字符硬上限**：每次顶层对话开始时，该角色的 `MEMORY.md` 会自动注入上下文。为避免记忆越滚越大导致每轮消耗过多 token，全文强制限制在 **4,000 字符**以内；写入时由系统自动脱敏并加锁原子落盘。
- **仅顶层会话生效**：子代理、工作流节点与 Swarm 成员不会收到 `MEMORY.md` 注入，也无法调用 `update_memory`，保证子任务上下文轻装上阵且不会并发写坏角色记忆。
- **独立开关**：关闭某个角色的长期记忆后，不再注入记忆也不再向模型提供 `update_memory` 工具，但磁盘上已写好的 `MEMORY.md` 会原封不动保留，重新开启即可恢复。

### 2. 在 Web 中编辑记忆与管理 Dream

前往**「设置 -> 角色」**，点开任意一个已创建角色的详情抽屉，找到**「长期记忆 (MEMORY.md)」**卡片：

1. 通过右上角开关随时启用或关闭该角色的长期记忆。
2. 在编辑框中直接增删 Markdown 内容（右侧实时显示 `当前字数 / 4000 字符`），完成后点击**「保存记忆」**。
   > **注意**：「保存记忆」是独立保存的，点击抽屉底部的「取消角色编辑」不会回滚你已经写到编辑器里的记忆改动。
3. 下方的**「每日自动整理（Dream）」**区域显示当前待整理候选条数、下次定时运行时间与上次整理结果：
   - 点击**「立即整理」**：马上把最近积攒的候选整合进 `MEMORY.md`；
   - 点击**「暂停自动」/「恢复自动」**：控制全角色共用的每日自动整理开关（暂停定时后，日常对话依然正常收集候选，你随时可以点「立即整理」手动触发）。

### 3. 什么时候自己记，什么时候交给 Dream？

- **即时写入（`update_memory`）**：当你明确对助手说「记住以后所有接口返回都用 camelCase」或纠正了一个长期外部事实时，模型会直接调用 `update_memory` 立即写入或替换整理。
- **日常自动沉淀（每日 Dream）**：平时聊天的琐碎需求不用刻意叮嘱「记住」。每当一轮顶层人类对话正常结束，系统会自动过滤掉纯命令行、代码块、日志和斜杠命令等噪声，经脱敏后暂存为候选（每角色最多 64 条，14 天自动过期）。
  - 每天凌晨 **03:00**（宿主机本地时区），Dream 会自动用插件配置的「Dream 整理模型」（留空则沿用该角色最近一次对话所用模型）把这些候选与旧记忆去重合并、淘汰过时规则，并压缩到约 1,500 字符的目标篇幅内。
  - **绝不覆盖你的手写改动**：如果 Dream 运行期间你正好手动编辑保存了 `MEMORY.md`，写回前会发现版本不一致并主动放弃写回，候选保留到下次再整理。

### 4. CLI 管理长期记忆

```bash
# 读取指定角色或当前会话角色的长期记忆
helmx memory get --profile-id assistant --json
helmx memory get --current

# 替换或追加长期记忆
helmx memory set --profile-id assistant --mode append --text "- 测试库只读账号为 readonly"

# 开启或关闭某角色的长期记忆
helmx memory configure --profile-id assistant --enabled true

# 查看 Dream 状态与全局排期，或立即手动整理
helmx memory dream_status --json
helmx memory dream --profile-id assistant
helmx memory dream_configure --enabled true --hour 4 --timezone Asia/Shanghai
```

更多内部规则与错误码见 [Memory 插件](../plugins/memory.md)。
