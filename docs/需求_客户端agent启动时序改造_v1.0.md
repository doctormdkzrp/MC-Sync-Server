# 需求：客户端 agent 启动时序改造（mods 改为启动前同步阻塞）

版本 V1.0 ｜ 2026-11-25 ｜ 需求方：张汝沛 ｜ 实现方：DSH ｜ 验收方：Hermes

## 一、要解决的问题（实测证据）

2026-11-25 22:00 这一次启动，客户端 `mods` 目录里同时躺着两份旅行地图：

```
22:00:13  游戏进程启动
22:01:21  WARN delete failed for mods/journeymap-1.7.10-5.2.23-fairplay.jar:
          java.nio.file.FileSystemException: ...正由另一进程使用
22:02:09  INFO downloaded mods/journeymap-forge-1.7.10-6.0.8.jar
```

原因：`SyncAgent.premain` 只起一个 daemon 工作线程就返回，同步与游戏启动并行。FML 在启动后几秒内扫完 `mods/` 并把 jar 打开，等同步线程执行到删除时，该 jar 已被**同一个正在启动的 JVM** 占用，Windows 拒绝删除（`FileSystemException`）。agent 是 fail-open，只记一条 WARN 继续 → 旧 jar 留在目录里、新 jar 这一局也不生效；两份同 modid 的 jar 共存，下一次启动会被 Forge 判成重复 mod。

结论：**mods 目录的删除和下载必须在游戏读到 mods 之前完成，即必须在 `premain` 里同步阻塞做完。**

## 二、行为定义（照这个做，不要另起方案）

### 2.1 时序

```
JVM 启动
  └─ premain
       ├─ 解析 profile（沿用现有 resolveProfile，stdin 等待仍受 usernameWaitSeconds 限制）
       │    解析失败 → 用 defaultProfile 兜底
       ├─ 取清单（现有 SyncHttp.fetchManifest）
       │    取不到 → WARN 一行，直接返回，不重试、不阻塞启动
       ├─ 【新增】阻塞阶段：只处理 path == "mods" 的 authoritative + mirror 规则
       │    1) 先执行全部 DELETE（含 mods/ 子目录，如 mods/OpenSecurity/sounds/alarms/*）
       │    2) 再执行 DOWNLOAD / UPDATE
       │    3) 打一行 INFO 汇总 + 写状态
       │    上限 modsBlockingSeconds（默认 300 秒）；到点立即放行并打 WARN
       └─ 起后台线程（现有 sync()）
            跳过已完成的 mods 规则，其余目录（config / resourcepacks / scripts /
            journeymap / schematics / options.txt / key 合并 / state 写入）行为不变
  └─ 游戏主流程（FML 扫描 mods）
```

### 2.2 阻塞范围（定死）

| 目录 | 是否阻塞 |
|---|---|
| `mods`（authoritative + mirror，含子目录非 jar 文件） | **阻塞** |
| `config`、`config/*` 的 per-account 规则 | 不阻塞，后台 |
| `resourcepacks`、`scripts` | 不阻塞，后台（只影响资源包，不会造成 mod 冲突） |
| `journeymap`、`schematics`、`options.txt` | 不阻塞，后台（union 语义不变） |

理由：只有 `mods` 会在启动瞬间被 FML 打开，只有它的失败会造成启动崩溃或 mod 冲突。

### 2.3 顺序（定死）

同一轮里**删除先于下载**。目的：先腾出与库不匹配的旧 jar，避免同 modid 两份共存；下载失败也只影响新 jar，不会把旧的删了还进不去。

### 2.4 失败处理（定死）

1. **单个文件删除失败**：重试 3 次、间隔 200ms；仍失败 → 写 `error` 级日志（含完整路径与异常原文），把该路径记进 `pendingDeletes`，**不中断其它文件**。
2. `pendingDeletes` 存在 `<agent 配置目录>/gtnh-sync-state.json` 里，下一次启动的阻塞阶段**最先处理**它；成功后从列表移除。
3. **阻塞阶段超时**：打 `warn`（含已删/已下/剩余计数），剩余动作交给后台线程继续做，游戏照常启动。
4. **清单取不到 / profile 解析异常 / 实例目录不存在**：与现状一致，WARN 一行、放行，不阻塞。

### 2.5 日志规范（定死，便于验收）

阻塞阶段结束必须出现且只出现一行：

```
INFO mods sync (blocking) done: deleted=1 downloaded=0 failed=0 waited=3.2s
```

超时：

```
WARN mods sync (blocking) timeout after 300s: deleted=0 downloaded=3 remaining=12, handing over to background
```

删除失败（每个文件一行）：

```
ERROR cannot delete mods/xxx.jar after 3 tries: <异常原文>; queued as pendingDelete
```

### 2.6 新增配置项

`gtnh-sync-agent.json` 增加两个可选字段，缺省即按本文行为：

| 字段 | 默认 | 含义 |
|---|---|---|
| `modsBlockingSeconds` | `300` | 阻塞阶段最长等待秒数；`0` = 不阻塞（回到旧行为，留作回退开关） |
| `modsBlocking` | `true` | 总开关；`false` 时完全保持现状 |

服务端 `config.json` 的 `dirs` 规则、清单协议（protocol 2）、`-javaagent` 启动参数**都不改**。

## 三、验收清单（必须逐条给出实机结果）

在 zrp-pc 的 `GT_New_Horizons_2.9.0_Java_17-26` 实例上做，每条给出日志原文：

1. **双份 jar 自动清理**：库 `mods` 放 A、客户端 `mods` 额外放一个同 modid 的 B → 启动后：日志出现 `mods sync (blocking) done: deleted≥1`，B 在 FML 扫描前被删，游戏进到主菜单，`mods` 目录只剩 A。
2. **新 mod 当次生效**：库 `mods` 新增一个 jar、客户端没有 → 启动后该 jar 已就位且**本次**加载生效（日志/主菜单 mod 列表可见）。
3. **首次大批量下载**：清掉客户端 5 个 ≥50MB 的 jar → 阻塞等待不超过 `modsBlockingSeconds`，游戏能进，日志给出实际耗时；剩余由后台完成。
4. **断网**：把 `serverUrl` 改成不可达地址 → 启动不被拖住（≤ 约 10 秒），一条 WARN，游戏正常进入。
5. **删除失败可追溯**：用另一进程占用一个待删 jar → 日志出现 `ERROR cannot delete ... queued as pendingDelete`，游戏正常进入；下一次启动该文件被删掉。
6. **回归**：`config` 同步、`options.txt` 按键合并、`journeymap` 并集、退出上交、`/agent/version` 自更新、管理台「客户端」表里的 `agentVersion` 全部与改动前一致。
7. **回退开关**：`modsBlocking=false` 时行为与 0.4.x 完全一致（用于出问题时一句话退回）。

## 四、交付物

1. `packages/agent` 改完、单测全绿，版本号两处同步改为 **0.5.0**（`AgentVersion.java` 的 `VERSION` 与 `build.gradle` 的 `version`）。
2. `gtnh-sync-agent.jar`（shadowJar 产物）发布：管理台 `POST /api/agent/upload`，版本填 `0.5.0`；客户端靠自更新壳取新版。
3. `docs/ARCHITECTURE.md` 增补「启动时序」一节（premain 阻塞 mods → 后台处理其余）；`docs/PLAN.md` 打勾。
4. 变更说明一页：改了什么、为什么、怎么回退、验收日志。

## 五、明确不做的事

- 不改清单协议、不改目录规则、不改管理台前端。
- 不让 `config` 或 `resourcepacks` 阻塞。
- 不做「玩着的时候实时同步」。
- 不在客户端自己判断"要不要删"——唯一真相仍在服务端清单。
