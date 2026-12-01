# 第一个 JavaScript 工作流

这个示例用一小段 JavaScript 编排脚本，让两个子代理并行把一个词分别译成英文和日文，再让第三个子代理把翻译结果汇总成一句话。用已经配置好默认模型的 Hub 跑一遍，就能直观看到并行阶段、实时运行树与失败续跑是如何工作的。 [安装并发出第一条消息](index.md)

## 1. 准备脚本

将下面代码保存为 `hello-orchestra.workflow.js`（如果已克隆 Helmx 仓库，也可以直接运行仓库自带的 [hello-orchestra.workflow.js](../../demo/hello-orchestra.workflow.js)）：

```javascript
export const meta = {
  name: "hello-orchestra",
  description: "并行翻译并汇总",
  phases: [{ title: "翻译" }, { title: "汇总" }],
}

phase("翻译")
const replies = await parallel([
  () => agent(`把「${args.word}」翻译成英文，只回翻译结果。`, { label: "英文" }),
  () => agent(`把「${args.word}」翻译成日语，只回翻译结果。`, { label: "日语" }),
])

phase("汇总")
const translations = replies.filter(reply => reply !== null)
const summary = await agent(`用一句话介绍这些翻译：${translations.join(" / ")}`, { label: "汇总" })
return { replies, summary }
```

要点说明：

- `meta.phases` 与 `phase()` 决定 Web 工作台「工作流」面板中展示的阶段名称。
- `parallel()` 同时启动两个 `agent()` 子代理，等待全部完成后才进入下一阶段；普通分支失败时对应返回位置为 `null`，因此汇总前先做过滤。
- 脚本 `return` 的对象会完整写入运行记录的 `run.result`。全部原语见 [JavaScript 编排 API](../workflows/dsl-guide.md)。

## 2. 运行工作流

确保已登录 CLI（或从源码根目录使用 `pnpm helmx`），先创建一个练习会话并拿到会话 ID：

```bash
helmx conversations create --title '工作流练习' --json
```

把返回 JSON 里的 `id` 替换下面的 `42`（若环境变量已设置 `HELMX_CONVERSATION_ID`，也可直接传 `--current`）：

```bash
helmx workflows run ./hello-orchestra.workflow.js \
  --args '{"word":"开源"}' --conversation-id 42 --wait --json
```

执行说明：

- `--wait` 会阻塞等待运行终态，成功后直接打印包含 `run.status` 与 `run.result` 的 JSON。
- 运行期间在浏览器打开该会话，展开右侧工作台的「工作流」页签，可以看到「翻译」和「汇总」两个阶段以及每个节点的运行状态；点击任意节点可在抽屉或分屏中查看该子代理的完整对话。
- 命令行可随时用 `helmx workflows runs` 查看运行列表，用 `helmx workflows inspect <runId>` 查看节点树与结果。

也可以把常用脚本保存到 Hub 工作流库，之后按名字直接运行（不再每次传本地路径）：

```bash
helmx workflows save ./hello-orchestra.workflow.js
helmx workflows run hello-orchestra --args '{"word":"协同"}' --conversation-id 42 --wait --json
```

## 3. 从失败处断点续跑

如果运行因模型配置或网络问题中途失败，可从工作台失败节点或命令行 `helmx workflows inspect`（以及 `--wait --json` 返回错误里的 `details.runId`）获取失败运行 ID，修好问题后原样传回 `--resume-from-run-id` 即可：

```bash
failed_run_id=wf_1a2b3c4d5e6f
helmx workflows run ./hello-orchestra.workflow.js \
  --resume-from-run-id "$failed_run_id" --wait --json
```

也可以用 `helmx workflows resume-failed --current` 批量续跑当前会话下所有可恢复的失败任务。

续跑核心规则：

- 原会话与原 `args` 会自动沿用，引擎逐条比对调用流水，与历史一致的已完成子步骤直接复用结果。
- 并行分支各自独立比对，因此其中一路失败时，另一路已完成的结果仍可复用。
- 若脚本曾调用不带幂等标记的外部动作且恢复时无法确认其状态，引擎不会重复执行该动作，而是显式报 `workflow_action_uncertain` 避免产生重复副作用。详见 [运行记录、断点续跑与重启恢复](../workflows/journaling-recovery.md)。

当工作流需要实际修改仓库代码时，可为 `agent()` 或 `goal()` 配置 `isolation: 'worktree'` 与测试门禁 `gate`（支持最高 30 分钟命令超时，只有测试门禁通过才算该步骤成功）。详见 [Git Worktree、测试门禁与清理](../workflows/worktree-and-gate.md)。
