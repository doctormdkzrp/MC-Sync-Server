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

这条路径**绝不抛异常、绝不阻止游戏启动**（fail-open）：同步出任何问题只写日志，
游戏照常进。

它是唯一同时具备「进游戏前对齐」与「退出时上交」的接法：

- 进游戏前在守护线程里跑一次同步，`maxSeconds` 到点就收尾，不拖慢启动；
- JVM 退出时注册的 shutdown hook 把并集档（按键 / 地图 / 存档）上交，这是
  `Submitter` 唯一的调用点；
- 生命周期跟着游戏进程走，启动器怎么起进程都不影响。

其它要点：

- jar 可以多机共用（跟着发布包走）；
- **配置 json 每台机器各自一份**（`instancePath` 不同）；
- **`stateFile` 默认 `state.json`，按实例目录解析**——一台机器上两个实例不会互相污染状态。
  要放别处就填绝对路径。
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

退出码：`0` 成功 / `1` 有失败项 / `2` 配置或参数错误 / `3` 服务端不可达。
prelaunch 脚本里务必写成「不管退出码都继续启动」，别让同步失败挡住游戏。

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

## 安全边界

- 服务端给的相对路径先过 `SafePaths.resolveWithin`，绝对路径、`..` 越界一律拒绝；
- 删除前额外做真实路径校验（`toRealPath` + 大小写不敏感比较）；
- **Windows junction / 符号链接目录整个跳过**：不扫描、不比较、更不会当「多余文件」删掉。
  把 `journeymap`、`saves` 做成 junction 放到别的盘是常见玩法，不能因为同步把它们清空。

日志按 5 MB 轮转，保留 3 份。
