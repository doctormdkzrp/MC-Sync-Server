# WO-06 客户端删除权只给 mods

## 一、问题（2026-11-26 真机事故）

装了 0.5.0 的客户端第一次同步时，日志：

```
04:05:55 INFO mods sync (blocking) done: deleted=1 downloaded=0 failed=0 waited=0.8s
04:05:58 INFO deleted config/adventurebackpack.cfg.bak
04:05:58 INFO deleted config/angelica-debug-profile.json
04:05:58 INFO deleted config/AppliedEnergistics2/recipes/generated/…
04:05:58 INFO deleted config/gtit/trade/trades/tab_1.json   ← 用户在游戏里配的交易页
…
04:06:02 INFO sync done: version=34 profile=Fgod mode=full authoritative(planned=17374 downloaded=138 deleted=278 failed=0)
```

**278 个文件被删**。核对结果：266 个当场又被重新下载（净损失小），1 个是木匠方块缓存，13 个真丢了——其中 9 个是 `config/gtit/**` 的用户数据（已从 E3 服务端实例手工恢复），另 4 个是 `draconicevolution/contributors.json`、`euphoria_patcher/.data.json`、`TooMuchLoot/…/.firstrun.hidden` 这类可再生文件。

根因：**客户端对 `authoritative` 目录是整树 mirror 语义**——库里没有就删。这和 WO-01 修掉的服务端侧是同一类错，只是当时只修了「推送到服务端」那半边。

需求依据：确认书 D2 —— **删除权只对 `mods/` 成立，其他目录只增不删**。

## 二、要做的改动

### 2.1 清单里显式声明「这个目录能否删」

`core.ts` 组装 manifest 的 `dirs[]` 时，给每项加一个字段：

```jsonc
{ "path": "mods", "localPath": "mods", "tier": "authoritative", "owner": "both", "mode": "mirror",
  "deletable": true }        // 仅当 repoPath 的顶层目录是 mods 时为 true，其余一律 false
```

**协议版本不变（仍是 2）**：老 agent 忽略未知字段；新 agent 缺该字段时按「localPath 以 `mods` 开头」自行判断，保证新旧都安全。

### 2.2 agent 按此决定是否删

`SyncPlanner` / `SyncRunner` 里对 `tier=authoritative` 的 extra 文件：

- `deletable !== false` 且目录是 `mods` → 保持现状（删，fail-closed 逻辑不变）
- 其它情况（config / resourcepacks / scripts / resources / defaultconfigs / kubejs …）→ **不删**，计入 `skippedExtra`，每目录打一行 INFO 汇总：
  `INFO skipped N extra file(s) under config/ (only mods may be deleted)`
- union / line-union 规则完全不动。

新增配置项 `deleteOnlyInMods`（默认 `true`）作为回退开关；设 `false` 时恢复 0.5.0 行为。

### 2.3 版本文档

- 版本 0.6.0（`AgentVersion.VERSION` 与 `build.gradle` 两处）。
- `docs/ARCHITECTURE.md` 补一句：删除权只给 `mods`，其余目录只增不删。
- `packages/agent/README.md` 的配置表加 `deleteOnlyInMods`。

## 三、验收（每条给日志原文）

1. **config 下多余文件不删**：在客户端 `config/` 里放一个库里没有的 `zz-test.cfg` → 启动后文件仍在，日志出现 `skipped … extra file(s) under config/`。
2. **mods 下多余 jar 照删**：放一个库里没有的 `zz-test.jar` → 启动后消失，`mods sync (blocking) done: deleted=1`。
3. **fail-closed 仍生效**：锁住一个待删 mod jar → 退出码 3（WO-04 行为不变）。
4. **config 缺文件照下**：删掉一个库里有、本地没有的 config 文件 → 启动后补回来。
5. **union / line-union 回归**：journeymap 并集、`options.txt` 按键合并与改动前一致。
6. **回退开关**：`deleteOnlyInMods=false` 时行为与 0.5.0 相同。

## 四、不做

- 不改清单协议版本。
- 不改服务端「同步到 MC 服务端」那半边（WO-01 已改）。
- 不加白名单机制（keepGlobs 仍是「保护本地文件」的补充手段，但**不该靠它兜**——人忘了配就丢数据）。
