# WO-12 Prism 集成与安装器

## 目标

让同步器接进 Prism Launcher 的「启动前命令」，做到一次安装、以后每次点启动自动执行。提供安装脚本、卸载脚本与可双击运行的包装器。

## 范围

- 新增 `packages/agent/scripts/install-prelaunch.ps1`
- 新增 `packages/agent/scripts/uninstall-prelaunch.ps1`
- 新增 `packages/agent/scripts/mcsync-prelaunch.cmd`（包装器模板）
- `packages/agent/build.gradle`：打包时把 `.cmd` 与默认配置模板放进 jar 的 `assets/` 或随发行包一起输出
- 服务端 `packages/server/src/admin/agentSetup.ts`：一键接入器改为写启动前命令（原来是写 `-javaagent`），保留旧的 agent 写法作为可选

## 行为规格

### 写入位置

`<实例目录>/instance.cfg` 的 `[General]` 段，新增一行：

```
PreLaunchCommand=cmd /c "E:/PrismLauncher/instances/<实例>/.mcsync/mcsync-prelaunch.cmd"
```

硬性要求：

1. 路径一律用正斜杠。Prism 的 INI 解析把 `\X` 当转义，写反斜杠会被重写坏（`E:\Prism...` 变 `E:rism...`）。
2. 行必须落在 `[General]` 段内。不能像旧实现那样追加到文件末尾（末尾是 `[UI]` 段）。
3. 写之前备份 `instance.cfg` 为 `instance.cfg.bak-mcsync-<时间戳>`。
4. 写完回读校验：`[General]` 段内存在该行、文件其它行未丢、原有 `JvmArgs` 与 `OverrideJavaArgs` 完好。校验不通过则恢复备份并以非 0 退出，不许只打印「已更新」。

### 包装器

`mcsync-prelaunch.cmd` 内部：

```
@echo off
java -jar "%~dp0..\gtnh-sync-agent.jar" sync --upload-pending --instance "%~dp0..\.." %*
exit /b %ERRORLEVEL%
```

说明：

- `%~dp0` 是 `.cmd` 所在目录（`<实例>/.mcsync/`），`..` 是实例目录。
- `--upload-pending` 每次启动先传上次的个人数据。
- `%*` 透传参数，便于手工加 `--no-gui` 或 `--dry-run` 排查。
- 不使用 `start`，保持同步执行，Prism 等待它结束。

### 与现有 agent 的关系

安装器提供两种模式：

| 模式 | 行为 |
|---|---|
| `-Mode prelaunch`（默认，本期新装） | 写 `PreLaunchCommand`；若已有 `-javaagent` 指向 agent jar，提示可保留（退出时上传仍在） |
| `-Mode javaagent`（旧） | 保持现有行为，写 `JvmArgs` 的 `-javaagent` |

两种模式都不删旧的配置，只增。

### 卸载

删除 `PreLaunchCommand` 行、还原 `.bak-mcsync-*` 中最新的备份，保留日志与状态文件。

## 验收

不碰真实例，用假夹具：

1. 造 `APPDATA\PrismLauncher\prismlauncher.cfg` 指向假 instances 目录，假实例的 `instance.cfg` 含 `[General]` 与 `[UI]` 两段，`JvmArgs=-Xmx6G -XX:+UseG1GC`。
2. 跑 `install-prelaunch.ps1 -Instance <假实例>`，回读 `instance.cfg`：`PreLaunchCommand` 在 `[General]` 段内、正斜杠、原 `JvmArgs` 保留、`.bak` 已生成。
3. 对同一个假实例再跑一次：不产生重复行，`.bak` 不覆盖第一个。
4. 把 `[General]` 段整个删掉再跑：应重建 `[General]` 段并把行放进去，不许放到 `[UI]` 段。
5. 跑 `uninstall-prelaunch.ps1`：`PreLaunchCommand` 消失，`JvmArgs` 与其它行不变。
6. `.cmd` 在实例目录下双击：能启动 java 并把输出留在窗口（用 `--dry-run` 验证，不真同步）。

## 证据

脚本源码、6 条验收的回读片段（`Select-String PreLaunchCommand instance.cfg` 的输出，含所在段）、`.bak` 文件列表。
