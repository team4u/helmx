# Helmx 1.0 第三阶段实施报告

第三阶段把资源身份、委托授权、操作契约和执行回执接入了生产代码。最重要的变化发生在写入之后。工作流更新一篇笔记，若调用者随后失去读取权，系统保留写入成功的证据，停止交付结果。恢复读取权后可以复用回执，写处理器不会再执行一次。

第一轮打通 Projects、Notes 和 Workflow，随后逐一检查并补齐内置插件与外部 SDK。范围按[基础架构设计](20261230%20Helmx%201.0%20基础架构设计文档.md)中的个人自托管、单管理员、可信插件确定。[第二阶段原型](resource-prototype.md)的三组回归已经改为调用正式机制，原型中的独立权限实现已删除。

## 从一次笔记更新看各层的责任

1. Projects 保存资料关联。笔记身份包含节点、库实例和库内路径。章节另带行范围和全文修订。同一篇笔记的两段引用可以共存。项目授权不会自动开放笔记、文件或节点。
2. Action 目录公布限定名、版本和指纹。Notes 分别将读取和保存绑定到 `helmx.document-text` 和 `helmx.document-edit`。宿主在派发前检查所选契约、输入、目标及调用范围。热重载后旧工具不能执行新处理器。
3. Workflow 固定脚本、委托、目标、输入摘要、契约及服务端声明的幂等性。调用方只能收紧重试条件。Notes 在文件锁内复核绑定和写权，按全文修订条件保存。修订不符时不覆盖文件。
4. 提交后先记回执，再决定能否把内容交给脚本、节点、等待者或界面。重启和显式续跑都要复核当前读取权及原委托。撤销写权但保留读权时仍可交付原结果。读取被拒或原绑定失效时，保留状态和诊断。只有执行意图、缺少可靠结果证据时阻止自动重发。
5. 移除项目关联不会删除原文件。即便把同一库重新挂载到原节点、原路径，旧关联也不能打开新库。提供方可用且有原库读取权时，用户仍可查看并移除旧关联。

## 生产实现与验证入口

| 领域 | 生产行为 | 回归证据 |
| --- | --- | --- |
| 资源与接口 | [协议](../../packages/protocol/src/resource-contract.ts)定义 `provider / kind / id`、权限项、委托和契约标识。注册表校验方法集、提供方、版本及结构，停用时同步撤下不满足依赖的能力 | [接口与调用](../../packages/kernel/test/resource-contract.test.ts) |
| 个人授权 | 平台统一计算个人、组和归属链上的授权。显式拒绝优先，其次按最近层级、同层个人优先。插件转调保留原主体、会话来源、动作白名单和查询限制 | [策略计算](../../packages/platform/test/resource-access.test.ts)、[节点和原生工具](../../packages/kernel/test/node-resource-access.test.ts) |
| 会话与项目 | 根会话和后代共享项目归属代次。移出再移回仍会使旧操作失效。发送和持久修改模型分别检查。先过滤可见会话再计算分页、计数与全文搜索结果。受限视图不能覆盖隐藏资料 | [归属与提交](../../packages/plugins/test/resource-conversation.integration.test.ts)、[可见性](../../packages/plugins/test/conversation-visibility.integration.test.ts)、[项目管理](../../packages/plugins/test/project-access.integration.test.ts) |
| 引用与发现 | 工作区文件绑定原节点与目录。搜索、补全、预览和发送按当前范围检查。笔记库清单改为私有，项目页收到公开修订号后重新请求可见清单。单篇授权不会开放整库 | [引用与发现](../../packages/plugins/test/resource-discovery.integration.test.ts)、[笔记接口](../../packages/plugins/test/resource-notes.integration.test.ts)、[批量修改与附件](../../packages/plugins/test/notes-authorization.test.ts)、[范围重挂](../../packages/plugins/test/projects-store.integration.test.ts) |
| 请求与持续交付 | HTTP 从已认证身份建立调用范围。会话详情、产物、事件回放、订阅和文件监听在相关交付点复核。原生工具及节点操作在派发前检查目标 | [HTTP 与流式读取](../../packages/hub-http/test/conversation-access.test.ts)、[Core 入口](../../packages/kernel/test/core-actions.test.ts) |
| 持久执行 | 执行与交付分别记账和校验。历史处理器下线后，原提供方可以只保留对应契约的回执定位器。缺少必要证据时保留账本并报告失败 | [重启、撤权与续跑](../../packages/plugins/test/resource-workflow.integration.test.ts)、[恢复规则](../workflows/journaling-recovery.md) |
| 插件与远端节点 | 在执行外部插件入口前校验 SDK 范围。节点按连接协商业务协议、能力和独立升级协议。无共同业务版本时禁止派工，升级通道也不可用时要求手动升级 | [插件装载](../../packages/hub/test/external-plugin-loader.test.ts)、[连接代次](../../packages/envfabric/test/env-registry-races.test.ts)、[节点升级](../../packages/kernel/test/node-upgrade.test.ts) |
| 发行与启动 | 发行物记录契约和存储格式。受管更新在切换前做独立只读检查，记录切换阶段及数据代次。无法识别的目录原样保留，提交后启动失败时不自动切回旧程序 | [数据检查](../../packages/hub/src/data-check.ts)、[更新流程](../../packages/cli/test/launcher/update-flow.test.ts)、[发行包实测](../../packages/payload/test/payload.test.ts) |

## 内置插件接入清单

[目录契约测试](../../packages/hub/test/plugin-governance.test.ts)在隔离环境启用默认关闭的 Privacy 后核对 27 个内置插件、218 个 Action、独立工具和公开文档。138 个 Action 直接声明 `resource`。其余 80 个按宿主保护、逐项检查、动态定址或本地校验登记。下表数字为直接声明数和 Action 总数。工具、Hook、HTTP 路由、WS 通道和文档投影另行检查，不计入 Action 数量。

| 插件 | 声明 / 总数 | 接入点 |
| --- | ---: | --- |
| [Projects](../plugins/projects.md) | 14 / 17 | 项目、目录、资料、成员和移项。移项回执绑定该操作提交的新归属 |
| [Notes](../plugins/notes.md) | 23 / 28 | 库挂载、笔记、目录、附件和搜索。重读集合结果时检查各项和原挂载 |
| [Workflow](../plugins/workflow.md) | 7 / 20 | 定义、预设、运行、任务投影、命令执行节点和续跑回执 |
| [Collaboration](../plugins/collaboration.md) | 15 / 27 | 消息、等待、咨询、外部操作、讨论与回报。后台派发保留原委托 |
| [BTW](../plugins/btw.md) | 0 / 6 | 临时问依附父子会话，分别检查提问、停止、保留、合并和清理 |
| [Swarm](../plugins/swarm.md) | 11 / 13 | 协作组、成员、黑板、派工、合并汇报及唤醒恢复 |
| [Worktree](../plugins/worktree.md) | 7 / 10 | 工作树实例、节点、会话绑定、检视、持有和回收 |
| [Triggers](../plugins/triggers.md) | 7 / 10 | 定时任务与 Webhook 实例、执行委托、预设、投递和回复目标 |
| [Terminal](../plugins/terminal.md) | 20 / 26 | 终端、节点、预设、偏好、附件和实时收发，含批量操作 |
| [Port Forward](../plugins/port-forward.md) | 7 / 8 | 规则和节点分别检查。保存私有授权，恢复监听和拨号时复核 |
| [ACP](../plugins/acp.md) | 4 / 5 | 配置、模型、会话、节点、进程复用及轨迹。探测需要管理权限 |
| [Memory](../plugins/memory.md) | 6 / 8 | 按实际项目或 Profile 检查记忆、检索、提示注入、结论和 Dream |
| [Privacy](../plugins/privacy.md) | 4 / 4 | 规则、历史和原值交付。审批绑定具体用途，写入或启动命令前复核 |
| [Magpie](../plugins/magpie.md) | 3 / 3 | 网关状态与配额读取、目录刷新和后台发布 |
| [Tiers](../plugins/tiers.md) | 7 / 7 | 档位、模板、批量替换、搜索和提示注入 |
| [Skill Kits](../plugins/skill-kits.md) | 3 / 3 | 套件、来源资产、导出位置和锁内复核 |
| [Changes](../plugins/changes.md) | 0 / 2 | 从终端或会话解析工作区，检查节点、仓库、子目录和新旧路径 |
| [Mentions](../plugins/mentions.md) | 0 / 4 | 按会话、工作区、来源产物及引用目标逐项检查 |
| [Plan](../plugins/plan.md) | 0 / 6 | 草稿、模式、审批及交接沿用会话归属，按读取者过滤角标 |
| [Steps](../plugins/steps.md) | 0 / 3 | 依附会话的清单，排队、写入和发布分别复核 |
| [Title](../plugins/title.md) | 0 / 1 | 自动及手动生成检查会话来源与标题写入 |
| [Follow Up](../plugins/follow-up.md) | 0 / 1 | 生成建议前后检查来源会话和原委托 |
| [Context Receipt](../plugins/context-receipt.md) | 0 / 2 | 当前和历史上下文回执按目标会话读取 |
| [Token Speed](../plugins/token-speed.md) | 0 / 0 | 统计随会话文档交付，无独立实例 |
| [OpenUI](../plugins/openui.md) | 0 / 2 | 卡片校验不执行动作。点击后由宿主检查动作及发送目标 |
| [Visual](../plugins/visual.md) | 0 / 2 | 仅检查提交的源码，不读取其他资源 |
| [Mermaid](../plugins/mermaid.md) | 0 / 0 | 随会话渲染，无独立服务端操作 |

外部 SDK 用同一组宿主端口。[外部插件装载测试](../../packages/hub/test/external-plugin-loader.test.ts)实际加载独立插件，验证资源操作、公开文档过滤与插件管理权限。插件接入检查不代表已逐一改写用户自行安装的第三方包。

## 接入与升级影响

- **HTTP 和 SDK**　目录请求采用 `ACTION_CATALOG_HEADERS`。稳定 Action 调用携带 `X-Helmx-Action-Version` 和 `X-Helmx-Action-Fingerprint`。目录版本与具体操作版本独立。首批固定的内置业务契约是 `builtin:notes.read_text` 和 `builtin:notes.save`。专用 Core HTTP 路由和静态 CLI 仍按各自契约调用。见 [Action 契约 v1](../cli/reference.md#action-契约-v1)。
- **插件**　静态清单必须声明覆盖 SDK 1 的 `sdk.min` 和 `sdk.max`。资源操作声明目标定位和所需权限，位置型资源需核实当前绑定。见[插件开发](../plugins/plugin-development.md)。
- **资料**　项目整库和目录范围新增必填的 `bindingId`。笔记保存必须提供 `expectedSha256`，直接调用建议同时提供 `expectedBindingId`。旧开发格式没有自动转换。见[项目资料](../plugins/projects.md)与[笔记](../plugins/notes.md)。
- **部署**　先备份并核对数据目录与主密钥。首次采用该基线时先更新宿主机 `@helmx/cli`，再更新 Hub，按节点协商结果处理远端升级。停机副本可在候选发行目录运行 `HELMX_DATA_DIR=/绝对路径 node start.mjs check-data`。详见[数据基线与更新失败处理](../guides/remote-nodes-and-ops.md)和[节点协商](envfabric.md)。
- **持久数据**　Swarm 的黑板记录增加必要的私有委托。Triggers 的任务与端点、Port Forward 的规则改由私有文档保存。工作流成功回执增加读取依据，进度头保存已交付回执序号。缺失委托的历史任务不能自动取得当前调用者的权限。不要把旧开发目录直接用于本轮构建。

## 首轮验收

Linux 集成工作树执行 `pnpm verify`，构建、类型、静态检查和测试均通过。耗时 142.87 秒，825 个文件全部实跑，测试缓存命中 0。两个测试组分别通过 28 项和 6,793 项，共 6,821 项通过、4 项跳过。

另以 `PAYLOAD_NPM_SMOKE=1 node scripts/run-tests.mjs packages/payload/test/payload.test.ts` 运行发行包测试，18 项全部通过。覆盖前三项跳过的 npm 安装、仓库外启动和 CLI 更新流程。两次合计覆盖 6,824 个不同用例。仅原生 Windows 的 psmux 端到端用例未在本机执行。全量验收耗时仍超过一分钟目标。

## 补齐插件后的验收

Linux 集成工作树在 `074ea353d` 执行 `HELMX_TEST_CAS=0 pnpm verify`，构建、类型、Lint、卫生检查与全套测试通过。836 个文件全部实跑，隔离组 28 项、常规组 6,878 项通过，4 项跳过。耗时 134.57 秒，超过一分钟目标。另用 `PAYLOAD_NPM_SMOKE=1` 运行发行包测试，18 项通过。扣除重复项后共通过 6,909 项，仅原生 Windows psmux 端到端测试未执行。

重点回归包括跨请求恢复委托、队列等待时撤权、移项后的回执读取、会话列表与搜索的来源、重启后只还原已交付的回执、同名插件重载后的事件回放，以及敏感值交付前的最后一次用途复核。独立工作流的全局通知只保留状态、运行标识、耗时和详情入口。公开文档在发送时按订阅者过滤。历史帧所绑定的注册已失效时，不把旧内容交给新的投影器。

## 运行时独立性与架构收敛复验

1.0 维持单管理员、单租户。运行时按实例创建，数据目录各自独立。[双 Hub 测试](../../packages/hub/test/runtime-isolation.integration.test.ts)在同一进程内并发创建两个完整 Hub，双方各启用 27 个内置插件，使用相同的会话、插件与凭据标识。测试交叉检查访问令牌、凭据脱敏、记忆、配置、授权、插件停用、持久化与 SSE。A 关闭并重启期间，B 的在途回合正常完成，原订阅继续收到 B 的更新。该测试使用进程内 HTTP 处理器和可控模型。真实监听和 MCP 回连另由 [Hub 地址](../../packages/kernel/test/hub-access.test.ts)及 [ACP 集成](../../packages/plugins/test/acp-provider.integration.test.ts)验证。

| 边界 | 结果与依据 |
| --- | --- |
| 生命周期 | 各宿主独立清点会话、保存注册快照和追踪任务来源。关闭实例会释放该签发器的进程令牌。[事件中心](../../packages/kernel/test/events.test.ts)即使遇到关闭异常也会继续释放其余订阅。 |
| 节点与文件 | 节点标识由协议包构造。执行环境各自持有目录、文件监听租约和命令输出订阅，移除目录缓存及其逐出端口。[同目录与切换目录](../../packages/envfabric/test/env-registry-races.test.ts)下的清理均保留其他环境的订阅。共用本地文件仍需串行写入，同名远端节点按注册表区分。 |
| 授权与契约 | 集合过滤只隐藏明确拒绝的单项。配置异常继续上报。指纹按 Schema 出现的位置忽略注解，保留同名业务字段及共享字面量。对改动前保存的 298 个 Action 声明重新计算，指纹差异为零。[JSON 往返用例](../../packages/protocol/test/core-rpc-client.test.ts)覆盖引用复用。 |
| 工作流 | 延用第三阶段的委托、归属与回执恢复用例。观察内存结果和检查持久化的时间点不同。检查磁盘回执前等待持久化终态，仍验证写入次数、撤权和损坏记录拒绝交付。 |

### 验收与耗时

Linux 集成工作树 `8fea698a1` 运行 `HELMX_TEST_CAS=0 pnpm verify`。837 个文件全部执行，隔离组 28 项、常规组 6,909 项通过，4 项跳过。另用 `PAYLOAD_NPM_SMOKE=1` 执行发行包测试，18 项全部通过，补齐其中 3 项。去重后共 6,940 项通过，原生 Windows psmux 仍需在 Windows 上验证。

总计 **150.19 秒**，比上一次的 134.57 秒多 15.62 秒，未达 60 秒目标。构建与静态检查阶段 9.48 秒，测试 140.67 秒。各阶段内部存在并行，构建和类型检查可复用缓存。两次运行的主干、缓存状态及机器负载不同，不能据此认定某一项改动造成了差额。

- 默认 8 个 worker 下，常规组用例执行时间累计 1,004 秒。按文件耗时累计，Plugins 约 386 秒，Web 约 289 秒。优先检查这两组的重复启动、子进程和 DOM 初始化，再做同机交替对照。
- 在独立微测中，同目录模块解析复用使 Web 和 Hub 样本的解析请求数分别下降约 51% 和 50%。全量验收尚未证明端到端提速。跨目录共享契约可能因符号链接重新指向而改变，保留冷启动时的重新解析检查。
- 单主体、单资源的同步写权限检查在无策略文件时约 1.85 微秒，配置一项授权时约 13.52 微秒。用同一读取快照检查单项约 0.4 至 0.5 微秒。各取 7 轮、每轮 5,000 次的中位数。该样本只测策略检查，不包含完整 Action 调用或多主体链路。

### 第四阶段的决策起点

建议先冻结最小公开契约，并用两个真实发行物验证支持范围。下表区分已有机制与仍待决定的承诺。

| 范围 | 当前可验证的行为 | 公开前待确定 |
| --- | --- | --- |
| Action、Resource、CLI 与 Web | 目前仅 Notes 的 `read_text` 和 `save` 标为稳定。契约绑定版本和指纹 | 逐项选定稳定资源身份、调用参数、输出与错误样本。确定旧客户端的支持范围和弃用窗口 |
| Plugin SDK 与外部插件 | 宿主 SDK 为 v1，装载前校验声明范围 | 列明对外类型及行为，演练插件停用、升级、卸载后的数据保留与恢复 |
| Hub 与 Node | 业务 RPC 与升级协议各自协商，当前范围均为 v1 | 用新旧节点验证能力缺失、无法派工与独立升级路径，再给出版本跨度 |
| 数据与 Workflow | [数据格式](../../packages/env-io/src/update/hub-data.ts)要求完全匹配。工作流按原脚本、委托、契约与回执恢复 | 明确备份和恢复边界，验证旧数据副本及已提交但尚未交付的调用。跨格式转换仍未开放 |

## 发布前仍需区分的边界

- 继续使用 Helmx 微内核、Action、Pi Durable、EnvFabric 和现有插件生命周期。搜索与展示沿用各领域的投影。这里没有上线通用资源浏览器、全局描述服务或新的角色管理页面。
- [本机策略](../guides/resource-access.md)只对已接入检查的路径生效。单管理员、个人 Agent、宿主服务和可信插件默认放行。删除主体记录会恢复默认值，撤销全部权限须保留空授权记录。检查发生在调用、提交或交付点，策略文件与外部写入之间没有跨系统事务。已交付文本无法追回。进程内插件与 Shell 保留系统权限。
- 单一限定名当前只执行一个版本。Chord 多版本映射保留在互操作实验中。开发阶段不引入历史契约适配、双写、旧格式读取和跨格式迁移。发行支持期限、弃用窗口和跨版本恢复演练仍需在首次稳定发布前确定。
- 工作流按每次成功调用记录主目标和经过宿主检查的来源。集合、跨会话、多文件及动态目标依赖提供方逐项声明实际读取，宿主不能推断直接系统调用、模型生成文本或外部程序内部的数据来源。已建立的 TCP 隧道不会因策略文件更新立即断开。Dream 等多文件操作逐次复核，已提交的文件不做跨文件回滚。
- 只读检查与同格式切换已验证。跨格式副本转换、真实断电恢复、多租户隔离及全部插件的端到端审计未纳入本轮验收。此次没有发布版本，也没有切换在用 Hub 或用户数据目录。
