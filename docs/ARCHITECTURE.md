# 架构与接口契约

改这里等于改协议。客户端与服务端要一起改，并重跑测试。

## 一、整体结构

一个 Node 进程提供两类接口。

1. 客户端同步接口：发清单、按清单取文件、接收上交（协议 2）。
2. 管理台接口与页面：`/api/*` 加 Vue 3 构建产物。

前端产物由同一进程静态托管，服务地址即管理台地址。

服务端持有唯一权威副本。客户端按清单对齐自己的实例目录，只上交 `union` 层的个人数据。

## 二、数据布局

```
repo_root/                             权威库
├── mods/  config/  resourcepacks/ …    authoritative 规则原样存放
├── profiles/<档案>/
│   ├── journeymap/                     union 规则，按档案分开
│   ├── config/a/b                     union 规则保留目录层级
│   └── options.key.txt                line-union 抽出的按键行
└── state.json                         版本号 + 内容指纹

snapshots/                             每轮上交的 tar.gz 与同名 manifest.json，保留 snapshot_keep 份
<data_dir>/                            回收站、版本历史、agent 包、meta.json
```

`data_dir` 默认落在 `state_file` 同级的 `admin/` 目录。回收站与历史不进客户端清单，客户端只看到当前最新版本。

### 三种 tier

| tier | 谁能改 | 客户端 | 说明 |
| --- | --- | --- | --- |
| `authoritative` | 管理台或人 | 只下载 | 上交会被拒，原因 `not-union-tier` |
| `union` | 客户端 | 下载并上交 | 服务端按档案存多份 |
| `line-union` | 客户端 | 下载并上交 | 单文件规则，按行键合并 |

`owner=server` 的 `union` 规则不接收上交：内容由服务端统一下发，客户端只读。

`perAccount` 关闭时，`union` 规则直接用原路径，所有账号共用一份。

`line-union` 只对单个文件生效，规则 `path` 必须是文件路径。落点由 `lineUnionRepoPath()` 计算：顶层文件写 `profiles/<档案>/<文件名>.key.txt`，嵌套文件保留目录写 `profiles/<档案>/<目录>/<文件名>.key.txt`。

### 版本号与内容指纹

版本号只有一个自增出口 `bumpVersion(reason)`：管理台上传/删除/改配置/改规则、客户端上交、回收站恢复、历史回滚、收进库，全部走它。每发一次号就做三件事：把状态写进 `state.json`、重算内容指纹、**清掉清单缓存**。第三件不能漏——缓存留着就会出现「管理台提示成功（版本 6）、`/health` 也说 6，而 `/manifest` 还停在 5 且里面没有刚改的文件」，客户端看到版本号没变就不下载。

```json
{"version": 25, "generated": "2026-11-26 00:16:31", "fingerprint": "9f2c…", "fingerprintAt": "2026-11-26 00:16:31"}
```

指纹 = 每条生效规则覆盖的文件（`perAccount` 与 `line-union` 除外，那是客户端个人数据）的「`相对路径:大小:mtime`」排序后取 sha256，只读元数据不读内容——1.7 万文件量级要在毫秒级算完。粒度是 `mtime` 毫秒 + 字节数，够灵敏，防的是「改了库但版本号没动」，不是防篡改。

服务启动时用指纹和 `state.json` 里记的比一次：

| 情况 | 结果 |
| --- | --- |
| 没有 `fingerprint`（老版本留下的 `state.json`） | 只把基线补写进去，版本号不动 |
| 一致 | 什么都不做 |
| 不一致 | 自动 `bumpVersion("drift")`，并在 `GET /api/system` 的 `driftWarning` 里挂一条记录，管理台首页显示红条 |

外部改库（直接拷文件、`git checkout`、手工编辑）就是第三种情况，这是 2026-11-25 那次「字节数没变、版本号没变、客户端永远同步不过去」的兜底。

### 取键规则

`line-union` 先跳过行首空白与 BOM，再按键取行。

| `keyStyle` | 取键位置 | 适用 |
| --- | --- | --- |
| `prefix` | `:` 与 `=` 中靠前的那个 | Minecraft `options.txt` 的 `key_` 行 |
| `option` | 第一个 `=`，没有则第一个 `:` | Forge 配置的 `B:名=值` |

`linePrefix` 非空时，行必须以它开头才参与合并。`keyStyle=option` 的 `linePrefix` 可以为空。

服务端 `keyOf()` 与 agent 侧 `OptionsKeyMerger.keyName()` 使用同一套规则，改一处必须同步改另一处。

### 策略覆盖

`authoritative` 且 `mode=mirror` 且 `perAccount=false` 的规则，可在管理台给它的下层文件或目录单独设策略。三个取值：全服统一（默认）、每人一份、按项合并。

生效时，父规则自动把被覆盖的下层加进 `exclude`：文件用原路径，目录用 `<path>/**`。每个覆盖项生成一条独立的 `union` 规则，`perAccount=true`。

约束：顶层目录本身不能设策略，只能设在它下面；同一分支不许嵌套两层策略。

## 三、客户端同步接口（协议 2）

| 方法 | 路径 | 认证 | 说明 |
| --- | --- | --- | --- |
| GET | `/health` | 无 | `{"ok":true,"version":N}` |
| GET | `/manifest?profile=<档案>&refresh=1` | 无 | 清单 JSON，带缓存，`refresh` 强制重扫 |
| GET | `/f/<path>` | 无 | 仓库内该相对路径的原始字节，仅限清单里出现过的路径 |
| POST | `/submit?profile=<档案>` | `X-Sync-Token` | 上交 tar.gz |
| GET | `/agent/version` | 无 | `{version,sha256,size,uploadedAt,url,prelaunch}` |
| GET | `/agent/latest.jar` | 无 | 最新 agent 包字节，供引导壳自更新 |

`/f/` 只服务清单里出现过的路径，其余返回 404，不暴露路径是否存在。

### 清单结构

```jsonc
{
  "protocol": 2,
  "version": 7,
  "profile": "Fgod",
  "generated": "2026-11-14T00:00:00Z",
  "dirs": [
    { "path": "mods", "repoPath": "mods", "localPath": "mods",
      "tier": "authoritative", "owner": "both", "mode": "mirror" },
    { "path": "journeymap", "repoPath": "profiles/Fgod/journeymap", "localPath": "journeymap",
      "tier": "union", "owner": "client", "mode": "union", "perAccount": true },
    { "path": "options.txt", "repoPath": "profiles/Fgod/options.key.txt", "localPath": "options.txt",
      "tier": "union", "owner": "client", "mode": "line-union", "linePrefix": "key_", "perAccount": true }
  ],
  "files": [
    { "path": "mods/AAA-1.0.jar", "dir": "mods", "localPath": "mods/AAA-1.0.jar",
      "size": 123, "sha256": "…", "tier": "authoritative", "owner": "both" }
  ],
  "pack": { "name": "GTNH 2.9.0", "mcVersion": "1.7.10", "loader": "forge" },
  "serverVersion": "0.4.0"
}
```

`path` 是仓库内路径，客户端下载用。`localPath` 是客户端实例内相对路径，落盘用。`pack` 与 `serverVersion` 是 v0.4 新增的可选字段，旧 agent 忽略也不影响同步。

### 上交语义

tar.gz 成员按客户端实例内相对路径命名，服务端按 `union` 规则映射到仓库路径。

| 情况 | 结果 |
| --- | --- |
| 落在 `union` 规则下 | 写入对应仓库路径，记入 `accepted` |
| 落在 `authoritative` 规则下或不在任何规则下 | 拒绝，原因 `not-union-tier` |
| 路径含 `..` | 拒绝，原因 `parent-traversal` |
| 绝对路径或带盘符 | 拒绝，原因 `absolute-path` |
| 路径含 NUL 或为空 | 拒绝，原因 `invalid-path` |
| 解析后越出 `repo_root` | 拒绝，原因 `unsafe-path` |
| `line-union` 成员无有效键行 | 拒绝，原因 `no-key-lines` |

`line-union` 成员按键合并：服务端已有内容里同键的行被替换，新键追加，其余行保留。

上交成功后版本号加 1，落一份快照，清清单缓存。请求体上限 1 GiB，解压后上限 4 GiB。

### 客户端上报

agent 拉清单时带以下请求头，管理台据此显示客户端状态。

```
x-agent-version: 0.4.0
x-agent-machine: DESKTOP-ABC
x-agent-platform: win32
x-agent-pack: GTNH 2.9.0
```

旧版的 `x-agent-version` 与 `?machine=` 查询参数仍然识别。

### 客户端启动时序

agent 以 `-javaagent:` 挂在游戏 JVM 上，`premain` 在游戏主类加载前执行。0.5.0 起时序如下：

| 阶段 | 线程 | 处理内容 | 失败时 |
| --- | --- | --- | --- |
| 1. 读配置 | 当前线程 | 找 `gtnh-sync-agent.json`、建日志、接管 stdin 回放 | 配置缺失/非法：写一行 WARN，返回，不拦启动 |
| 2. 取清单 | 当前线程 | 解析 profile（stdin `--username` → 启动器 accounts.json → `defaultProfile`），GET `/manifest` | 取不到：WARN 一行直接返回，不重试、不阻塞 |
| 3. mods 阻塞阶段 | 当前线程 | 只处理 `path == "mods"` 的 authoritative + mirror 规则：先全部 DELETE，再 DOWNLOAD/UPDATE；顺带重试上次遗留的 `pendingDeletes` | 见下「fail-closed」 |
| 4. 汇总 | 当前线程 | 打一行 `mods sync (blocking) done: …`，写状态文件 | — |
| 5. 其余目录 | 守护线程 | 现有 `sync()` 逻辑：config、resourcepacks、scripts、journeymap、schematics、options.txt、union 档 | 只写日志，不拦启动 |
| 6. 退出上交 | shutdown hook | union 档按键/地图/存档打包 `POST /submit` | 只写日志 |

阻塞阶段单独限时：`modsBlockingSeconds`（默认 300，`0` = 不阻塞）。到点打 WARN
`mods sync (blocking) timeout after Ns: … handing over to background`，把没做完的动作交给阶段 5。

排序的理由：同一轮里删除必须早于下载。旧版 jar 没删掉就下新版，会出现新旧两份同名 mod
同时存在，游戏加载时直接崩。

#### fail-closed（`modsBlockingFailClosed`，默认 `true`）

mods 阶段删除单个文件失败时，重试 3 次、间隔 200 ms。仍然失败说明文件被游戏/启动器占用：

| 开关 | 行为 |
| --- | --- |
| `true`（默认） | 打 `ERROR mods sync blocked: <path>; exiting with code 3` 与一句中文提示，退出码 `3`，**游戏不启动**；该路径进 `pendingDeletes`，且 **本轮 mods 的下载整段跳过**——一场跑不到底的启动没必要再往 `mods` 里放新 jar，放进去只会和删不掉的旧 jar 并排，正好凑回两份 jar |
| `false` | 打 WARN，路径排队进 `pendingDeletes`，本次照常启动（0.4.x 行为）；被阻塞的那几个 rel path 仍由 `SyncRunner` 单独跳过下载 |

`pendingDeletes` 存在 `stateFile`（默认实例目录下 `state.json`）里，下次启动的阻塞阶段最先重试，
删成功就从列表里摘掉。

退出码 `3` 在两种用法下含义不同：javaagent 的 mods 阻塞阶段 = 拦下启动；命令行 `sync` 不进阻塞阶段，
仍然表示服务端不可达。`0` 成功、`1` 有失败项、`2` 配置或参数错误两者一致。

### 客户端上传时机（0.6.2 起）

个人数据的两个上传时机：

- **退出游戏后立即上传**：Prism 实例的 `PostExitCommand` 调 `mcsync-postexit.cmd` →
  `sync --upload-only --no-gui`。只做 `prepare()` + `PendingUploads.run()`，不下载、不删除、不合并，
  不改 `state.version` / `alignedAt` / `profile`；上传结果写 `.mcsync/last-upload.txt`。
  缺少 jar/配置或上传失败都不影响游戏（命令在游戏退出后执行）。
- **下次启动兜底**：`mcsync-prelaunch.cmd` → `sync --upload-pending`，按 mtime 补传上次没传成功的
  个人数据，然后继续正常同步。退出后已传成功的文件，启动时自然无待上传。

`--upload-only` 退出码：`0` 上传成功或无待上传；`2` 配置/参数错；`4` 连不上服务端；
`5` 上传请求失败（`failed > 0 && uploaded == 0`）。

### 接入器（0.6.2 起）

- `GET /api/agent/setup.cmd`（需管理台登录）生成内嵌服务地址与提交令牌的纯 ASCII `mcsync-setup.cmd`；
  `GET /api/agent/setup.ps1`（公开）是主体脚本。首次运行把两者放到 `%LOCALAPPDATA%\MCSync\`，
  并在桌面、开始菜单创建指向固定目录的 `MCSync 同步配置.lnk`（已存在不覆盖，工具内可重建）。
- 实例目录是 `instance.cfg` 所在目录。游戏目录取 `<实例>\.minecraft`（不存在则用实例本身）；
  若 `<实例>\.mcsync\agent-config.json` 已存在，按旧布局直接用实例目录，不在 `.minecraft` 下新建第二份。
  agent 目录为 `<游戏目录>\.mcsync`，jar 放 `<游戏目录>\gtnh-sync-agent.jar`（启动前/退出后包装器从 `%~dp0..` 找它）。
- 安装/修复只改 `instance.cfg` 的 `[General]` 三行：`OverrideCommands=true`、两条命令指向
  `<游戏目录>\.mcsync\mcsync-prelaunch.cmd` / `mcsync-postexit.cmd`；写前备份 `.bak-mcsync-<时间戳>`，
  写后按段回读校验，失败恢复备份并以非 0 退出。已有 `agent-config.json` 不覆盖。
- 临时停用删除 `[General]` 的两条命令，保留 `OverrideCommands`、jar、配置与其它行；写
  `.mcsync\mcsync-disabled.json`（`disabledAt`、`instanceCfg`、`backup`、`preLaunchCommand`、`postExitCommand`）。
  恢复按标记把原两行逐字写回并校验，成功后删标记。

阻塞范围只有 `mods`。其它目录出任何问题都不阻止游戏启动——这是刻意的：只有 mods 不一致会必然崩档，
其余最多是配置/资源包没对齐。

## 四、管理台

认证用 cookie `mcsync_admin`，值为口令的 HMAC。除 `/api/login` 与 `/api/session` 外，所有 `/api/*` 都要带。

接口清单以 [`ADMIN_API.md`](ADMIN_API.md) 为准。约定如下：

- 出错统一返回 `{"error":"…"}`。
- 状态码：400 参数错或路径越界，401 未登录，404 找不到，409 冲突，429 登录尝试过多，500 服务端内部错误。
- 500 不返回堆栈。

## 五、服务端实例联动

「同步到 MC 服务端」把权威库推到已运行的 MC 服务端实例目录。

| 内容 | 行为 |
| --- | --- |
| mods | 按类型跳过 `client` 的 mod；目标是平铺目录，默认只比顶层 |
| config | 只覆盖两端同名的文件，不新增也不删除服务端专有文件 |
| 删除 | 目标目录里多余的文件先备份再删，`keepFiles` 白名单里的不删 |
| 覆盖 | 覆盖前备份到 `data_dir/mcs-backup/` |

界面先给差异清单（`adds`、`updates`、`removes`、`unchanged`，外加 `configSkippedAdds` 与 `configSkippedRemoves`），确认后才执行。

`instanceModsDir` 与 `instanceConfigDir` 都为空时视为未配置，接口返回 `configured:false`，只报差异不动手。

重启走 MCSManager 面板 API：`apikey` 放 URL 查询参数，必带 `X-Requested-With: XMLHttpRequest` 与 `Content-Type: application/json; charset=utf-8`，只认 `data.status === 200`。失败时 `data.data` 是中文错误串，不能当成功。

## 六、配置

配置文件是 JSON，缺字段走默认值。字段表见 [README 配置说明](../README.md#配置说明)，样例见 [`deploy/config.example.json`](../deploy/config.example.json)。

生效的目录规则取 `config.json` 的 `dirs`。若 `data_dir/meta.json` 里有 `dirRules`，整体替换前者。管理台「同步规则」页写的就是 `dirRules`，清空后回到配置文件里的规则。

环境变量覆盖在配置文件之后应用，优先级更高。

## 七、部署

镜像多阶段构建，运行层为 `node:20-bookworm-slim`，非 root（uid 10001），`HEALTHCHECK` 打 `/health`。

容器内目录约定：

| 路径 | 内容 |
| --- | --- |
| `/config` | `config.json`、两个令牌文件，只读挂载 |
| `/data` | 状态、快照、回收站、历史、agent 包 |
| `/repo` | 权威库 |
| `/mcs-instance` | MCSManager 实例目录 |
| `/app/dist` | 服务端编译产物 |
| `/app/web` | 管理台前端产物 |

`MCSYNC_CONFIG` 指定配置文件路径。前端目录按 `admin.web_dist` → `MCSYNC_WEB_DIST` → 自动推导的顺序查找，自动推导兼容源码布局与容器布局。

裸机部署有两条路。`scripts/install-server.sh`（Linux）与 `scripts/install-server.ps1`（Windows）负责目录、依赖、令牌、服务注册；`packages/server/src/cli/setup.ts`（`npm run setup`）只负责生成配置文件，可在已有目录结构的环境里单独使用。

systemd 单元见 [`deploy/mc-sync-server.service`](../deploy/mc-sync-server.service)。
