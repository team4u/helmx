# helmx 发布流程

本文面向执行版本发布的维护者，描述 `.github/workflows/` 工作流的真实边界：本地能验什么、CI 验什么、release 流水线发布什么。读完你应当能安全地打 tag 发版并知道每一步失败时去哪里找现场。开发阶段的日常验证见 [AGENTS.md](../AGENTS.md) 与[安装与配置指南](getting-started/installation.md)。

## 当前状态：两条工作流各管一段

| 工作流 | 触发 | 职责 |
| :--- | :--- | :--- |
| `ci.yml` | push / PR / 手动 | Ubuntu 2 片、Windows 4 片，每个平台用 `test:all:run --use-dist --shard=k/n` 覆盖全仓。每个平台各执行一次 typecheck、lint 和 `check:hygiene`，制品测试所在分片执行完整 `pnpm build`，其余分片仅跳过制品组装。 |
| `release.yml` | 仅 `v*` tag | 发布：verify → build → npm-publish（payload、CLI 与 node 三制品）→ notes（GitHub Release 发版记录） |

`release.yml` 的 `build` 作业承担发布门槛（等价 ci.yml 的 ubuntu 通道 + npm 制品的网络验收，均在 `packages/payload/test/payload.test.ts` 单文件内执行——全部制品共享同一次组装）。

## release.yml 职责链

| 作业 | 职责 | 触达面 |
| :--- | :--- | :--- |
| `verify` | 校验 tag 形态（`v<semver>`）与 dist-tag 归属（预发布 → `beta`）；探测 payload 组装器（占位可跳过）；**硬性要求 CLI 与 node 包存在** | 仅读仓库 |
| `build` | ubuntu 全量构建与测试 + 制品网络验收（`PAYLOAD_NPM_SMOKE=1`：payload e2e（含 bundle CLI 真实 HTTP `status`）、CLI 真实 tarball 全局安装、黄金序列） | 仅读仓库 |
| `npm-publish` | 三制品条件发布（共享一次 checkout/install/build，payload 先、CLI 次、node 后，各仅一次，provenance） | npm registry |
| `notes` | 创建/刷新 GitHub Release：变更明细（优先复用 `CHANGELOG.md` 对应小节）；npm 发布未成功时显式失败不建 Release | GitHub Releases |

依赖关系：`verify → build → npm-publish → notes`。npm 发布必须等全量测试通过；CLI 在同作业内晚于 payload 发布（其默认更新路径从 registry 解析 payload）；node 晚于 CLI 发布；发版记录最后落账。

## 变更日志（CHANGELOG.md）

根目录的 `CHANGELOG.md` 保留最近 5 个版本，以本次发布为首项。更早的版本可在 [GitHub Releases](https://github.com/team4u/helmx/releases) 查阅。`--dry-run` 会显示将移除的版本以及裁剪后的 UTF-8 字节数。正式发布时，裁剪随发版提交落盘。裁剪后仍超过 Hub 离线读取上限 512 KiB 时，脚本会在改写文件前报错。每版建议写 5–10 KiB，保留可感知的功能、行为变化、重要修复和升级所需操作。详细参数与实现说明放在对应手册中。

`pnpm release` 在锁步 bump 的同时维护仓库根 `CHANGELOG.md`（`## vX.Y.Z (日期)`），随 `chore(release)` 提交一起进 tag。变更正文支持三种来源（按优先级）：① `CHANGELOG.md` 中已预先写好目标版本 `## vX.Y.Z (YYYY-MM-DD)` 小节时直接沿用不覆盖；② 通过 `--notes-file <路径>` 传入人工精选的 Markdown 变更说明并写入顶部；③ 未提供人工变更说明时自动提炼上一 tag 至 `HEAD` 的提交明细（过滤 `chore(release)` 与 merge 提交）。该文件随后打进 Hub payload 根（manifest `changelog` 条目），是 Web 端「版本与更新」界面（已安装版本变更日志，离线可读）的唯一数据源；GitHub Release 正文由流水线 notes 作业在 npm 发布后渲染，优先复用 `CHANGELOG.md` 中对应版本小节的内容，二者保持同源。

来源 ③ 是兜底而非发布路径：它产出的是提交标题列表，只供起草时参考。正式发版必须走 ① 或 ②，内容须是面向用户重写的说明（见「发布操作步骤」）。

## npm 制品发布（每个制品一个 manifest 权威）

发布依据**只有**各制品的构建产物 manifest：

- **Hub payload**：`packages/payload/dist/package.json`，默认 name `@helmx/hub`（构建期 env `HELMX_PAYLOAD_PACKAGE` 可覆盖），入口 `start.mjs`；
- **稳定 CLI**：`packages/payload/dist-cli/package.json`，默认 name `@helmx/cli`、唯一 bin `helmx`（构建期 env `HELMX_CLI_PACKAGE` 可覆盖）。由 `@helmx/payload` 组装器把 `packages/cli` 的 dist 入口（含收编进 `packages/cli/src/launcher/` 的 Hub 生命周期面与 `@helmx/env-io` 的共享更新引擎闭包）连同 `tar` 打成零依赖单文件 bundle——完整控制 CLI，一步 `npm install -g` 即用；Hub payload 内的 `cli/dist/index.js` 是同一份 bundle 字节；
- **节点守护进程**：`packages/payload/dist-node/package.json`，默认 name `@helmx/node`、唯一 bin `helmx-node`（指向 `dist/cli.js`，构建期 env `HELMX_NODE_PACKAGE` 可覆盖）。esbuild 把 `@helmx/node` 连同 `@helmx/env-io`（含共享更新引擎）、`@helmx/protocol` 以及所用到的纯 JS 子路径 `@earendil-works/pi-durable/env/node`、`@earendil-works/chord/context` 一并内联为 bundle，外部依赖**恒为且仅为**两个精确版本：`birpc`、`ws`——远端节点一步 `npm install -g @helmx/node` 即用，`helmx nodes upgrade` 的自升级依赖这一锁定契约。
- **node 制品依赖集必须恰为两个外部精确版本**：多一个少一个、出现 `@helmx/*` 或浮动 semver 范围（`^` / `~` / `workspace:` / `file:`）都在发布期显式失败——守护进程自升级按精确版本绑定，依赖漂移即升级契约破坏；
- **发布状态只看作业日志**：`npm-publish` 作业末尾逐项记录 payload、CLI、node 的实际结果（成功 / 占位跳过 / 未完成）；GitHub Release 正文只有变更明细，不附带制品状态。

发布门槛（三个制品同构，全部满足才 `npm publish`）：制品源包存在（payload → `packages/payload`，占位期可跳过；CLI → `packages/cli`、node → `packages/node`，**硬性要求**，verify 阶段缺失即失败）→ 构建后制品 manifest 存在（缺失即组装器契约破裂显式失败）→ `private !== true`（`private: true` 走占位跳过分支，绿色成功不 publish）→ `version` 与 tag 锁步 + `repository` 字段存在（provenance 必需）→ npm ≥ 11.5.0（**npm Trusted Publishing，OIDC 免令牌**：`npm-publish` 作业声明 `id-token: write`，npm 在 GitHub Actions 内自动用 OIDC 换取 registry 凭据，仓库不读取任何令牌 secret；版本不足在发布前快速失败给指引）。满足后在各自制品目录内 `npm pack` 打 tarball 再 `npm publish <tarball> --provenance --access public`（provenance 与认证同走 OIDC）。

**Trusted Publishing 前置（一次性，人工在 npmjs.com 配置）**：三个制品已在 npm 上存在（`@helmx/hub` / `@helmx/cli` / `@helmx/node`），以维护者身份（需 2FA）进入各包 Settings → Trusted Publishing，登记 **repository `team4u/helmx`、workflow 文件名 `release.yml`、environment 留空**，与 `release.yml` 中 `npm-publish` 作业的实际运行参数严格一致（多一个 environment 绑定都会 403）。配置完成后可在 GitHub 仓库 Settings → Secrets → Actions 删除不再使用的 `NPM_TOKEN`。

dist-tag 策略（三个制品一致，`verify` 作业按 semver 判定一次）：版本核心含连字符（预发布，如 `1.2.3-rc.1`）→ `npm publish --tag beta`；build 元数据（`+` 之后）不算预发布（如 `1.2.3+build-7` 仍走 `latest`）。预发布绝不隐式进入 `latest`，消费者 `npm install -g` 与 CLI 的 `latest` 解析默认只看到正式版（CLI 侧的 beta 通道由 `helmx update --channel beta` 显式选择）。

CLI 与 node 的附加门：

- **CLI 零依赖硬校验**：`dist-cli/package.json` 声明任何运行时依赖即显式失败（组装期 `build.mjs` 已以 esbuild metafile 拒绝外部 `@helmx/*` import 的 bundle，此处为发布期第二道门；bin 必须唯一为 `helmx`）；
- **CLI 必须晚于 payload**：CLI 的默认更新路径从 npm registry 解析 Hub payload；payload 未成功发布（`published=false`）时 CLI 显式跳过，不发布一个默认流程 404 的「一次安装」入口；
- **node 两依赖精确版本硬校验**：`dist-node/package.json` 的 `dependencies` 必须恰为 `birpc` / `ws` 两项且每项为精确版本（无范围符号）；bin 必须唯一为 `helmx-node` 且指向 `dist/cli.js`；

## 发布操作步骤

**发版前先写变更说明（必做）**：`CHANGELOG.md` 的版本小节面向用户，按主题分组、每条带加粗标题、写行为变化而不是提交标题（格式对齐既往版本小节）。先在 `CHANGELOG.md` 顶部预写 `## vX.Y.Z (YYYY-MM-DD)` 小节并单独提交，再运行发版脚本；脚本对小节已存在的版本沿用不覆盖。提交明细的自动提炼只是兜底，**不得把原始提交列表发出去**。预览时若「变更来源」显示为自动汇总提交，说明小节还没写，停下。

推荐用本地发版编排脚本一条龙完成（守卫、变更明细预览、可选全量门禁、锁步 bump、提交、tag、推送）：

```bash
# 0. 一次性前置：在 npmjs.com 为 @helmx/hub / @helmx/cli / @helmx/node 配置 Trusted
#    Publisher（repository team4u/helmx、workflow release.yml、environment 留空），见上文；
# 1. 预览（只读：不跑本地门禁，不修改任何文件）
pnpm release --dry-run
# 2. 正式发版：本地门禁 → 锁步 bump → chore(release) 提交 → 推送 main 与 tag
pnpm release --minor --push        # 档位见下文；或 --patch / --major / --prerelease / 显式版本号
# 3. 在 Actions 观察 verify → build → npm-publish → notes
# 4. 等 npm 校验队列放行、三制品在 registry 可见（见下节「发布后的 npm 可见性」）
for p in hub cli node; do until npm view @helmx/$p@<版本> version --prefer-online >/dev/null 2>&1; do sleep 30; done; done
```

等价的手动路径（脚本即上述步骤的自动化）：

```bash
# 1. 全量锁步 bump 版本（payload 版本单一来源需与 tag 一致；CLI 与 node 制品与 payload 同源）
# 2. 提交变更
git commit -am "chore(release): v0.1.0"
# 3. 打 tag 并推送
git tag v0.1.0
git push origin v0.1.0
# 4. 在 Actions 观察 verify → build → npm-publish → notes
```

脚本细节（`pnpm release --help` 全量）：`--notes-file <路径>` 传入人工精选变更说明；`--skip-verify` 跳过本地门禁（流水线仍会全量重验）；`--allow-dirty` / `--allow-non-main` 为边缘场景豁免，默认要求干净工作区与 main 分支；版本单一来源是 `packages/payload/package.json`，脚本锁步更新全部 `packages/*/package.json`。

**bump 档位按 conventional commits 判定**：上一 tag 以来含 `feat` 提交或默认行为变更走 `--minor`，仅修复与重构走 `--patch`。脚本缺省 `--patch`，不带参数时不会提醒。

## 发布后的 npm 可见性（npm 校验排队）

`npm-publish` 作业成功只代表 registry **已接受**三制品（作业日志出现 `+ @helmx/<pkg>@<版本>` 与 provenance 透明日志行），不代表 registry **已可见**：npmjs.com 对新版本有发布后校验队列，`npm view` 要等校验放行才返回新版本，`dist-tags.latest` 同时翻转。v0.3.0（2026-11-25）的一次观测：`@helmx/cli` 约 2 分钟、`@helmx/hub` 约 9 分钟、`@helmx/node` 约 19 分钟——仅是一次观测，不是预期值。v0.6.0（2026-11-29）的一次观测（按 registry `time` 字段计）：`@helmx/node` 约 2 分钟、`@helmx/cli` 约 2.5 分钟、`@helmx/hub` 约 9 分钟。因此 `notes` 作业创建的 GitHub Release 可能早于 registry 可见；此时 `npm view` 仍是旧版本属正常，不是发布失败。

npm 没有内建的 publish watch，只能轮询。精确版本查询 `npm view <pkg>@<版本>` 在版本不存在时非零退出，可直接做条件；`--prefer-online` 让本机查询每次向 registry 重新确认，避免本地 npm 缓存在排队之上再叠加几分钟延迟。下游的 `npm install -g` 与 `helmx nodes upgrade` 默认解析 `latest`，须等三制品 `latest` 翻转后再执行。

## 发版记录（GitHub Release notes）

`notes` 作业在 `npm-publish` 成功结束后创建 GitHub Release，正文只有变更明细（`scripts/lib/release-notes.mjs` 装配，与 `scripts/release.mjs` 共享提炼与解析逻辑）：若 `CHANGELOG.md` 已包含本次 `tag` 对应小节则优先复用其正文，否则回退为上一 tag 至本次 tag 的提交列表（过滤 `chore(release):` 与 merge 提交）。制品发布结果留在 `npm-publish` 作业日志，不进入 Release 正文。

诚实约束与幂等行为：

- `npm-publish` 未成功（失败或被前置作业截断）时，`notes` 作业**显式失败**、不创建任何可能被误读为发布成功的 Release。重试前先用 `npm view` 核实三制品在 registry 的实际状态：三制品按序发布（payload → CLI → node），中途失败会留下**部分发布**，而本流水线对「版本已存在」没有幂等保护，同 tag 重跑会在已发布制品上被 registry 以 E403 拒绝。零发布时：修复合入 `main` 后把未发布的 tag 挪到修复提交（`git tag -f v<版本> <修复提交>`，再 `git push --force-with-lease=refs/tags/v<版本>:<旧 sha> origin refs/tags/v<版本>`）重触发；已部分发布时：改发新的 patch 版本，不复用该 tag；
- 同一 tag 重跑流水线时（workflow 级 concurrency 已按 tag 串行），已有 Release 会被就地刷新 notes，不会重复创建；
- 预发布版本（版本核心含连字符）创建的 Release 自动带 prerelease 标记，与 verify 作业的 dist-tag 判定同源；
- 个性化说明（产品解读等）可在发布后直接编辑 GitHub Release 正文，流水线只重跑时才会覆盖回自动装配内容。

## 本地校验

本地能覆盖的检查与流水线的边界：

```bash
# 全量验收（等价发布门槛的测试面）
pnpm build && pnpm typecheck && pnpm lint && pnpm check:hygiene && pnpm test:all

# payload 组装与契约（同时产出 dist/、dist-cli/ 与 dist-node/；网络验收默认跳过，
# CI 在 release 的 build 作业以 PAYLOAD_NPM_SMOKE=1 执行）
pnpm --filter @helmx/payload run build

# 制品验收（payload + CLI 组装契约、真实 tarball npm install -g；
# 网络验收含黄金序列需 PAYLOAD_NPM_SMOKE=1）
node scripts/run-tests.mjs packages/payload/test/payload.test.ts

# 工作流 YAML 静态检查（可选）
python3 -c "import yaml; yaml.safe_load(open('.github/workflows/release.yml'))"
```

`pnpm release` 的本地门禁（build / typecheck / lint / check:hygiene / test:all）**不执行** `PAYLOAD_NPM_SMOKE=1` 的网络验收（payload e2e 与黄金序列），而 `release.yml` 的 `build` 作业会执行——这是流水线里最晚暴露、且失败后只能重发 tag 修复的一关。上一 tag 以来若改动了 `packages/payload/`、`start.mjs` 或 Hub 启动时序，push tag 前先在本地带 `PAYLOAD_NPM_SMOKE=1` 跑一次上面的 `node scripts/run-tests.mjs packages/payload/test/payload.test.ts`。

本地**不**覆盖：npm 真实 publish。

## 排错速查

| 现象 | 原因与处理 |
| :--- | :--- |
| `verify` 失败：tag 不是 v\<semver\> | 改用合法 tag（如 `v0.1.0`、`v1.2.3-rc.1`） |
| `verify` 失败：`packages/cli` 缺失 | CLI 为发布硬依赖：该 tag 无法产出 CLI 制品，先合入 CLI 包 |
| `verify` 失败：`packages/node` 缺失 | node 为发布硬依赖：该 tag 无法产出节点制品，先合入 node 包 |
| `npm-publish`：dist/package.json 缺失 | 组装器契约破裂：`pnpm build` 后 `packages/payload/dist` 根必须有可发布 package.json |
| `npm-publish`：dist-cli/package.json 缺失 | CLI 组装契约破裂：确认 `pnpm build` 产出 `dist-cli/` bundle |
| `npm-publish`：dist-node/package.json 缺失 | node 组装契约破裂：确认 `pnpm build` 产出 `dist-node/` bundle |
| `npm-publish`：CLI 声明了运行时依赖 | bundle 不完整：`build.mjs` 应把 CLI 的 workspace 闭包全部内联，检查 `dist-cli/index.js` 是否残留外部 `@helmx/*` import |
| `npm-publish`：node 依赖集不是两个外部精确版本 | 组装漂移：`dist-node/package.json` 必须恰为 birpc / ws 两项精确版本，检查组装器是否漏内联 `@helmx/*`、`@earendil-works/*` 或引入了浮动范围 |
| `npm-publish`：CLI 因 payload 未发布而跳过 | 如实跳过：先解决 payload 发布步骤的失败/跳过原因，CLI 与 payload 需同轮发布 |
| `npm-publish`：node 因 CLI 未发布而跳过 | 如实跳过：先解决 CLI 发布步骤的失败/跳过原因，三制品需同轮按序发布 |
| `npm-publish`：版本与 tag 不一致 | 版本单一来源锁步 tag 后重新打 tag |
| `npm-publish`：版本门槛失败（npm < 11.5.0） | Trusted Publishing 免令牌发布依赖 npm ≥ 11.5.0：提升工作流 `node-version` 使捆绑 npm 达标后重打 tag |
| `npm publish` 被 registry 拒绝（trusted publisher 不匹配） | 到 npmjs.com 对应包 Settings → Trusted Publishing 核对：repository `team4u/helmx`、workflow `release.yml`、environment 留空，三者与运行参数完全一致 |
| `npm publish` 被 registry 拒绝（provenance） | 确认制品 `repository` 与实际仓库一致、令牌有目标包权限 |
| Release 已创建，但 `npm view @helmx/<pkg> version` 仍是旧版本 | npm 发布后校验排队，不是失败：作业日志有 `+ @helmx/<pkg>@<版本>` 即已接受；用 `npm view @helmx/<pkg>@<版本> version --prefer-online` 轮询等待（见「发布后的 npm 可见性」） |
| 重跑同 tag 时 `npm publish` 报 E403（cannot publish over previously published） | 上一轮已部分发布（三制品按序）：先 `npm view` 核实三制品各自状态，改发新的 patch 版本，不复用该 tag |
| 发布后 `CHANGELOG.md` / Release 正文是原始提交列表 | 发版前没写面向用户的变更说明，走了自动提炼兜底。GitHub Release 正文可直接编辑；已发布制品内的文本改不了，下一个版本起按「发布操作步骤」先写说明再发版 |

## 源码与测试入口

| 内容 | 位置 |
| :--- | :--- |
| 两条工作流 | `.github/workflows/ci.yml`、`release.yml` |
| payload 组装器 | `packages/payload/build.mjs`（CLI 制品组装在 `packages/payload/src/assemble-cli.mjs`，node 制品组装在 `packages/payload/src/assemble-node.mjs`） |
| 测试 | `packages/payload/test/payload.test.ts`（payload 契约与 CLI 制品验收、黄金序列网络验收，单文件共享一次组装） |

## 相关文档

- [@helmx/payload README](../packages/payload/README.md)：payload 布局与依赖补齐契约
- [安装与配置指南](getting-started/installation.md)：端口与数据目录规划
