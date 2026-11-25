# WO-04 agent：mods 改启动前阻塞 + 删除失败 fail-closed

## 一、依据

先 `git add` 并把这份需求文档提交进仓库：`docs/需求_客户端agent启动时序改造_v1.0.md`（现在还是未跟踪文件）。

**整份照它实现，只有一处要改**：§2.4「失败处理」的第 1、2 条。本工单以那份文档为准，下面只写差异。

## 二、问题（实测证据，文档里已有）

2026-11-25 22:00 那次启动：

```
22:00:13  游戏进程启动
22:01:21  WARN delete failed for mods/journeymap-1.7.10-5.2.23-fairplay.jar:
          java.nio.file.FileSystemException: ...正由另一进程使用
22:02:09  INFO downloaded mods/journeymap-forge-1.7.10-6.0.8.jar
```

同步跑在 daemon 工作线程里与游戏启动并行，FML 几秒内把 jar 打开，删除失败；agent fail-open 只记 WARN → 旧 jar 留着、新 jar 这一局也不生效 → 同 modid 两份共存 → 下次启动 Forge 报重复 mod。

## 三、与文档的差异（只这一处）

文档原文 §2.4 第 1、2 条：

> 1. 单个文件删除失败：重试 3 次、间隔 200ms；仍失败 → 写 error 级日志…把该路径记进 `pendingDeletes`，**不中断其它文件**。
> 2. `pendingDeletes` 存在…，下一次启动的阻塞阶段**最先处理**它；成功后从列表移除。

改为：

1. 单个文件删除失败：重试 3 次、间隔 200ms；仍失败 → 写 `error` 级日志（完整路径 + 异常原文）→ 记进 `pendingDeletes` → **跳过该路径对应的下载/更新动作**（同一 rel path 不再下载新版）→ 把该路径记进内存里的 `blocked` 列表。其它文件继续处理完。
2. 阻塞阶段结束时：
   - `blocked` 为空 → 按文档 §2.5 打汇总行，进后台线程。
   - `blocked` 非空**且 `modsBlockingFailClosed` 为 true（默认）** → 打一行
     `ERROR mods sync blocked: <path>; exiting with code 3`
     再打一行中文提示
     `[gtnh-sync-agent] mods/<file> 正被其它进程占用，游戏无法安全启动。请关闭游戏、启动器或占用该文件的程序后重试。`
     然后 `System.exit(3)`。
   - `blocked` 非空且 `modsBlockingFailClosed` 为 false → 保持文档原行为（WARN + 下次启动优先处理 pendingDeletes + 照常启动）。

新增配置字段（与文档 §2.6 的两个并列）：

| 字段 | 默认 | 含义 |
|---|---|---|
| `modsBlockingFailClosed` | `true` | 删除失败时是否拦下启动；`false` = 回到文档原行为 |

退出码约定：`0` 正常、`1` 一般错误、`2` 用法错误（沿用现有 CLI 约定）、**`3` = mods 阻塞阶段因删除失败而拦下启动**。写进 `docs/` 与 `packages/agent/README.md` 的退出码表。

## 四、版本与交付

- 版本号两处同步改为 **0.5.0**：`AgentVersion.VERSION`、`build.gradle` 的 `version`。
- `gradlew.bat test` 全绿（当前基线不许减少用例）。
- `gradlew.bat shadowJar` 产出 `build/libs/gtnh-sync-agent.jar`，**不要自己发布到 E3**，产物交给 Hermes（会由 Hermes 归档并在管理台 `POST /api/agent/upload` 发布）。
- `docs/ARCHITECTURE.md` 补「启动时序」一节；`docs/PLAN.md` 打勾。

## 五、验收（文档 §3 的 7 条 + 下面 2 条，全部给日志原文）

8. **fail-closed 生效**：用另一个进程占用一个待删 jar → 启动游戏 → 游戏**不进入**、退出码 3、日志出现 `ERROR mods sync blocked` 与中文提示，且该 mod 的新版**没有被下载**。
9. **开关可回退**：把 `modsBlockingFailClosed` 设为 `false` → 同样场景下游戏正常进入，日志为 WARN + 排队 `pendingDeletes`，下一次启动该文件被删掉。

## 六、明确不做

- 不改清单协议（`protocol` 仍为 2）、不改目录规则、不改 `config` / `resourcepacks` / union 档的同步行为。
- 不让 `config` 或 `resourcepacks` 阻塞。
- 不做运行期实时同步。
- 不在客户端自己判断「要不要删」——唯一真相仍在服务端清单。
