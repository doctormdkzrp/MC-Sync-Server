# MC Sync Server

[English](README.en.md) | 简体中文

[![License](https://img.shields.io/badge/license-GPL--3.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D%2020-informational.svg)](https://nodejs.org/)

Minecraft 整合包的服务端与客户端文件同步服务。

一份权威副本放在服务端。客户端启动游戏前自动对齐，退出时上交个人数据。
网页管理台覆盖上传 mod、编辑配置、推送到实例、重启实例。

> [!IMPORTANT]
> 本仓库代码由 AI 编写。需求、方案评审与真机验证由人工完成，部署前请先审阅代码。

## 同步机制

每个目录挑一层归属。

| 层 | 谁改 | 服务端存放 | 客户端行为 |
| --- | --- | --- | --- |
| `authoritative` | 管理台或运维 | 仓库根目录，例如 `mods/` | 只下载，不上交 |
| `union` | 客户端 | `profiles/<档案>/<目录>/` | 下载并与自己那份合并 |
| `line-union` | 客户端 | `profiles/<档案>/<文件名>.key.txt` | 单个文件按关键行合并 |

`line-union` 面向「每个玩家改的条目不同、但需要合并」的文件，例如按键绑定与界面布局。
合并按关键行进行，取键规则由 `linePrefix` 与 `keyStyle` 决定。

客户端只上交 `union` 层。向 `authoritative` 层上传会被拒绝，原因记为 `not-union-tier`。
这是设计边界，不是故障。

`perAccount` 决定是否按账号分库存放。关掉后所有账号共用仓库根目录那一份。

## 仓库组成

| 路径 | 职责 | 技术栈 |
| --- | --- | --- |
| [`packages/server`](packages/server) | 提供清单与文件、接收上交；管理台 API 与静态页面 | Node.js + TypeScript + Fastify |
| [`packages/web`](packages/web) | 管理台前端，构建产物由服务端托管 | Vue 3 + Vite + Element Plus |
| [`packages/agent`](packages/agent) | 客户端 `-javaagent`：启动前对齐，退出时上交 | Java 17 |
| [`packages/agent-bootstrap`](packages/agent-bootstrap) | 启动器 agent：拉取新版 agent，离线时用本地那份 | Java 17 |
| [`deploy`](deploy) | 镜像、编排文件、systemd 单元、配置样例 | — |

同步接口与管理台在同一个进程里，服务地址即管理台地址。

## 管理台

默认端口 `38080`，浏览器访问 `http://<主机>:38080/`。

| 页面 | 能做什么 |
| --- | --- |
| 总览 | 版本、mod 与配置文件数量、仓库体积、回收站占用、实例状态、整合包信息卡 |
| Mods | 上传 mod，改名称与简介，标记类型（两边都要 / 仅服务端 / 仅客户端），删除进回收站，查看单文件历史 |
| Config | 在线编辑配置文件并自动留存历史；给单个文件或子目录挑策略（全服统一 / 每人一份 / 按项合并） |
| 同步规则 | 以表格整表编辑目录规则，保存前校验；套用整合包模板；恢复配置文件里的原始规则 |
| 其它目录 | 浏览、上传、删除 mods 与 config 之外的目录，支持子目录 |
| Agent 包 | 发布 agent jar；列出每台机器的版本、档案、最后上报时间与是否落后 |
| 回收站 | 恢复、彻底删除、清空；保留期同时受天数与总容量约束 |

根路径 `/` 重定向到 Mods 页，其它页面在登录后的同一套导航里。

整合包信息为空、或同步规则为空、且仓库里已有 mod 或 config 时，总览页顶部显示一条引导横幅。
横幅提供「套用模板」「去同步规则页」「知道了」三个动作，选择知道了会记在浏览器本地。

改完 mod 或配置后点「同步到服务端实例」。管理台先列出将要新增、覆盖、删除的条目，确认后才落盘。
被覆盖与被删除的实例文件都有备份。
新 mod 需重启实例才生效，重启按钮走 MCSManager 面板 API。

## 环境要求

| 依赖 | 版本 | 用途 |
| --- | --- | --- |
| Node.js | >= 20 | 服务端。使用容器部署时由镜像提供 |
| JDK | 17 | 构建或运行客户端 agent |
| Docker + Compose | 近期版本 | 容器部署 |
| MCSManager | — | 仅「同步到服务端实例」与「重启实例」需要 |

## 快速开始

### 容器部署

编排文件在 `deploy/`，四个挂载点与容器内路径一一对应。先进 `deploy/` 准备目录与配置。

```bash
cd deploy
cp .env.example .env
mkdir -p config data
cp config.example.json config/config.json
head -c 24 /dev/urandom | base64 | tr -d '/+=' > config/submit.token
head -c 24 /dev/urandom | base64 | tr -d '/+=' > config/admin.token
```

配置文件里的路径都是容器内路径。通常只需改 `pack` 与 `mcs` 两段。
口令放文件，不写进配置文件。

`.env` 里 `MCSYNC_REPO_DIR` 必填，指向宿主机上的整合包仓库目录；不填时编排直接报错退出。
`MCS_INSTANCE_HOST_DIR` 填 MCSManager 实例目录的完整路径，不要只填 `InstanceData` 根，否则所有实例一起暴露给容器。
留空则退化为 `deploy/mcs-instance` 空目录，「同步到服务端实例」不可用。
端口默认只绑 `127.0.0.1`，要对外提供访问时改 `MCSYNC_BIND_ADDR`。

回到仓库根目录启动。

```bash
docker compose -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml logs -f
```

日志打印绑定地址、仓库路径与管理台状态。容器以 uid 10001 非 root 运行。
`/data` 与 `/repo` 需可写，`/config` 以只读方式挂入。
宿主目录要允许 uid 10001 写入。

改了环境变量或挂载点后要执行 `up -d` 重建容器，`restart` 不会重读。

### 裸机运行

Linux 用安装脚本完成目录、依赖、口令与 systemd 单元的部署。

```bash
git clone https://github.com/doctormdkzrp/MC-Sync-Server.git
cd MC-Sync-Server
sudo bash scripts/install-server.sh --dry-run
sudo bash scripts/install-server.sh -y --repo-root /srv/mc-sync/repo --port 38080
```

先跑 `--dry-run` 看计划动作。默认落在 `/opt/mc-sync`（程序）、`/etc/mc-sync/config.json`（配置）、`/var/lib/mc-sync`（数据）、`/srv/mc-sync/repo`（文件柜）。
这四个位置分别由 `--prefix`、`--config-dir`、`--data-dir`、`--repo-root` 指定。
脚本注册 systemd 单元 `mc-sync-server`，用 `systemctl start|stop|restart|status mc-sync-server` 控制。
安装结束时打印一次上交令牌与管理台口令。

Windows 用 PowerShell 脚本，默认落在 `C:\mc-sync`，注册同名计划任务或 nssm 服务。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-server.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-server.ps1 -Prefix C:\mc-sync -RepoRoot D:\gtnh-repo -Port 38080
```

`-Mode Task` 为默认，改用 `-Mode Nssm -NssmPath <nssm.exe 路径>` 注册为 Windows 服务。

不用安装脚本时，先让服务端生成配置。`npm run setup` 会写好配置文件、`dirs` 规则、`pack` 段、管理台字段与两个令牌文件。

```bash
npm --prefix packages/server ci
npm --prefix packages/web ci
npm --prefix packages/web run build
cd packages/server
npm run setup -- --config /opt/mc-sync/config.json --repo /srv/mc-sync/repo --data /var/lib/mc-sync --port 38080 --yes
```

选项表：

| 选项 | 作用 |
| --- | --- |
| `--config <路径>` | 配置文件写到哪里，默认 `./config.json` |
| `--repo <路径>` | 仓库根目录，默认 `./repo` |
| `--data <路径>` | 运行数据目录，默认 `./data` |
| `--port <端口>` / `--host <地址>` | 监听端口与地址，默认 `38080` / `0.0.0.0` |
| `--preset <id>` | 目录规则模板：`gtnh` / `forge-modern` / `fabric` / `vanilla-ish` / `minimal` |
| `--pack-name <名字>` / `--mc-version <版本>` | 整合包名与 Minecraft 版本 |
| `--loader <加载器>` | `forge` / `fabric` / `neoforge` / `quilt` / `vanilla` |
| `--mcs` | 同时配置 MCSManager 对接，会再问几项 |
| `--yes` | 全部取默认值，不提问 |
| `--force` | 目标文件已存在时直接覆盖，默认先备份 |

脚本在 `packages/server` 目录下执行，相对路径以该目录为基准，建议直接写绝对路径。
不带 `--yes` 且有终端时是交互式提问。
`admin.web_dist` 留空由服务端推导，参考 [`deploy/config.bare.example.json`](deploy/config.bare.example.json)。

构建并启动：

```bash
npm run build
npm start -- --config /opt/mc-sync/config.json
```

## 首次登录

管理台口令来自 `admin.token_file`。该文件不存在时，服务端首次启动随机生成一个口令。
口令写入数据目录下的 `admin/admin.token`，同时打印到控制台。

`admin.token_file` 与 `admin.token` 都为空时同样走随机生成。
早期版本在未配置口令时默认 `admin`，该默认值已移除。

口令等于仓库的读写权限。不要用明文 HTTP 把它暴露到公网。
对外访问时在前面加 HTTPS 反向代理，并把 `admin.trust_proxy` 设为 `true`。
不设该项时，登录限流只看到代理地址。

登录后可在管理台修改口令，接口是 `POST /api/admin/token`。

## 客户端接入

在客户端启动器的 JVM 参数里加一行。

```
-javaagent:<agent.jar 路径>=<本机配置文件路径>
```

Prism / MultiMC 的落点是实例设置 → 设置 → Java → JVM 参数，勾掉「使用全局参数」。
写完后 `instance.cfg` 里会多出 `OverrideJavaArgs=true` 与一条 `JvmArgs=-javaagent:` 开头的值。

这条接法在游戏 JVM 内完成启动前对齐与退出时上交。agent 挂在游戏 JVM 上，
进游戏前跑一次同步，JVM 退出时由 shutdown hook 上交并集档（按键、地图、存档）。
生命周期跟着游戏进程走，不依赖启动器的预启动命令是否真的被执行。

- agent jar 多机共用；配置 JSON 每台机器一份，因为 `instancePath` 不同。
- 同一台机器切账号不需要换 jar；agent 读启动器当前账号并匹配对应档案。
- 配置文件可以由 agent 的 `init` 命令生成，见下一节。

需要自动更新时，把 agent jar 的路径换成引导壳 `gtnh-sync-bootstrap.jar`，配置文件不动。
引导壳启动时问服务端版本并替换 agent。断网时用本地那份，任何失败都不拦游戏启动。
详见 [`packages/agent-bootstrap/README.md`](packages/agent-bootstrap/README.md)。

### 图形化接入器（Windows + Prism）

管理台登录后访问 `GET /api/agent/setup.cmd`，下载 `mcsync-setup.cmd`，双击打开。
首次运行会复制到 `%LOCALAPPDATA%\MCSync\`，并在桌面、开始菜单创建 `MCSync 同步配置.lnk`。

工具会列出 Prism 实例，一次写好 `PreLaunchCommand` 与 `PostExitCommand`（启动前同步、退出后只上传），
也支持「临时停用同步」「恢复同步」「修复接线」「查看状态」。
游戏目录取 `<实例>\.minecraft`（不存在时用实例目录）；已有 `<实例>\.mcsync\agent-config.json` 时沿用旧布局。
`instance.cfg` 写前备份为 `.bak-mcsync-<时间戳>`，写后回读校验，失败自动恢复。

管理台 Agent 包页为每台机器生成安装脚本，脚本正文由服务端生成，可复制或下载为文件。
下载文件名是 `install-agent.ps1` / `install-agent.sh`。
旧的 `install-agent.ps1` / `install-agent.sh` 脚本目前只落预启动命令这一条路：它下载 agent jar 与配置，再放一个预启动脚本，
并在输出末尾提示去启动器里填预启动命令。它不改 `instance.cfg`，也不会自动加 `-javaagent`。
要走 `-javaagent`，按上面几行手改 JVM 参数。

### agent 命令行

启动器不给改 JVM 参数时，agent 也可以当普通程序调用，挂到启动器的启动前命令里。
这条接法只做对齐，不做上交：`sync` 跑完即退出进程，不注册 shutdown hook，
按键、地图、存档不会传回服务端。需要上交时用上面的 `-javaagent`，或图形化接入器写入的 `PostExitCommand`。

```bash
java -jar gtnh-sync-agent.jar <命令> [选项]
```

| 命令 | 作用 |
| --- | --- |
| `sync` | 执行一次同步后退出，给 Prism / MultiMC 的预启动命令调用 |
| `init` | 生成 agent 配置，不交互 |
| `doctor` | 只做自检：配置、连通性、权限，不改任何文件 |
| `version` | 打印版本号 |

| 选项 | 适用命令 | 作用 |
| --- | --- | --- |
| `--config <路径>` | 全部 | 配置文件，默认 `./agent-config.json` |
| `--dry-run` | `sync` | 只预览，不落盘 |
| `--json` | 全部 | 输出机器可读 JSON |
| `--max-seconds <秒>` | `sync` | 本次同步的时间上限，预启动脚本传 180 |
| `--server-url <url>` | `init` | 服务端地址 |
| `--instance <实例目录>` | `init` | 客户端实例目录 |
| `--token <token>` | `init` | 上交令牌 |
| `--profile <档案>` | `init` | 账号档案名，默认 `default` |
| `--pack <整合包>` | `init` | 整合包名，默认 `GTNH` |
| `--loader <加载器>` | `init` | `forge` / `fabric` / `neoforge` / `vanilla`，默认 `forge` |
| `--force` | `init` | 配置已存在时覆盖 |

退出码：`0` 成功，`1` 有失败项，`2` 配置或参数错误，`3` 服务端不可达。

`sync` 幂等，可反复执行。`doctor` 只读检查，不写实例目录。

## 配置说明

配置文件是 JSON，缺字段走默认值，旧配置可直接沿用。
完整样例见 [`deploy/config.example.json`](deploy/config.example.json)。

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `repo_root` | 必填 | 权威仓库根，含 `mods/`、`config/` 等 |
| `state_file` | `repo_root/state.json` | 版本号状态 |
| `snapshot_dir` | `repo_root` 同级的 `snapshots/` | 每轮上交的归档与清单 |
| `snapshot_keep` | `20` | 归档保留份数，最小 1 |
| `listen.host` / `listen.port` | `0.0.0.0` / `38080` | 绑定地址与端口 |
| `submit_token` / `submit_token_file` | — | 客户端上交令牌，二选一，文件优先 |
| `log_file` | 空 | 请求日志路径，空则不写 |
| `pack` | 空 | 整合包信息：`name`、`mcVersion`、`loader`、`loaderVersion`、`notes` |
| `dirs` | `[]` | 目录规则，见下表 |
| `admin.enabled` | `true` | 管理台开关 |
| `admin.token` / `admin.token_file` | — | 管理台口令，二选一，文件优先 |
| `admin.data_dir` | `state_file` 同级的 `admin/` | 回收站、历史、agent 包 |
| `admin.config_dirs` | `["config"]` | 管理台可在线编辑的目录 |
| `admin.web_dist` | 空 | 前端构建目录，空则由服务端推导 |
| `admin.client_only_mods` | `[]` | 仅客户端的 mod 名，推送到实例时跳过 |
| `admin.login_max_attempts` | `10` | 登录失败次数上限 |
| `admin.login_window_seconds` | `300` | 限流窗口 |
| `admin.session_days` | `30` | 会话有效期 |
| `admin.trust_proxy` | `false` | 反向代理后从 `X-Forwarded-For` 取客户端地址 |
| `mcs.baseUrl` / `mcs.apiKey` | 空 | MCSManager 面板地址与密钥 |
| `mcs.daemonId` / `mcs.instanceUuid` | 空 | 目标实例 |
| `mcs.instanceModsDir` / `mcs.instanceConfigDir` | 空 | 实例的 mod 与配置目录 |
| `mcs.keepFiles` | `[]` | 推送到实例时永不删除的文件名 |

`mcs.instanceModsDir` 与 `mcs.instanceConfigDir` 都为空时，「同步到服务端实例」只报告差异，不改动任何文件。

每条 `dirs` 规则支持以下字段。

| 字段 | 取值 | 含义 |
| --- | --- | --- |
| `path` | 相对路径 | 仓库内路径，不允许 `..` 与绝对路径 |
| `tier` | `authoritative` / `union` | 归属层 |
| `owner` | `both` / `client` / `server` | 谁可编辑，`server` 的并集层拒绝上交 |
| `mode` | `mirror` / `union` / `line-union` | 合并方式 |
| `perAccount` | `true` / `false` | 是否按账号分库 |
| `linePrefix` | 字符串 | `line-union` 的行前缀，例如 `key_` |
| `keyStyle` | `prefix` / `option` | 取键规则：首个 `:` 或 `=`，或只认首个 `=` |
| `exclude` | glob 数组 | 排除项，例如 `**/*.disabled` |
| `syncAdds` / `syncRemoves` | `true` / `false` | 推送到实例时是否允许新增或删除 |
| `topLevelOnly` | `true` / `false` | 只比对顶层文件 |

在管理台「同步规则」页保存的规则整表替换配置文件里的 `dirs` 数组。
点「恢复 config.json 默认」清掉这层覆盖。

### 内置整合包模板

同步规则页可套用模板，一次写入整套规则。模板只提供规则，不检查实际目录内容。

| 模板 | 适用 | 规则概要 |
| --- | --- | --- |
| `gtnh` | GTNH（1.7.10 Forge） | mods、config、scripts、resourcepacks、resources 全服统一；journeymap 与 schematics 每人一份；`options.txt` 按 `key_` 行合并 |
| `forge-modern` | 1.16+ Forge / NeoForge | 增加 defaultconfigs、kubejs、serverconfig |
| `fabric` | Fabric / Quilt | 增加 defaultconfigs、datapacks |
| `vanilla-ish` | 轻改整合包 | 只保留 mods、config、`options.txt` |
| `minimal` | 试跑验证 | 只保留 mods |

### 环境变量

容器部署用环境变量覆盖同名配置字段，环境变量优先于配置文件。
`MCSYNC_WEB_DIST` 例外：配置文件里的 `admin.web_dist` 非空时以配置为准。

| 变量 | 对应配置字段 |
| --- | --- |
| `MCSYNC_CONFIG` | 配置路径，等价于 `--config` |
| `MCSYNC_HOST` / `MCSYNC_PORT` | `listen.host` / `listen.port` |
| `MCSYNC_REPO_ROOT` | `repo_root` |
| `MCSYNC_DATA_DIR` | `admin.data_dir` |
| `MCSYNC_SUBMIT_TOKEN` | `submit_token` |
| `MCSYNC_ADMIN_TOKEN` | `admin.token` |
| `MCSYNC_PACK_NAME` | `pack.name` |
| `MCSYNC_WEB_DIST` | `admin.web_dist`，仅在配置文件里该字段为空时生效 |

编排文件默认不设 `MCSYNC_DATA_DIR`，避免覆盖配置文件里的 `admin.data_dir`。

## 常用操作

| 目标 | 做法 |
| --- | --- |
| 加或换一个 mod | 在 Mods 页上传，标好类型，点「同步到服务端实例」，重启实例 |
| 改配置 | 在 Config 页编辑保存，点「同步到服务端实例」，重启实例 |
| 改同步规则 | 在同步规则页增删条目，或先套模板再保存；立即生效，不需重启 |
| 上传资源包或脚本 | 在其它目录页选目录后上传 |
| 下发新版 agent | 在 Agent 包页上传带版本号的 jar；装了引导壳的客户端下次启动自动更新 |
| 找回被删文件 | 在回收站页恢复；配置改错了用 Config 页的单文件历史 |
| 看客户端版本 | Agent 包页按机器列出主机名、档案、版本、最后上报时间 |
| 让某个配置每人一份 | 在 Config 页把该文件或目录的策略设为「每人一份」 |
| 只合并某个配置项 | 给该文件选「按项合并」，填行前缀与取键方式 |

## 项目结构

```
packages/
├── server/          服务端：同步接口 + 管理台接口 + 前端静态托管
│   └── src/admin/   管理台后端（路由、存储、策略、实例控制、脚本模板）
├── web/             管理台前端（Vue 3 + Vite）
├── agent/           客户端 Java agent
└── agent-bootstrap/ 自更新引导壳
deploy/              Dockerfile、编排文件、systemd 单元、配置样例
docs/                架构、接口、需求、里程碑
scripts/             安装与发布脚本
.github/             CI 与发布工作流
```

## 文档

| 文档 | 内容 |
| --- | --- |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | 数据布局、客户端同步协议、清单与上交语义 |
| [`docs/ADMIN_API.md`](docs/ADMIN_API.md) | 管理台接口：认证、请求、响应、错误码 |
| [`docs/SPEC.md`](docs/SPEC.md) | 需求说明与三种层的规则语义 |
| [`docs/PLAN.md`](docs/PLAN.md) | 里程碑与验证结果 |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | 开发环境、代码结构、提交信息规范 |
| [`SECURITY.md`](SECURITY.md) | 安全边界与漏洞报告方式 |
| [`CHANGELOG.md`](CHANGELOG.md) | 版本变更记录 |

## 开发与测试

```bash
npm --prefix packages/server ci
npm --prefix packages/server test
npm --prefix packages/server run build

npm --prefix packages/web ci
npm --prefix packages/web run type-check
npm --prefix packages/web run build

cd packages/agent && ./gradlew test build
cd packages/agent-bootstrap && ./gradlew test build
```

管理台前端有 Vite 开发服务器，通过代理访问后端。
端口见 [`packages/web/vite.config.ts`](packages/web/vite.config.ts)。

改接口前先改文档。客户端同步协议写在 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)，管理台接口写在 [`docs/ADMIN_API.md`](docs/ADMIN_API.md)。

## 开源协议

以 GPL-3.0 发布，见 [`LICENSE`](LICENSE)。

客户端同步方案来自 [ServerSync](https://github.com/superzanti/ServerSync)（GPL-3.0）。
客户端 agent 沿用该项目的包名与协议形状。GPL-3.0 要求本仓库以同一协议发布，感谢原作者。
