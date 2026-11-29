# Helmx

[English](README.md) · **简体中文**

Helmx 用来在自己的机器上运行和管理编程助手。Hub 保存会话和任务记录，助手在你指定的机器和仓库里工作。你可以在浏览器里跟进，也可以用 `helmx` 命令操作。

## 先跑起来

安装 Node.js 24.12 或更新版本，然后执行：

```bash
npm install -g @helmx/cli
helmx start
```

保持这个终端开着，访问 <http://127.0.0.1:3202>。设置管理员密码，在「模型与凭证中心」配置供应商凭据，再选一个默认模型。想让 Hub 在后台常驻（关终端不停）：`helmx start -d`，用 `helmx stop` / `helmx restart` 管理；`helmx service install` 可注册为开机自启的系统服务。打开新会话，把工作目录设为你的项目，先问一句「这里的测试从哪儿跑？」需要给成员分配独立工作树时，在实际执行的机器上安装 Git。 [安装与 CLI 配置](docs/getting-started/installation.md)

## 一个搜索框找所有东西

在 Web 界面按 ⌘K（Windows 上是 Ctrl+K）。一次查询同时搜会话内容、页面、命令和插件资源，比如编排器、端口映射规则。选中结果直接跳过去，页面能定位的地方会高亮你搜中的内容。终端里用 `helmx omnibox search` 查的是同一份索引。 [CLI 手册](docs/cli/reference.md)

## 先出方案，再动手

输入 `/plan` 把会话切到只读规划：助手先调研，有歧义就问你，然后写一份计划让你改、让你批；批准后才拿回写工具。想让这种分工自动进行，就建一个编排器：一个规划模型配一个执行模型，显示在模型选择器顶部。规划模型负责出方案，到该改代码时交棒，输入框下方的状态行会显示当前在哪个阶段。 [计划模式](docs/plugins/plan.md) · [编排器](docs/plugins/orchestrator.md)

## 试试 Swarm

在自己打开的顶层会话里发送：

```text
/skill:swarm 看看这个项目怎么跑测试。请一个成员读 CI 配置，另一个读测试脚本，核对后告诉我本地该跑哪些命令。保持文件原样。
```

当前会话负责分工。成员可以在共享看板上直接交接，你也能从右侧工作台点开成员会话，看它查了什么、为什么这么判断。实际写代码时，可以让开发成员各用一个 Git worktree。审查成员发现问题后，把意见发给负责修改的人即可。 [Swarm 实战](docs/getting-started/orchestration-guide.md)

## 把任务交给另一台机器

在 Windows、macOS 或 Linux 上装 `@helmx/node`，让它主动连接 Hub。远端机器只需能出站访问 Hub，无需开放入站 SSH。给会话选好节点和工作目录，读文件、改代码和跑命令就会在那台机器上进行。想直接访问节点里启动的网页或数据库，在「端口映射」页建一条持久规则，或者用一次 `helmx nodes forward` 转发到命令结束。 [节点接入](docs/getting-started/installation.md#接入远端节点) · [端口映射](docs/plugins/port-forward.md) · [EnvFabric 参考](docs/architecture/envfabric.md)

## 把经常跑的步骤存成工作流

流程固定后，可以用 JavaScript 写下来。比如让两个助手分别检查一处改动，再汇总审查结果。写代码的步骤可以在成员自己的工作树里跑测试，测试通过才算该步成功。失败后续跑时，引擎会复用仍与运行记录匹配的已完成步骤。 [第一个工作流](docs/getting-started/first-workflow.md) · [恢复规则](docs/workflows/journaling-recovery.md)

## 不打断助手，也能看它做到哪了

助手干活时，步骤清单显示在输入框上方，全部做完自动收起，有失败项就留着。右侧「改动」面板列出会话工作区或其受管工作树里的 Git 改动，点文件原地看 diff。两处都是只读视图，看不会打断它。 [步骤清单](docs/plugins/steps.md) · [改动检视](docs/plugins/changes.md)

## 只换一轮模型

打开模型选择器，选「仅本轮」，用另一个模型发一条消息，回合结束自动换回来。把模型和思考强度存成档位，角色、全局默认和编排器按名字引用它，改了档位会一起跟着变。 [模型档位](docs/plugins/tiers.md)

## 文档

- 定时跑任务或接收外部事件，见 [Cron 与 Webhook](docs/plugins/triggers.md)。
- 想把经常做的事做成浏览器里能直接打开的工具（在插件中心按应用视图筛选与打开），见 [插件开发](docs/plugins/plugin-development.md)。
- 从 [文档目录](docs/README.md) 进入 [CLI 手册](docs/cli/reference.md)、[架构说明](docs/architecture/overview.md) 和各插件手册。详细指南为中文。

Helmx 采用单管理员账户。插件和 shell 命令以执行它们的进程权限运行。项目仍在开发，接口和数据格式可能随版本变化。 [部署与凭据](docs/getting-started/installation.md) · [插件权限](docs/plugins/overview.md)

[参与开发](AGENTS.md) · [MIT 许可证](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
