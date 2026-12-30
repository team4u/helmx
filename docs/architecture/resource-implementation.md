# Helmx 1.0 第三阶段实施报告

第三阶段把资源身份、委托授权、操作契约和执行回执接入了生产代码。最重要的变化发生在写入之后。工作流更新一篇笔记，若调用者随后失去读取权，系统保留写入成功的证据，停止交付结果。恢复读取权后可以复用回执，写处理器不会再执行一次。

本次生产代码截至 `1e128b144`。范围按[基础架构设计](20261230%20Helmx%201.0%20基础架构设计文档.md)中的个人自托管、单管理员、可信插件确定。[第二阶段原型](resource-prototype.md)的三组回归已经改为调用正式机制，原型中的独立权限实现已删除。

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

## 接入与升级影响

- **HTTP 和 SDK**　目录请求采用 `ACTION_CATALOG_HEADERS`。稳定 Action 调用携带 `X-Helmx-Action-Version` 和 `X-Helmx-Action-Fingerprint`。目录版本与具体操作版本独立。首批固定的内置业务契约是 `builtin:notes.read_text` 和 `builtin:notes.save`。专用 Core HTTP 路由和静态 CLI 仍按各自契约调用。见 [Action 契约 v1](../cli/reference.md#action-契约-v1)。
- **插件**　静态清单必须声明覆盖 SDK 1 的 `sdk.min` 和 `sdk.max`。资源操作声明目标定位和所需权限，位置型资源需核实当前绑定。见[插件开发](../plugins/plugin-development.md)。
- **资料**　项目整库和目录范围新增必填的 `bindingId`。笔记保存必须提供 `expectedSha256`，直接调用建议同时提供 `expectedBindingId`。旧开发格式没有自动转换。见[项目资料](../plugins/projects.md)与[笔记](../plugins/notes.md)。
- **部署**　先备份并核对数据目录与主密钥。首次采用该基线时先更新宿主机 `@helmx/cli`，再更新 Hub，按节点协商结果处理远端升级。停机副本可在候选发行目录运行 `HELMX_DATA_DIR=/绝对路径 node start.mjs check-data`。详见[数据基线与更新失败处理](../guides/remote-nodes-and-ops.md)和[节点协商](envfabric.md)。

## 本轮验收

Linux 集成工作树执行 `pnpm verify`，构建、类型、静态检查和测试均通过。耗时 142.87 秒，825 个文件全部实跑，测试缓存命中 0。两个测试组分别通过 28 项和 6,793 项，共 6,821 项通过、4 项跳过。

另以 `PAYLOAD_NPM_SMOKE=1 node scripts/run-tests.mjs packages/payload/test/payload.test.ts` 运行发行包测试，18 项全部通过。覆盖前三项跳过的 npm 安装、仓库外启动和 CLI 更新流程。两次合计覆盖 6,824 个不同用例。仅原生 Windows 的 psmux 端到端用例未在本机执行。全量验收耗时仍超过一分钟目标。

## 发布前仍需区分的边界

- 继续使用 Helmx 微内核、Action、Pi Durable、EnvFabric 和现有插件生命周期。搜索与展示沿用各领域的投影。这里没有上线通用资源浏览器、全局描述服务或新的角色管理页面。
- [本机策略](../guides/resource-access.md)只对已接入检查的路径生效。单管理员、个人 Agent、宿主服务和可信插件默认放行。删除主体记录会恢复默认值，撤销全部权限须保留空授权记录。检查发生在调用、提交或交付点，策略文件与外部写入之间没有跨系统事务。已交付文本无法追回。进程内插件与 Shell 保留系统权限。
- 单一限定名当前只执行一个版本。Chord 多版本映射保留在互操作实验中。开发阶段不引入历史契约适配、双写、旧格式读取和跨格式迁移。发行支持期限、弃用窗口和跨版本恢复演练仍需在首次稳定发布前确定。
- 对受限工作流，单篇读写的回执可以复核原资源。集合、动态命名、跨会话和多文件操作仍需逐项证明返回内容的读取范围。不能把主目标授权视为整份结果的授权，也不能据此宣称所有插件均可安全委托。
- 只读检查与同格式切换已验证。跨格式副本转换、真实断电恢复、多租户隔离及全部插件的端到端审计未纳入本轮验收。此次没有发布版本，也没有切换在用 Hub 或用户数据目录。
