# WO-07 agent：union 档（journeymap / schematics）退出上传被 2 秒窗口吞掉 + 启动时被服务端旧版覆盖

## 一、问题（2026-11-29 真机证据）

玩家实测「地图每次重开游戏就被删掉」。核查结果不是删除，是**画上去的东西传不上去、下次启动又被服务端旧版盖回来**。

玩家机器（主力机 zrp-pc）`E:\PrismLauncher\instances\GT_New_Horizons_2.9.0_Java_17-26\.minecraft\.mcsync\agent.log`：

```
03:43:55  START   (这次启动)
03:44:54  DONE    version=47 ... downloaded=3826
05:21:30  DEBUG   submit scan skipped 6 busy file(s) under journeymap
05:21:42  SUBMIT  180 entries: HTTP 200      ← 那 6 个没进去
05:31:05  START
05:31:15  downloaded journeymap/data/mp/GTNH/DIM0/topo/-1,0.png   ← 被盖回旧版
05:31:16  DONE    version=48 ... union(planned=1545 skipped=1541 downloaded=4)
05:55:24  SUBMIT  14 entries: HTTP 200
06:30:16  START
06:30:26  DONE    version=49 ... union(planned=1546 skipped=1546 downloaded=0)
06:38:16  DEBUG   submit scan skipped 6 busy file(s) under journeymap
06:38:26  SUBMIT  6 entries: HTTP 200        ← 又只有 6 条，地图那 5 个还是没上去
```

被跳过的那 6 个文件（mtime 全部落在 `14:38:14`，即游戏关闭那一瞬）：

```
journeymap.log                                     15223
journeymap/data/mp/GTNH/DIM0/day/-1,0.png         131359   ← 本地比服务端大，是新画的
journeymap/data/mp/GTNH/DIM0/night/-1,0.png        99214
journeymap/data/mp/GTNH/DIM0/topo/-1,0.png         18993
journeymap/data/mp/GTNH/waypoints/WaypointData.dat  1363
journeymap/data/mp/GTNH/waypoints/backup/2026-11-29/WaypointData_backup_11-29-2026_14-38-14.dat  1363
```

核对本地 1526 个 journeymap 文件 vs 服务端清单 1522 条：**1518 个 SHA256 完全一致，只有上述 4 个不同（3 个 png 本地更新、1 个 log），4 个仅在本地。零删除。**

### 根因一：退出上传的「2 秒内不动」把 Journeymap 的落盘时刻全吃掉了

`packages/agent/src/main/java/com/superzanti/serversync/agent/SyncSession.java:22`

```java
private static final long RECENT_WRITE_MILLIS = 2000L;
```

`collectSubmissions()` 第 101 行：

```java
if (System.currentTimeMillis() - mtime < RECENT_WRITE_MILLIS) { skippedRecent++; continue; }
```

Journeymap 的地图分片、路点、日志**全部在正常退出时 flush**，正好落在关闭前 2 秒内。于是每局退出这一批都被跳过，永远传不上去；而 `skippedRecent` 只累加成一个整数，打一行 DEBUG，**不输出文件名**（第 124 行），从日志上看不出丢了什么。

### 根因二：union 档一致采「服务端赢」，本地新画的也被盖回旧版

`SyncPlanner.planUnion()`（`SyncPlanner.java:150`）对 union 规则的处理是：本地与清单 hash 不同 → 无条件 `download(reason="server-wins")`。

配合根因一，形成闭环：本地新内容传不上去 → 服务端仍是旧版 → 下次启动把本地盖回旧版 → 玩家看到「地图没了」。

**同一个 bug 也影响 `schematics`**（同一套 union 规则，`/etc/mc-sync/config.json` 里 `tier: union, perAccount: true`）。

## 二、要做的改动

### 2.1 上传侧：不再按「2 秒」一刀切，改成等待后重算

`SyncSession.collectSubmissions()` 里，把「跳过最近写过的」改成「先等它写完，再传」：

1. 收集阶段先记下 `now - mtime < RECENT_WRITE_MILLIS` 的候选路径，**不立即丢掉**。
2. 对这些路径最多等 `RECENT_WRITE_SETTLE_MILLIS`（建议 3000ms，可放常量），每轮 200ms 重新取一次 `mtime` 与 `size`；连续两次都没变化即视为写完。
3. 等定后重新算 sha256 再与本轮 `baseline` 比对，不同才加入上传列表。
4. 超过总等待时间仍在变的（真在写）→ 跳过并打 **WARN 带完整路径**：
   `WARN submit skipped (still being written): <rel>`，一行一个文件。

**不许**再把「跳过」只记成一条不点名的 DEBUG 汇总。

### 2.2 上传侧：同时解决「关闭时来不及传完」

现有实现是 shutdown hook 里同步上传（`SyncAgent.registerShutdownHook` → `Submitter.run`）。地图这类一次几百 KB 到几 MB 的增量，VPS 上行可能来不及。要求：

1. `Submitter.run` 里打印**本次实际上传的条目数与字节数**（`INFO submitted N entries (M KB): HTTP 200`），保留现有响应体摘要。
2. 若上传因超时/网络失败，把待传清单落盘到 state 文件新增字段 `pendingSubmits`（相对路径 → sha256），**下一次启动的阻塞阶段最先补传**（与 `pendingDeletes` 同一优先级）；补传成功后从该字段移除。
3. 补传失败不算致命，打 WARN 并保留在 `pendingSubmits` 里下次再试，不许拦启动。

### 2.3 下载侧：union 规则本地更新就保本地

`SyncPlanner.planUnion()` 现在的三分支改成四分支。判定「本地更新」只用**本地可信证据**，不引入清单时间戳（协议不动）：

- 本地该路径**在上轮同步的 baseline 里不存在**，且本地文件存在 → 视为**本地新增**（玩家这局刚画/刚建的）→ `skip(reason="local-newer")`，**不下载**，留给退出时上传。
- 本地存在且 baseline 里有该路径，但本轮启动后**本地 mtime 晚于 `session.startedAtMillis`** → 说明这是本机上局退出时才写的（根因一场景）→ `skip(reason="local-newer")`。
- 其余 hash 不一致的情况保持 `server-wins` 不变。

新增原因串：`local-newer`。同时 `SyncRunner` 打汇总行时把 union 的 `skipped` 按 reason 拆开（`skipped(up-to-date)=N skipped(local-only)=N skipped(local-newer)=N`），方便验收对照。

### 2.4 启动时给玩家一条能看懂的提示

当某次启动有 union 文件因 `local-newer` 被保住时，打一行 INFO：

```
INFO union kept local copy (server copy older): <rel>
```

最多列 10 条，后面写 `... and N more`。不要用 WARN —— 这是正常行为，不是错误。

## 三、明确不做

- **不改清单协议**：`protocol` 仍为 2，`/manifest` 结构不变；**不许给 `files[]` 加 mtime/时间戳字段**（服务端各机器时钟不一致，靠时间戳判新旧是错的，这一点 2026-10-13 已定过口径）。
- **不改 `tier` / `owner` / `mode` / `perAccount` 的语义**，不改 authoritative 档的 mirror 行为。
- **不动 `options.txt` 的 line-union 逻辑**（它每轮交全量，本来就不受影响）。
- **不做运行期实时同步**，不在游戏运行时上传。
- **不许动 E3**。

## 四、涉及文件

| 文件 | 改什么 |
|---|---|
| `packages/agent/src/main/java/com/superzanti/serversync/agent/SyncSession.java` | 2.1 等待落盘重算；`pendingSubmits` 读写 |
| `packages/agent/src/main/java/com/superzanti/serversync/agent/SyncPlanner.java` | 2.3 `planUnion()` 加 `local-newer` 分支 |
| `packages/agent/src/main/java/com/superzanti/serversync/agent/Submitter.java` | 2.2 条目数/字节数日志、失败落 `pendingSubmits` |
| `packages/agent/src/main/java/com/superzanti/serversync/agent/StateStore.java` | `pendingSubmits` 字段 |
| `packages/agent/src/main/java/com/superzanti/serversync/agent/SyncRunner.java` | 2.3 汇总行按 reason 拆分；2.4 提示行 |
| `packages/agent/build.gradle` + `AgentVersion.java` | 版本号 → **0.5.1** |

## 五、验收（每条都要日志原文或单测名）

1. **单测（新增，至少 4 条）**
   - `collectSubmissions` 对一个「mtime = now - 500ms」的文件：等待后仍被收入上传列表（老实现会跳过）。
   - `planUnion` 本地新增（baseline 无、本地有）→ 产出 `skip(local-newer)`，**不是** `download`。
   - `planUnion` 本地 mtime 晚于 `startedAtMillis` 且 hash 不同 → `skip(local-newer)`。
   - `pendingSubmits` 写入后重读，内容一致；补传成功后该字段清空。
2. **`gradle test` 全绿**，用例数不少于改前基线（当前 agent 侧基数为 95 条，含 2026-11-26 那批；以你自己开跑前读到的数为准）。
3. **真机复现路径（由 Hermes 执行，你不碰 E3）**：玩家进服务器跑一段、正常退出 → 日志出现 `submitted N entries (M KB)` 且 N 包含那批 journeymap 分片 → 下次启动 `union(...)` 汇总里 `skipped(server-wins)` 不再包含它们。
4. **上行失败路径**：临时断网退出 → `pendingSubmits` 落盘 → 恢复网络后下次启动自动补传成功、字段清空。

## 六、交付方式

本地提交，**不要 push、不要碰 E3**。产物 `build/libs/gtnh-sync-agent.jar` 交给 Hermes（Hermes 负责归档与 `POST /api/agent/upload` 发布）。

交付说明里给这几项：改了哪些文件、新增测试名列表、`gradle test` 末行原文、`shadowJar` 产物大小、以及改动前后 `collectSubmissions` / `planUnion` 的行为对比各一段。
