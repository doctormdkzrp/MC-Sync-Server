# WO-08 sync 子命令作为启动前入口

## 目标

让 `java -jar gtnh-sync-agent.jar sync` 成为「游戏启动前的一次性同步」，由 Prism 启动前命令调用。完成 mods 同步、写日志与摘要、返回可判读的退出码。不注册 shutdown hook，不上传。

现状：`cli/Main.java` 的 `sync` 已经复用 `SyncAgent#runSyncOnce`，但没有日志文件、没有摘要、退出码只有 `SyncResult` 的几个笼统值，也没有 `--instance` 参数。

## 范围

- `packages/agent/src/main/java/com/superzanti/serversync/agent/cli/CliArgs.java`：新增参数 `--instance <目录>`、`--log-file <路径>`、`--summary-file <路径>`、`--no-gui`
- `packages/agent/src/main/java/com/superzanti/serversync/agent/cli/Main.java`：sync 分支接线
- 新增 `packages/agent/src/main/java/com/superzanti/serversync/agent/SyncReport.java`：收集本次同步的结构化结果（新增/删除/覆盖的文件、config 键级变更、上传数、耗时、失败分类）
- 新增 `packages/agent/src/main/java/com/superzanti/serversync/agent/RunLogger.java`：写日志文件与摘要文件
- `SyncResult`：补充退出码常量
- 新增单测：`SyncReportTest`、`RunLoggerTest`、`CliSyncExitCodeTest`

## 行为规格

### 参数

| 参数 | 含义 | 缺省 |
|---|---|---|
| `--instance <目录>` | 实例的 `.minecraft` 目录 | 配置文件里的 `instancePath`；两者都没有时返回 2 |
| `--log-file <路径>` | 指定日志文件 | `<实例>/.mcsync/logs/sync-<yyyyMMdd-HHmmss>.log` |
| `--summary-file <路径>` | 指定摘要文件 | `<实例>/.mcsync/last-sync.txt` |
| `--no-gui` | 不弹窗，失败只写 stderr | 否 |

### 日志

- 目录不存在时创建。
- 每行格式：`<级别>  <消息>`，级别取 INFO / WARN / ERROR。
- 编码 UTF-8，无 BOM，换行 `\r\n`（Windows 记事本可直接看）。
- 保留最近 30 份，按文件名时间戳排序，超出的删除最旧。
- 内容必须包含：清单版本、mods 新增/删除/覆盖数量与文件名（每行一个）、config 覆盖的文件与键级变更、乙类上传数、失败项。

config 键级变更写成两行：

```
INFO  覆盖 config/AppliedEnergistics2/AppliedEnergistics2.cfg
INFO    UsageMultiplier: 1.0 -> 0.5
```

### 摘要

覆盖写入。格式固定，字段缺失时写「无变化」：

```
2026-12-09 19:32  同步到版本 141，用时 2.1 秒
mods      删除 1 个，新增 1 个
           - gtit-v1.8.59-master.3.jar
           + gtit-v2.1.41-port-v2-1-41.4.jar
config    覆盖 2 个文件，改写 2 个配置项
           AppliedEnergistics2.cfg  UsageMultiplier 1.0 -> 0.5
           StorageDrawers.cfg  baseStorage 1024 -> 8192
客户端mod  无变化
个人数据  上传 3 个
```

### 退出码

| 码 | 含义 | 是否允许继续启动 |
|---|---|---|
| 0 | 成功，或无变化 | 是 |
| 2 | 配置错误（实例目录不存在、配置读不了） | 否 |
| 3 | mods 删除失败（文件被占用） | 否 |
| 4 | 连接失败（拉不到清单） | 是，调用方给选择 |
| 5 | 下载或哈希校验失败 | 是，调用方给选择 |
| 6 | 服务端版本低于本机已同步版本 | 否 |

`SyncResult` 现有常量保持不变，新增的码用新常量表达，并在 `Main` 的 sync 分支映射。

## 验收

1. `gradle test` 全绿，用例数不少于动工前基线。
2. 用本地夹具库（`repo` + `inst` 两份真拷贝，见 WO-12 的夹具说明）跑：
   - `java -jar build/libs/gtnh-sync-agent-*.jar sync --instance <inst> --no-gui`
   - 退出码 0，生成日志与摘要，摘要里出现 `同步到版本 N`。
3. 删掉夹具里一个新的 jar 再跑一次，摘要出现 `删除 1 个` 与文件名，退出码 0。
4. 把夹具里的某个 jar 设为只读并占住句柄，再跑，退出码 3，日志里有 `无法删除`。
5. 把 serverUrl 指到不存在的端口再跑，退出码 4，日志里有 `无法连接`。
6. 连跑两次不改任何东西，第二次耗时小于 2 秒且摘要写「无变化」。

## 证据

交付时附：改动文件清单、新增测试名、`gradle test` 最后 20 行、上面 5 条验收的实际退出码与摘要内容。
