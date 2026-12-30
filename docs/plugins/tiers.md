# 模型档位与模板（`builtin:tiers`）

`builtin:tiers` 允许你把具体模型与思考强度绑定为稳定的语义代号（如 `tier/coder`、`tier/architect`），并可将整套映射保存为预设模板一键切换，从而一次配置、在角色、全局默认与多智能体工作流间持久复用。

## 为什么好用 / 适用场景

- **换模型不用到处改配置**：把角色默认模型、全局默认/压缩模型以及 Workflow 脚本绑定到 `tier/coder`、`tier/reviewer` 等语义档位后，日后升级新一代模型或切换成本方案时，只需修改档位绑定或应用模板，所有符号继承点立即同步对齐。
- **一套模板应对不同预算与场景**：可以把"日常主力"与"高配冲刺"分别存为模板（如 `daily`、`sprint`），一键切换整套档位映射而不改业务脚本。
- **单轮应急配合模型选择器「临时」标签**：档位负责长期语义分工；若当前会话只想临时借用某个模型跑一轮，可直接在聊天框模型选择器切到「**临时**」标签（或 CLI `helmx send --model ... --thinking ...`），回合结束后自动恢复原模型。

## 快速上手

### 1. Web 界面新建档位与模板

1. 点击左侧栏「**模型档位**」（路由 `#/views/builtin:tiers/main`），或通过 `Mod+K` 搜索「新建模型档位」。
2. 首次进入空列表时，页面提供 5 个推荐起步档位（`scout`、`coder`、`senior`、`architect`、`reviewer`），点击任意行的「**绑定**」或右上角「**新增档位**」，在详情弹窗选择目标具体模型、思考强度与定位说明后保存。
3. 配好常用档位后，点击右上角「**存为模板**」保存快照；日后切换到「**模板**」标签页即可一键「**应用**」整套配置。
4. 在聊天输入框或角色配置页打开模型选择器时，顶部会出现「**模型档位**」分组，可直接选用已配置的 `tier/<id>`。

### 2. CLI 管理档位与模板

```bash
# 查看当前生效档位、实时可用状态与已保存模板
helmx tiers list --json

# 绑定或更新档位 tier/coder
helmx tiers set --id coder --model anthropic/claude-sonnet-4-6 --thinking-level high --description "主力功能开发与常规排错"

# 将当前全部档位保存为可复用模板
helmx tiers save-template --id daily-eng --name "日常工程" --description "高性价比主力组合"

# 一键切换到指定模板（自动重对齐符号继承的角色与默认模型）
helmx tiers apply-template --id daily-eng
```

## 核心能力与工作机制

### 1. 机制与策略分离：固化 vs 符号继承

内核仅保留极薄的 `tier` 保留命名空间原语，经 `ctx.provide('helmx.model-tiers', ...)` 消费插件提供的只读映射表，遵循「配置保留符号、运行态即时固化」原则：

- **运行态固化（保护 Prompt Cache）**：当在具体会话上选用 `tier/<id>`，或经 `subagent` / `SubagentWorkflow` / `swarm` / `fork` 创建派工实例时，内核在创建或切换当刻将 `tier/<id>` 一次性解引用并固化为真实的 `provider/modelId` 与预设 `thinkingLevel`。后续即使修改档位、切换模板或停用本插件，正在进行的会话也能保持缓存命中并无损继续。
- **配置层符号继承**：在 `Profile.model`、全局 `defaultModel`、全局 `defaultCompactionModel` 或保存的 Workflow 脚本中写入 `tier/<id>` 时，会保留符号引用。每当修改档位或应用模板，插件触发变更通知，相关配置与未设显式覆写的会话自动对齐到新模型。
- **保留空间与诚实失败**：`tier` 为保留命名空间，不可注册同名供应商、不可设置 `disabledModels` 或逐模型 `modelThinkingLevels`，也不允许 `tier -> tier` 嵌套引用（`set` / `replace` 校验拒绝自引与非 `provider/model` 格式）。引用不存在的档位返回 `404 model_tier_not_found`，目标模型被禁用返回 `409 model_disabled`，绝不静默回退到默认模型。

### 2. 思考强度优先级

最终生效的思考强度按以下优先级解析，并按底层模型实际支持的档位集合裁剪（clamp）：

> 显式传入（`thinkingLevel` / `effort`） > 档位预设 `tier.thinkingLevel` > 逐模型默认 `modelThinkingLevels` > `Profile.thinkingLevel` > 全局默认

合法思考档位枚举为：`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。

### 3. 预设模板与引用保护

- **模板管理**：`save_template` 将指定映射（默认快照当前全部激活档位）保存为命名模板；`apply_template` 原子替换当前激活档位表并触发继承重对齐；`delete_template` 只删除模板本身，不影响当前正在生效的档位表。
- **引用防误删**：若某个 `tier/<id>` 正被 `Profile.model`、`defaultModel` 或 `defaultCompactionModel` 引用，直接删除该档位或通过 `apply_template` / `replace` 移除该档位会报 `409 model_tier_in_use`（传 `force: true` 或 CLI `--force` 可强制执行）。

### 4. 回合目录注入与全局搜索

- **自动目录（`before_turn`）**：当 `autoInjectCatalog` 开启（默认 `true`）且至少存在 1 个可用且未禁用的档位时，向系统段注入紧凑的 `<available_model_tiers>` 目录（列明 `tier/<id>`、预设 `effort` 与定位说明，并提示通过 `model` 参数而非 `agentType` / `profileId` 传递）。
- **受管技能 `model-tiers`**：启动时自举通用多档位协作指南，不含硬编码档位名或具体供应商模型名。普通独立委派沿用既有门槛（用户明确要求、并行收益或新上下文能改善审查）；在此之上另起上下文寻求第二意见（独立会诊或额外一轮审查）只在卡壳、重大权衡或高风险改动时才值得，并按情况路由（独立会诊 / 聚焦审查 / 新上下文分析 / `gate` / Swarm），不强制所有任务经多代理审查、不按规范类别批量起审查 Agent、不新增会诊工具；区分 `fork` 继承上下文与独立上下文，独立会诊只给最小证据（问题、约束、diff 或失败命令、已试路径、要求输出），会诊结论是意见而非证据，采纳前对照代码核实；活跃 Swarm 组内一律走黑板（主控派 `readonly` 顾问，成员发 `review` / `blocker` 引用 `#seq`），`readonly` 是约定而非沙箱。
- **Omnibox 联合搜索与空态推荐（`helmx.search`）**：声明 `meta.surfaces: ['models']` 领域亲和度并实现空态 `suggest`——在「模型档位」主屏（`primary`）与宿主「模型中心」（`domain`）的 `Mod+K` 空态中优先推荐当前生效模板与已绑定档位，搜索命中激活档位直达 `?edit=<id>`、已保存模板直达 `?tab=templates`。

### 5. Web 界面与共享选择器集成

- **管理主屏（`#/views/builtin:tiers/main`）**：提供「档位 / 模板」分段切换、搜索栏、状态灯（可用 / 模型已禁用 / 不可用）与`TierDetailDialog` 居中编辑；管理页是唯一入口（插件详情「打开视图」直达，`helmx.search` 提供方声明 `surfaces: ['models']` 使档位与模板在「模型中心」搜索可达，不再注册仅含概览与跳转按钮的设置面板）；并注册命令面板快捷入口 `tiers-create`（`?create=1`）。
- **模型选择器集成（`ModelPickerControl`）**：在普通会话与待命页的模型选择器中，存在可用档位时于顶部展示「模型档位」分组（配合宿主的「**会话 / 临时**」作用域标签切换会话默认或单轮临时覆盖）；在档位抽屉内部选择目标模型时传入 `allowTiers={false}`，从交互上阻断递归引用。

## 动作、工具与 CLI 速查

本插件提供 7 个公开 Action，均可通过 `run_action` 和 CLI 调用。

| 动作 | CLI / 可见性 | 说明 |
| :--- | :--- | :--- |
| `list` | `helmx tiers list` | 返回当前激活档位（含实时 `available` / `disabled` / `thinkingLevels`）、已保存模板、`activeTemplate` 与 `autoInjectCatalog` |
| `set` | `helmx tiers set --id <id> --model <provider/model>` | 新增或更新单个档位；可选 `--thinking-level`、`--description` |
| `remove` | `helmx tiers remove --id <id> [--force]` | 删除单个档位；存在符号引用时默认拒绝 `409 model_tier_in_use` |
| `replace` | 公开 Action | 原子替换整套激活档位表（校验目标模型未禁用与引用保护） |
| `save_template` | `helmx tiers save-template --id <id> --name <name>` | 保存命名模板；可选 `--description` 与 `--tiers`（省略时快照当前激活档位） |
| `apply_template` | `helmx tiers apply-template --id <id> [--force]` | 应用已保存模板并同步触发继承重对齐 |
| `delete_template` | `helmx tiers delete-template --id <id>` | 删除已保存模板（不影响当前已激活档位） |

## 资源授权

[本机策略](../guides/resource-access.md)中，`provider` 为 `builtin:tiers`，`catalog / all` 是 `tier / 档位 ID` 与 `template / 模板 ID` 的上级资源。

- `list` 需要目录 `read`。档位目录、搜索、建议、提示词与写入返回的集合都按可读范围筛选。只有模板及其全部档位可读时才展示该模板和生效标记。
- `set`、`remove` 需要目标档位的 `manage`。`save_template`、`delete_template` 需要目标模板的 `manage`，并检查模板内的档位读权。保存当前表为快照时，任一档位不可读都会阻止保存。
- `replace` 需要目录和所有新旧档位的 `manage`。`apply_template` 还需要所选模板的 `manage`。`force` 只能跳过引用保护。写队列保留调用者委托，在实际写入前复核管理权，完成后按当前读权交付结果。

## 配置、数据边界与停用语义

- **配置项（`ctx.configSchema`）**：`autoInjectCatalog`（`boolean`，默认 `true`）控制是否在每回合自动注入 `<available_model_tiers>`；关闭后仅通过 `model-tiers` 技能与 `builtin:tiers.list` 按需查询。
- **数量与长度上限**：最多 `32` 个档位（`MAX_TIERS_COUNT`）、`32` 套模板（`MAX_TEMPLATES_COUNT`）；档位与模板 ID 仅限 `1..63` 位小写字母、数字、`-` 或 `_`；档位说明与模板备注上限 `240` 字符，模板名称上限 `80` 字符。
- **持久化存储**。私有文档 `state` 保存 `tiers`、`templates` 与 `activeTemplate`。公开文档 `meta` 只含修订号 `rev`。管理页面在修订号变化后重新调用 `list`。
- **停用语义**：若仍有 `Profile.model`、`defaultModel` 或 `defaultCompactionModel` 引用了任意 `tier/<id>`，直接停用插件会被 `inUse()` 拦下并返回 `409 plugin_in_use`（可带 `--force` 强制停用）。停用后档位映射、目录注入、受管技能 `model-tiers`、Omnibox 搜索项、Web 管理页与模型选择器中的档位分组即时消失；已固化到具体 `provider/modelId` 的活跃会话继续无损运行。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 内核档位解析与思考强度优先级 | `packages/kernel/src/runtime/model-registry.ts`、`packages/kernel/src/runtime/model-config-helpers.ts` |
| 插件后端、校验与技能资产 | `packages/plugins/src/tiers.ts`、`packages/plugins/src/tiers/contracts.ts`、`packages/plugins/src/tiers/validation.ts`、`packages/plugins/src/tiers/skill/SKILL.md` |
| 插件前端 UI | `packages/plugins/src/tiers/client/`（`index.tsx`、`manager.tsx`、`useTiersManagerModel.ts`、`list.tsx`、`TierDetailDialog.tsx`、`models.ts`、`copy.ts`、`styles.css`） |
| 共享选择器扩展 | `packages/plugin-client/src/ui/ModelPicker.tsx`、`packages/plugin-client/src/ui/model-picker-model.ts` |
| 测试 | `packages/plugins/test/tiers-plugin.test.ts`、`packages/plugins/test/omnibox-search.test.ts`、`packages/web/test/tiers-client-interactions.test.tsx`、`packages/web/test/tiers-manager-model.test.tsx`、`packages/plugin-client/test/model-picker.test.ts` |

## 相关文档

- [日常对话与工作台指南](../guides/daily-conversation.md)：「会话 / 临时」模型切换与临时换模用法
- [工作流 DSL 指南](../workflows/dsl-guide.md)：在 `agent()` 步骤中使用 `tier/<id>`
- [CLI 命令参考](../cli/reference.md)：`helmx tiers` 与 `helmx send --model --thinking`
