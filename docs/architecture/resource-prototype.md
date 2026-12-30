# Helmx 1.0 三模块原型验证

[基础架构设计](20261230%20Helmx%201.0%20基础架构设计文档.md)提出的资源身份、操作契约与分阶段授权可以接入现有运行时。建议保留现有 Action、项目归属和 Workflow 账本，优先把执行结果与交付结果分开记录。当前证据支持分模块实施，尚不足以发布通用授权系统或承诺历史版本兼容。

## 实验边界

本文记录第二阶段实验。原型基于 Helmx `1d79ef6bb`，可在 `d7bbd36d1` 的 `packages/plugins/test/helpers/resource-prototype.ts` 查阅。第三阶段已将回归用例接到[生产机制](resource-implementation.md)，并删除重复的测试实现。原型将提供方、类型和实例标识组成资源键。每次校验沿提供方解析的归属链检查权限，显式拒绝优先，最近一层授权生效，同层个人优先于组，委托上限只能收窄。测试直接提供主体和组，授权存在内存中。实验只区分三个模块用到的操作，不含治理能力。

操作固定为全限定 ID、显式版本和规范指纹。指纹覆盖输入输出 Schema、可见性、附件、幂等性与只读声明，排除展示文案。它可以检测结构变化，无法证明两个处理器的业务语义等价。当前策略只覆盖通过测试入口的操作，未改变其他真实调用路径。

## 结果

| 范围 | 实测行为 | 正式接入仍需处理 |
| --- | --- | --- |
| [Notes 与跨模块链路，6 项](../../packages/plugins/test/resource-notes.integration.test.ts) | 在同一个 Chord Host 中，v1 只能读，v2 增加保存。两个版本共用实际 Notes Action。过期修订写入被拒绝。两个目录中文件路径和内容都相同时，预检后改绑仍会阻止旧引用读写。停用插件后旧绑定失效 | 仅验证本地 Chord 增量契约。默认库配置变化、同路径重新挂载和文件系统外部改动还需持久实例代次与提供方内部提交检查 |
| [Workflow，11 项](../../packages/plugins/test/resource-workflow.integration.test.ts) | 真实 DSL 调用已注册的计数 Action，提供方将回执写入独立文件。关闭再打开运行时，撤写保读可交付已完成结果，累计写入一次。撤销读取、目标改变、结果损坏均阻断。未落终态时拒绝重发 | 验证单个根步骤，使用扩展的运行详情和测试侧宿主。多分支动态目标、跨进程授权恢复和生产协调器仍需验证 |
| [Conversation，5 项](../../packages/plugins/test/resource-conversation.integration.test.ts) | 真实根、子、孙会话及项目移动。移项后旧句柄失效，移出再移回仍失效。输入钩子等待期间撤权，提交后无请求记录且模型调用次数不变。错误请求号或旧状态序号不能停止其他执行 | 当前用项目目录整体修订号防止旧句柄复用，会使无关项目变更也导致重新校验。正式方案应使用根会话归属代次。模型由测试基座的 Faux Provider 提供 |

跨模块案例从真实项目会话启动 Workflow，经实验插件绑定 `builtin:notes.read_text`。只有项目运行权时脚本看不到笔记，同时具备笔记读取权才能取得内容。撤销运行权后，新请求在调用工作流前被拒绝。此链路没有开放通用的 `resources.*` 或新的生产 API。

## 对实施顺序的影响

1. **先区分执行、回执和交付。** 仅写委托的正常执行在提供方写入一次，DSL 与节点都拿不到计数结果。现有 [DSL 运行时](../../packages/plugins/src/workflow/dsl/runtime.ts) 将调用异常记为失败，重开后恢复器给出 `workflow_action_uncertain`。这能阻止重复执行，但无法表达“已提交，禁止披露”。生产接入应先把操作结果记入受控账本，再按读取权决定节点事件、脚本响应与后续回放。调用方也不得覆盖服务端的非幂等声明，实验在写账本时收紧了该标记。
2. **把历史结果和新执行分开校验。** 固定契约后发现同版本输出结构漂移，新写入在记录意图之前被拒绝。对已完成步骤，只要能独立核实当前读取权和原契约快照，即使处理器缺席或发生变化也能交付。原型在回放入口复核单个步骤，正式实现需要在每次真实交付前复核，避免并发撤权后继续使用已加载的前缀。
3. **在资源所有者的提交点复核。** Notes 普通分页通过 `hasMore` 和 `endLine` 推导下一行，内容修订用于条件写。内容相同的两次挂载无法靠内容摘要区分。实验在派发前再次读取外部库注册信息，无法保证覆盖派发后的所有竞态。Conversation 已有同步 `assertBeforeCommit` 守卫，可以作为下一步接入点。
4. **暂缓全平台切换 Chord。** 本地 `evolve` 和 `accepts` 验证了新增方法的版本隔离，未验证破坏性字段变更、跨进程 RPC 或旧 CLI。保留现有 Action 为业务实现入口。正式适配历史版本和升级数据前，仍需确定稳定基线、支持窗口并调整开发规约。

## 复验

在已安装依赖的独立工作树根目录运行以下命令。首次运行需要工作区包的构建产物。第一条测试命令覆盖 22 个新增用例，第二条覆盖 53 个现有回归用例。后者包含既有的进程强制终止恢复测试，其结果不能推断新增授权机制已经通过跨进程验证。

```bash
node scripts/build.mjs --skip-payload
node scripts/run-tests.mjs packages/plugins/test/resource-{notes,workflow,conversation}.integration.test.ts
node scripts/run-tests.mjs packages/plugins/test/{notes-plugin.test,project-ownership.integration.test,workflow-resume-replay.test,workflow-recovery-dsl-sync.integration.test,workflow-references.integration.test}.ts
```
