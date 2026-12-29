# 安装与配置 Helmx

如果只想在本机使用，安装 CLI 并启动 Hub 就够了。Hub 保存会话、记忆、技能和配置，并提供 Web 控制台。只有需要让助手直接读写另一台机器的文件或运行那台机器上的工具时，才需要在目标机器上安装 `@helmx/node`。

## 用 npm 启动本机 Hub

准备 Node.js 24.12 或更新版本。需要使用多智能体隔离 Git worktree 时，还要在实际执行任务的机器上安装 Git。

```bash
npm install -g @helmx/cli
helmx start
```

首次运行会自动下载、解压并校验 `@helmx/hub`。启动后访问 <http://127.0.0.1:3202>，按提示设置管理员主控密码，并在「模型与凭证中心」添加供应商凭据、选择默认模型即可开始对话。

`helmx start` 默认在前台运行（`Ctrl+C` 优雅停止）；安装完成后也可离线启动已有版本。

### 生命周期与系统服务

`helmx` 与 `helmx-node` 采用一致的生命周期命令：

| 命令 | 用法 |
| --- | --- |
| `helmx start` | 安装（如需）并前台启动本机 Hub；`-d` 后台常驻（关终端不停）。 |
| `helmx stop` | 优雅停止本机 Hub：优先走经 `instanceId` 校验的控制通道，不可达时回退 PID 记录身份证明并显式报错。 |
| `helmx restart` | 优雅停止后按粘性启动配置在后台重启 Hub。 |
| `helmx service install` | 注册开机自启系统服务（macOS `launchd` / Linux `systemd --user` / Windows `schtasks`），以前台 `helmx start` 运行并由 OS 监督器保活。 |
| `helmx service status` / `uninstall` | 查看系统服务状态（含服务内注入的 `PATH` 与 `linger` 提示）或卸载服务。 |
| `helmx update` | 主动更新本机 Hub：检查 -> 校验暂存 -> 空闲时切换重启（未安装时先安装）。 |
| `helmx update --check --json` | 只读查询 npm 通道是否有新版本。 |
| `helmx status` / `helmx doctor` | 查看登录态、本机 Hub 运行快照，或执行只读体检（数据目录权限、模型、节点连通性）。 |

`service install` 的关键行为：

- macOS 与 Linux 会快照当前终端的 `PATH`，优先使用稳定的 `node` 符号链接路径写入服务定义，避免升级 Node 后服务找不到命令。
- 如果本机此前已经以 `-d` 后台启动（或 Linux 用户单元处于重启中的 `activating` 状态），`service install` 会先安全接管停止旧实例，再由系统服务启动。
- **Linux 自动开启 `linger`**：`service install` 检查 `systemd` 用户 `linger` 状态并尝试自动执行 `loginctl --no-ask-password enable-linger`（root 免额外授权），保证退出 SSH 后服务不中断且开机无需登录即可自启；若当前用户权限受限，输出末尾会给出醒目的 `WARNING` 与可执行命令（如 `sudo loginctl enable-linger <user>`）。

### 后台静默备包、一键切换与离线变更日志

npm 管理的 Hub 内建后台更新检查器（默认每 15 分钟检查一次，可用 `HELMX_HUB_UPDATE_INTERVAL_MS` 调整，`0` 关闭；`HELMX_HUB_UPDATE_TAG` 指定 `latest` 或 `beta`）：

1. **后台静默暂存**：发现新版本后在后台静默下载、校验并完成依赖安装与自检，绝不打扰运行中的会话、工具调用或排队任务。
2. **Web 一键切换**：候选版本就绪后，「会话总览」顶部出现「Hub 更新已就绪」提示条。点击「立即切换」（或经授权令牌调用切换接口）经控制通道优雅停机并秒级切换至新版。
3. **繁忙确认与失败自动回滚**：若 Hub 正有运行中的会话、工具、上下文压缩或排队输入，切换前会如实展示计数并等待空闲（除非显式确认「仍要切换」或 CLI 传 `--force`）。切换会短暂重启 Hub，若新版就绪自检失败，handoff 辅助进程会自动回滚恢复上一版并记录冷却期，避免反复踩坑。
4. **离线变更日志**：每个随包分发的版本自带同源 `CHANGELOG.md`。在侧栏「更多工具」菜单（手机底栏「设置」）的「版本与更新」可离线查阅完整历史；升级完成后「会话总览」会显示一次性横幅「已从 vX 更新到 vY」，点击「查看更新内容」即可看全跨越版本的所有变更。

> [!NOTE]
> Docker 或从源码直接运行的 Hub 没有安装包根目录，更新检查器会如实显示为「非托管」，请按对应部署方式更新（重建镜像或拉取源码重新构建）。升级 `helmx` 命令本身时重新运行 `npm install -g @helmx/cli`；全局 CLI 的 `helmx plugins build` 复用本机 Hub 发行包编译器，需先安装 Hub。

## 用 CLI 登录和配置模型

另开终端连接本机 Hub。如果已在浏览器设置了管理员密码，直接运行 `helmx login`；想从 CLI 初始化密码时运行 `helmx setup`（均支持 `--password` 或从非 TTY 的 stdin 读取一行密码）：

```bash
helmx login --password '<管理员密码>'
helmx status --json
```

确认输出中的 `configured` 和 `authenticated` 均为 `true`。若要管理另一台 Hub，可通过 `HELMX_HUB_URL` 指定地址（不同地址的凭据互不覆盖，或通过 `HELMX_TOKEN` 显式传令牌）。

配置供应商 API Key 与默认模型：

```bash
helmx models providers --json
helmx credentials set '<provider-id>' --value '<api-key>'
helmx models refresh --json
helmx models list --json
helmx models default --set '<provider/model>' --json
```

## 接入远端节点

### 让 AI 办理接入

在目标机器安装 `@helmx/node` 后，运行 `helmx-node prepare dev-win --hub https://hub.example.com --json`，将示例地址换成这台机器可访问的 Hub 地址。命令在目标机器的 `node.json` 中保存本机身份，只输出 `nodeId` 和 `tokenDigest`。重复运行会复用同一身份，若已有身份属于其他节点或 Hub，命令会拒绝覆盖。

将输出交给 Helmx，要求 AI 通过 `core:nodes.issue` 登记。登记成功后，在目标机器运行 `helmx-node start -d` 或 `helmx-node service install`，再让 AI 确认节点在线。相同摘要可安全重试。若同名节点的摘要不同，登记会替换原绑定并断开旧节点。

### 手动签发接入令牌

以下流程会签发新令牌。已通过上面的流程登记时无需重复签发。

在 Web 控制台「计算节点中心」点击「接入节点」（或命令行执行 `helmx nodes issue <nodeId> --json`），为目标机器签发一次性接入令牌（`nodeId:secret`，完整密钥仅在签发时展示一次）。

Hub 默认仅监听 `127.0.0.1`；跨机器接入时，需确保 Hub 监听地址对远端可达（如 `HELMX_HOST=0.0.0.0` 或前面配置 TLS 反向代理），并用 `helmx nodes issue` 自动识别或手动填写的真实可达 URL。

在远端机器（Linux / macOS / Windows）安装 Node.js 24.12+ 并运行：

```bash
npm install -g @helmx/node
# 推荐：一步校验注册并安装为开机自启系统服务
helmx-node service install --hub 'https://hub.example.com' --token 'dev-win:<secret>'
```

若处于容器环境或仅需临时后台运行，可用 `helmx-node start -d --hub 'https://hub.example.com' --token 'dev-win:<secret>'`；之后随时可再运行 `helmx-node service install` 无缝切由系统服务接管。更换令牌可执行 `helmx-node restart --token '<nodeId>:<new-secret>'`。

### 节点服务就绪校验、委托执行与自动升级

- **服务就绪与崩溃保护**：`helmx-node service install` 启动系统服务后，会通过新 `instanceId` 的控制通道验证守护进程真正就绪；Linux 上若检测到服务立即崩溃重拉，会自动抓取 `journalctl` 与 `node.log` 日志并停止崩溃单元报错，不会留下无限重启的僵尸单元；同样支持 Linux 自动开启 `linger`。
- **发布版命令委托**：release 模式下安装的全局 `helmx-node` 会把日常命令委托给 `current.json` 指向的活动版本执行，升级后所有命令立即与新版本对齐；`status` 与 `doctor` 会检查启动器与活动版本是否一致（`launcherVersion`）。
- **节点自动跟随 Hub 升级（默认开启）**：通过 npm 安装的节点版本落后于 Hub 时，Hub 会在双方就绪、节点稳定在线（首次连接等 5 秒，重连等 30 秒）且空闲（无运行中会话、隧道、端口转发与远程命令）时自动将其升级到与 Hub 一致；降级、源码运行节点（`source`）及未上报安装模式的旧节点（`<= v0.2.0`）均自动跳过，不作猜测。离线或繁忙不消耗重试次数；持续在线下最多尝试 4 次（首次升级 + 最多 3 次退避重试：1 -> 5 -> 15 分钟）后转为 `exhausted` 并发出一条告警，稳定重连满 1 小时后会静默自愈探测一次；也可随时在节点详情抽屉点击「立即重试」或运行 `helmx nodes retry-upgrade <nodeId>`（设置 `HELMX_AUTO_UPGRADE_NODES=0` 可关闭自动升级）。

节点上线后，可在「计算节点中心」或执行以下命令查看与测试：

```bash
helmx nodes list
helmx nodes dirs dev-win --path 'C:\Users\alice\repo'
helmx env exec --node dev-win --cwd 'C:\Users\alice\repo' --stream -- git status
```

要从 Hub 本机访问远端节点上的网页或数据库，见 [端口映射](../plugins/port-forward.md) 与 [跨机器节点与运维](../guides/remote-nodes-and-ops.md)。

## 用 Docker 部署 Hub

仓库自带的 [docker-compose.yml](../../docker-compose.yml) 以非 root `node` 用户运行容器，将宿主机的 `3333` 端口映射到容器内 `3202`，并将宿主机 `~/.helmx-hub-docker` 挂载到容器内 `/data/.helmx` 持久化数据（与宿主机 `~/.helmx` 隔离，避免锁冲突；若宿主机已有历史目录且属主为 root，需先 `chown -R 1000:1000 ~/.helmx-hub-docker` 以匹配容器内 `node` 用户权限）。当宿主机映射端口或反向代理改变外部访问地址时，请显式设置 `HELMX_PUBLIC_URL`（如 `http://<server-lan-ip>:3333`）使 `nodes issue` 优先生成外部可达的接入地址：

```bash
HELMX_PUBLIC_URL=http://<server-lan-ip>:3333 docker compose up -d --build
```

在宿主机访问 <http://127.0.0.1:3333>（局域网内可信任网络下通过宿主机局域网 IP 访问 `3333`）。若需要容器里的 Hub 操作宿主机上的代码仓库，在宿主机另行安装并启动 `helmx-node` 接入容器内的 Hub，在会话中选中该节点并填写宿主机路径即可。

更新容器时再次运行 `docker compose up -d --build`，节点会自动重连，会话、凭据与产物保留在挂载卷目录。

## 从源码启动

在 Linux、macOS 或 WSL2 上准备 Node.js 24.12+、pnpm 12 和 Git：

```bash
git clone https://github.com/team4u/helmx.git
cd helmx
pnpm install
HELMX_PORT=3202 pnpm dev
```

开发服务器直接运行源码。Web 监听 <http://127.0.0.1:3201>，代理 `/api` 与 `/ws` 到 `3202` 端口的 Hub。分开调试可用 `HELMX_PORT=3202 pnpm dev:kernel` 与 `pnpm dev:web`。需要生产构建产物时运行 `pnpm build`。

源码仓根目录可直接使用 `pnpm helmx`、`pnpm helmx-node`、`pnpm helmx-hub`；在 Linux / macOS 上也可运行 `pnpm link:bins` 生成指向源码的包装命令（默认 `/usr/local/bin`，可用 `HELMX_BIN_DIR` 覆盖，`pnpm unlink:bins` 卸载；已有非 Helmx 同名命令受保护不会被覆盖）。开发规范见 [仓库开发约定](../../AGENTS.md)。

## 目录与环境变量

Hub 安装程序根目录默认位于 `~/.helmx-hub`，各组件运行数据默认位于 `~/.helmx`。修改路径时请保持二者相互独立。启动参数优先级为：命令行参数 > 环境变量 > 上次保存的启动配置（`helmx start --help` 可查看全部选项）。

| 变量 | 用途 |
| --- | --- |
| `HELMX_HUB_INSTALL_ROOT` | npm 模式下 Hub 版本与启动器根目录，默认 `~/.helmx-hub`。 |
| `HELMX_DATA_DIR` | 组件的运行数据目录，默认 `~/.helmx`。 |
| `HELMX_ENCRYPTION_KEY_FILE` | Hub 主密钥文件路径。文件须包含恰好 32 个随机原始字节，POSIX 模式须为 `0400` 或 `0600`。配置后文件缺失或密钥不匹配时显式失败。 |
| `HELMX_HOST` / `HELMX_PORT` | Hub 监听地址和端口，默认 `127.0.0.1:3202`。 |
| `HELMX_PUBLIC_URL` | 端口映射或反向代理场景下对外通告的规范根 URL（如 `http://<host>:3333`），优先排在节点接入地址首位。 |
| `HELMX_WEB_DIST_DIR` | Hub 托管的 Web 静态文件目录；设为 `false`、`0` 或空字符串可关闭托管。 |
| `HELMX_HUB_URL` | CLI 或节点访问的 Hub 地址。 |
| `HELMX_TOKEN` | CLI 显式使用的令牌；若未显式提供 `HELMX_HUB_URL`，会沿用登录凭据记录的 `hubUrl`（在 `HELMX_ENV=1` 受管进程内缺少 `HELMX_HUB_URL` 时显式报错）。 |
| `HELMX_CONVERSATION_ID` / `HELMX_NODE_ID` | 支持 `--current` 的 CLI 命令用它们定位当前会话或节点。 |
| `HELMX_CWD` | Hub 默认工作目录；受管执行中表示会话工作目录。 |
| `HELMX_MODEL` | 覆盖 Hub 启动时的默认模型。 |
| `HELMX_NODE_JOIN_GRACE_MS` | Hub 重启时等待恢复所依赖远端节点回连的上限毫秒数，默认 `10000`（`0` 关闭）。 |
| `HELMX_HUB_UPDATE_INTERVAL_MS` | Hub 后台静默更新检查间隔毫秒数，默认 `900000`（15 分钟）；`0` 关闭后台备包。 |
| `HELMX_HUB_UPDATE_TAG` | Hub 更新检查器跟随的 npm dist-tag，默认 `latest`（预发布通道 `beta`）。 |
| `HELMX_AUTO_UPGRADE_NODES` | 设为 `0` / `false` / `off` / `no` 可关闭节点自动跟随 Hub 升级（默认开启）。 |
| `VITE_HOST` | Web 开发服务器监听地址，默认 `0.0.0.0`。 |

## 凭据存放与安全边界

| 文件 | 用途 |
| --- | --- |
| CLI 的 `cli-token` | `helmx setup` 或 `helmx login` 保存的 Hub 地址与认证令牌（`0600`）。 |
| Hub 的 `credentials.json` | 模型供应商 API Key 与插件私密配置。逐条经 AES-256-GCM 加密，文件在 POSIX 上使用 `0600`。 |
| Hub 的 `keys/master.key` | 默认主密钥。首次写入加密数据时生成。已配置外置密钥文件的实例从指定文件读取。 |
| Hub 的 `state.sqlite` | 包含隐私掩码的会话映射密文。映射与会话标识绑定。 |
| 节点机的 `node.json` | 节点身份与接入令牌（可用 `helmx-node doctor` 检查权限与绑定）。 |

Hub 在数据目录和 `keys/` 目录分别保存 `master.key.id`，用于校验同一存储域的密钥身份。恢复时需要保留这两个标记和原来的密钥。默认密钥随数据目录保存，整个目录与密钥一起泄露时可解密。容器部署可把密钥文件单独以只读方式挂载给 Hub，并分开备份。密钥丢失时密文无法恢复，Hub 会报错。主密钥所在文件仍受宿主文件权限控制，同一系统用户启动的 Shell 和受信任插件拥有各自的文件访问权限。

当前开发版本拒绝旧版明文 `credentials.json` 中的供应商密钥与插件机密。如果已有明文文件，先停 Hub，将文件移到备份位置，再启动 Hub 并通过模型与插件设置重新录入。现有会话数据库可继续使用。明文备份应继续按凭据文件保管。

`SecretStash` 在内存中维护受管原值的输出脱敏规则，阻止已登记的值进入模型上下文与 SSE。Helmx 采用单管理员账户模型。跨机器访问 Hub 时，建议置于可信内网或受控 TLS 反向代理之后。相关机制见 [持久会话状态机与安全边界](../architecture/pi-durable.md) · [插件系统总览](../plugins/overview.md)。
