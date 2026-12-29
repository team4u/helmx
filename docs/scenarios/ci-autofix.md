# CI 半夜红了，早上有一份修好的改动等你确认

合并后睡了，CI 在凌晨挂了。以前你得早上看到邮件、拉日志、定位、改、再等一轮 CI。做完这个场景：CI 一失败，助手就在后台读日志、在工作树里修好、跑完相关测试，停在一张卡片上等你确认推送。

**准备**：

- Hub 有公网地址（比如 `https://hub.example.com`），GitHub 能访问到。
- 仓库在 Hub 所在机器或某个已接入节点上有一份克隆，那台机器能推送，也装了能读运行日志的 `gh` 并已登录。

## 做法

### 1. 建一个专门修 CI 的助手

「设置 → 角色」里点「新建角色」。ID 填 `ci-fixer`，用系统提示词规定修复步骤。

```markdown
你是这个仓库的 CI 修复助手。收到 CI 失败事件后按顺序做：

1. 读这次运行的失败日志，定位到具体文件和原因。
2. 先只读调研，弄清根因再动手。
3. 在当前会话里取得受管工作树再修改，不碰主工作区。
4. 改完跑和改动相关的测试。
5. 推送前用提问卡片列出改动摘要和测试结果，写明打算怎么推，等我确认。
6. 推送后把提交链接写在回复里；遇到新类型的故障，把结论追加到主题记忆 troubleshooting。

拿不准、要改依赖版本或涉及配置变更时，停下来问我。
```

在仓库所属[项目](../plugins/projects.md)新建话题，选 `ci-fixer` 和仓库工作区，发消息请它只核对仓库位置。记下会话编号，并在项目资料里开启项目记忆，供第 6 步使用。

### 2. 建一个接收 CI 通知的入口

用密码管理器生成随机密钥。在 Bash 里运行下面的命令，把 `12` 换成上一步的会话编号。每次 CI 失败都投递到该会话，沿用它的项目、角色和执行环境。

```bash
read -rs -p 'Webhook secret: ' webhookSecret
helmx webhook create --id ci-failed --target-conversation-id 12 --secret "$webhookSecret"
unset webhookSecret
```

在 GitHub 仓库的 Settings → Secrets and variables → Actions 中，将同一密钥保存为 `HELMX_WEBHOOK_SECRET`，再添加变量 `HELMX_HUB_URL`，值为 Hub 的公网地址。

### 3. 让 CI 失败时通知 Helmx

在仓库的任意对话里，把下面这段发给助手，让它把文件加进仓库并提交：

```text
帮我加一个 GitHub Actions 工作流 .github/workflows/helmx-notify.yml：名为 CI 的工作流在 main 分支运行失败时，向变量 HELMX_HUB_URL 里的地址发一条带签名的 POST，路径是 /api/plugins/builtin%3Atriggers/routes/webhook/ci-failed。请求头 x-helmx-timestamp、x-helmx-delivery-id、x-helmx-signature；签名是对「时间戳.投递ID.原始请求体」做 HMAC-SHA256，密钥取 secrets.HELMX_WEBHOOK_SECRET；请求体是 JSON，包含 run、branch、sha。另外支持手动触发，填 run_id，用来演练。
```

助手写好后会让你过目再提交。

<details>
<summary>它写出来的文件大致是这样</summary>

```yaml
name: Notify Helmx on CI failure
on:
  workflow_run:
    workflows: ["CI"]
    types: [completed]
    branches: [main]
  workflow_dispatch:
    inputs:
      run_id:
        description: 要分析的 CI run ID（演练用）
        required: true
jobs:
  notify:
    if: github.event_name == 'workflow_dispatch' || github.event.workflow_run.conclusion == 'failure'
    runs-on: ubuntu-latest
    steps:
      - name: Send signed webhook
        env:
          HUB_URL: ${{ vars.HELMX_HUB_URL }}
          SECRET: ${{ secrets.HELMX_WEBHOOK_SECRET }}
          RUN_ID: ${{ github.event.inputs.run_id || github.event.workflow_run.id }}
          BRANCH: ${{ github.event.workflow_run.head_branch || 'main' }}
          SHA: ${{ github.event.workflow_run.head_sha || '' }}
        run: |
          TS=$(date +%s)
          DELIVERY_ID="gh-${RUN_ID}-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
          BODY=$(jq -nc --arg run "$RUN_ID" --arg branch "$BRANCH" --arg sha "$SHA" '{run:$run, branch:$branch, sha:$sha}')
          SIG=$(printf '%s.%s.%s' "$TS" "$DELIVERY_ID" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')
          curl -fsS -X POST "$HUB_URL/api/plugins/builtin%3Atriggers/routes/webhook/ci-failed" \
            -H "content-type: application/json" \
            -H "x-helmx-timestamp: $TS" \
            -H "x-helmx-delivery-id: $DELIVERY_ID" \
            -H "x-helmx-signature: sha256=$SIG" \
            --data-binary "$BODY"
```

</details>

`workflows: ["CI"]` 换成你 CI 工作流的名字。签名超过 5 分钟、算错、端点不存在，Hub 都返回同一个 `401`，不泄露端点是否存在；同一条通知重发不会触发第二次。

### 4. 演练一次，不等真的挂

在 GitHub 上打开这个工作流，点 Run workflow，填一个真实的 run ID。回到 Helmx，打开指定的 `ci-fixer` 会话，查看它如何读日志、取得工作树、修改、跑测试，最后停在一张等你确认的卡片上。

### 5. 你只做一件事：确认

点开卡片，看改动摘要和测试结果。想自己过一遍 diff，打开右侧工作台的「改动」页签，顶部能切到它的工作树分支。同意就点确认，助手推送，把提交链接写在回复里。不同意，直接在输入框里说要怎么改。

以后每次都是这样：你看到的是「需处理」里一条等你的会话，而不是一封失败邮件。

## 做完之后

- CI 再失败时，「会话总览」的「需处理」里会显示这条 `ci-fixer` 会话，带着一张等你确认的卡片。
- 确认后仓库里多一个修复提交，CI 重跑转绿。
- 遇到过的故障类型，下次它修得更快。

省下的：早上从头读日志、定位、再等一轮 CI 的时间。你只在最后做判断。

## 背后是谁在配合

触发器（签名 Webhook）、项目工作区、角色（修复规矩）、受管工作树、提问卡片、改动面板、主题记忆。手册：[Cron 与 Webhook](../plugins/triggers.md) · [受管工作树](../plugins/worktree.md)

## 容易卡住的地方

- Hub 只在本机监听时收不到回调。公网 Hub 需要 HTTPS 反向代理或让 Hub 监听对外地址，见[安装、节点接入与运维配置](../getting-started/installation.md)。
- 仓库所在的机器缺推送权限或 `gh` 没登录时，助手会停下来告诉你缺什么，不会换到别的机器上去改。
- 仓库的主工作区有没提交的改动时，它取不到工作树，会告诉你原因。先把改动提交或收起来。
- 换密钥的做法是删掉端点重建，再更新 GitHub 里的 Secret。
- 你不确认，它就一直等着，不会自己推送。上一次还等着时，下一次失败会排在后面。
- 没有手机推送。侧栏和会话总览会亮提醒，浏览器开着时有浏览器通知。
