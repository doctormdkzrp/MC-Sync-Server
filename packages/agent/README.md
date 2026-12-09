# mc-sync-agent（客户端）

挂在 Minecraft JVM 上的 javaagent，同时也是命令行工具：进游戏前照服务端清单对齐本地文件，
退出时把并集档（按键 / 地图 / 存档）上交。两种用法共用同一份同步实现。

## 依赖

- JDK 17（编译与运行）
- 不需要装 Gradle：仓库自带 wrapper

## 构建

```powershell
cd packages/agent
.\gradlew.bat test      # 只跑单测
.\gradlew.bat build     # 产出 build\libs\gtnh-sync-agent.jar（含单测）
```

在 Linux/macOS 上用 `./gradlew`。`build.gradle` 已把源码编码固定为 UTF-8（Windows 中文版
javac 默认按 GBK 读文件，中文注释会报「不可映射字符」）。

## 用法一：javaagent（推荐）

```
-javaagent:<agent jar 路径>=<本机配置 json 路径>
```

例如：

```
-javaagent:I:/gtnh-sync/gtnh-sync-agent.jar=I:/gtnh-sync/gtnh-sync-agent.json
```

在 Prism / MultiMC 里改的是实例设置 → 设置 → Java → JVM 参数（勾掉「使用全局参数」），
把这一行加进去。写完 `instance.cfg` 里会出现 `OverrideJavaArgs=true` 与一条
`JvmArgs=-javaagent:` 开头的值。启动器会把这行原样交给游戏 JVM，agent 随游戏一起加载、随游戏一起退出。

这条路径**绝不抛异常**：同步出任何问题只写日志，不会让 agent 自己崩掉把游戏带下去。

唯一的例外是 mods 目录的删除失败（0.5.0 起）：旧版本 jar 删不掉说明它正被游戏或启动器
占用，这时候带着两份 mod 进游戏会直接崩，所以默认**拦下启动**（fail-closed）。规则是：

- 只有 `mods` 这一个目录会阻塞启动，`config` / `resourcepacks` / 存档等全部照旧放后台；
- 删除失败重试 3 次（间隔 200 ms）仍不行 → 记 `pendingDeletes`，**整段 mods 下载都不做**
  （下下来的新版会和删不掉的旧 jar 并排放着，又变回两份 jar），打一行
  `ERROR mods sync blocked: ...; exiting with code 3` 和一句中文提示，退出码 `3`；
- 不想被拦就把 `modsBlockingFailClosed` 设成 `false`，退回老行为（WARN + 排队，下次启动再删，
  本次仍会正常下载，被阻塞的那个 rel path 会被单独跳过）；
- 服务端取不到清单、超时、其它目录出问题这些情况**都不拦**，只写日志。

它是唯一同时具备「进游戏前对齐」与「退出时上交」的接法：

- 进游戏前先在当前线程把 mods 对齐（默认最多 `modsBlockingSeconds` = 300 秒），
  剩下的目录交给守护线程跑，`maxSeconds` 到点就收尾，不拖慢启动；
- JVM 退出时注册的 shutdown hook 把并集档（按键 / 地图 / 存档）上交，这是
  `Submitter` 唯一的调用点；
- 生命周期跟着游戏进程走，启动器怎么起进程都不影响。

其它要点：

- jar 可以多机共用（跟着发布包走）；
- **配置 json 每台机器各自一份**（`instancePath` 不同）；
- **`stateFile` 默认 `state.json`，按实例目录解析**——一台机器上两个实例不会互相污染状态。
  要放别处就填绝对路径。删不掉的 mod 文件路径也存在这里（`pendingDeletes`），下次启动最先重试。
- 多账号不用换 jar：agent 按 stdin `--username` → 启动器 accounts.json 的当前档 → `defaultProfile` 三路认账号。

## 用法二：命令行（接不上 JVM 参数时用）

启动器不给改 JVM 参数时，把 agent 当普通程序挂到启动器的「预启动命令」里。
管理台 Agent 包页生成的 `prelaunch.cmd` / `prelaunch.sh` 就是这种接法。

```powershell
java -jar gtnh-sync-agent.jar sync   --config .\agent-config.json --max-seconds 180
java -jar gtnh-sync-agent.jar init   --server-url http://HOST:PORT --instance "D:\instances\GTNH" --token XXX
java -jar gtnh-sync-agent.jar init   --server-url http://HOST:PORT --instance "D:\instances\Pack" --token XXX --pack MyPack --loader fabric
java -jar gtnh-sync-agent.jar doctor --config .\agent-config.json
java -jar gtnh-sync-agent.jar version
```

| 命令 | 作用 |
| --- | --- |
| `sync` | 同步一次就退出。幂等，可重复调用；受 `--max-seconds` 约束 |
| `init` | 不交互生成配置；已存在则拒绝覆盖，加 `--force` 才覆盖 |
| `doctor` | 只做自检（配置 / 连通性 / 权限），**不改任何文件** |
| `version` | 打印版本号 |

公共选项：`--config <路径>`（默认 `./agent-config.json`）、`--dry-run`、`--json`。
`init` 另支持 `--force`、`--loader forge|fabric|neoforge|vanilla`（默认 `forge`），
加载器只决定生成的默认忽略 / 保留清单，生成后仍可手改。

`sync` 另支持 `--instance <目录>`（覆盖配置里的 `instancePath`）、`--log-file <路径>`、
`--summary-file <路径>`、`--no-gui`。不给路径时写实例目录下的
`.mcsync/logs/sync-<时间戳>.log`（保留最近 30 份）与 `.mcsync/last-sync.txt`（每次覆盖）。
摘要内容形如：

```
2026-12-09 19:32  同步到版本 141，用时 2.1 秒
mods      删除 1 个，新增 1 个
          - gtit-v1.8.59-master.3.jar
          + gtit-v2.1.41-port-v2-1-41.4.jar
config    覆盖 2 个文件，改写 2 个配置项
          AppliedEnergistics2.cfg  UsageMultiplier 1.0 -> 0.5
客户端mod  无变化
个人数据  上传 3 个
```

退出码：

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功（无变化也走这条） |
| `1` | 有失败项 |
| `2` | 配置或参数错误（含「没有实例目录」「实例目录不存在」） |
| `3` | javaagent 用法：mods 阻塞阶段因删除失败而拦下启动<br>命令行 `sync`：mods 里的旧文件删不掉 |
| `4` | 命令行 `sync`：连不上服务端 / 拉不到清单 |
| `5` | 命令行 `sync`：下载失败或 sha256 校验不过 |
| `6` | 命令行 `sync`：服务端版本低于本机已同步版本（服务端回滚了） |

`sync` 不会走 mods 阻塞阶段，所以它的 `3` 与 javaagent 的 `3` 数字相同、含义不同：
两边都是「带着删不掉的 mod 进游戏会崩」，只是发现时机不一样。`4`/`5` 是「这次没同步成功，
但游戏本身能开」，交给调用方决定继续还是退出；`6` 则是服务端回滚，只能人工看。

这条接法的边界：

- **只对齐，不上交。** CLI 的 `sync` 跑完即退出进程，不注册 shutdown hook，
  所以按键 / 地图 / 存档不会传回服务端。需要上交就得用 javaagent。
- 依赖启动器真的去执行预启动命令。启动器跳过、超时（`--max-seconds`）或崩溃时不报错，
  只往日志写一行。
- 需要自己找到 java：预启动脚本按 `java-path.txt` → `PATH` → `JAVA_HOME` 三级回落，
  可能命中系统里另一个版本的 Java。

> 文件名保持 `gtnh-sync-agent.jar`（沿用旧名，客户端 `-javaagent:` 一行不用改）。
> 包名 `com.superzanti.serversync.agent` 沿用上游 ServerSync 命名，见仓库根 README 的致谢。

## 自更新（可选，见 packages/agent-bootstrap）

不想每次换新版都手动发 jar 的话，用 `gtnh-sync-bootstrap.jar` 当 `-javaagent:` 的目标：
它每次开机先问服务端有没有新版，有就自动拉下来，再用拉到的 agent 跑同步；断网就用上一次那份。

## 配置字段

先用 `init` 生成，再按需改。字段含义见 `example-agent-config.json`，关键项：
`serverUrl`、`submitToken`、`instancePath`、`defaultProfile`、`stateFile`、`logFile`。
目录规则（哪些目录归服务端、哪些是并集）来自服务端清单，本地不用重复配。

`pack` 是整合包标识（默认 `GTNH`），会随请求头发给服务端，用于按包区分。

mods 阻塞阶段相关（0.5.0 起，见上文的 fail-closed 说明）：

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `modsBlocking` | `true` | 是否在进游戏前阻塞对齐 `mods`。`false` = 全部放后台，行为与 0.4.x 一致 |
| `modsBlockingSeconds` | `300` | 阻塞阶段的时间上限，到点打 WARN 把没做完的交给后台。`0` = 不阻塞 |
| `modsBlockingFailClosed` | `true` | 删除失败时是否拦下启动。`false` = WARN + 排队 `pendingDeletes`，本次照常启动 |

## 安全边界

- 服务端给的相对路径先过 `SafePaths.resolveWithin`，绝对路径、`..` 越界一律拒绝；
- 删除前额外做真实路径校验（`toRealPath` + 大小写不敏感比较）；
- **Windows junction / 符号链接目录整个跳过**：不扫描、不比较、更不会当「多余文件」删掉。
  把 `journeymap`、`saves` 做成 junction 放到别的盘是常见玩法，不能因为同步把它们清空。

日志按 5 MB 轮转，保留 3 份。
