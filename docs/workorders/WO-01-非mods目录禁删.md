# WO-01 非 mods 目录禁止删除

## 一、问题

`packages/server/src/admin/mcinstance.ts` 的 `diffRule()` 里，实例独有的文件是否进 `removes`，只由 `rule.syncRemoves` 一个字段决定：

```ts
if (rule.syncRemoves === false) out.skippedRemoves.push(rel);
else out.removes.push(rel);
```

后果（2026-11-25 实测）：E3 实例 `config/` 下有 172 个模组启动时自己生成的文件（`AppliedEnergistics2/recipes/generated/*`、`GregTech/IDs.cfg`、`gtit/trade/pages.json`、`enderio/PoweredSpawnerConfig_User.json` 等），库里没有，于是每点一次「同步到 MC 服务端」都会被判成「多余」删掉。其中 `gtit/trade/*` 是用户在游戏界面里配的交易页，属于用户数据。

`config` 目录的删除没有任何正当用途；只有 `mods` 需要删（保证同 modid 只有一份）。

## 二、要做的改动

### 2.1 服务端硬约束（主要改动）

`mcinstance.ts` / `diffRule()`：

- 计算 `const mayRemove = relDir === "mods";`
- 实例独有文件的判定改为：

```ts
if (!mayRemove || rule.syncRemoves === false) out.skippedRemoves.push(rel);
else out.removes.push(rel);
```

- `DirDiff` 增加可选字段 `removesBlocked?: string`；非 mods 规则被拦住时填 `"非 mods 目录不允许删除"`，供前端展示。
- 单文件规则的早退分支（`isFile()` 那段）本来不涉及 removes，确认不受影响。

### 2.2 模板默认值

`packages/server/src/admin/presets.ts`：

- `CONFIG` 常量改为 `{ path: "config", tier: "authoritative", owner: "both", mode: "mirror", syncRemoves: false }`。
- 其余所有非 `mods` 的模板规则同样补 `syncRemoves: false`（`resourcepacks`、`scripts` 等）。
- 顶部注释补一句：删除权只给 `mods`，模板里显式写 `syncRemoves:false` 是为了让 `config.json` 自解释，真正拦截在 `diffRule()`。

### 2.3 前端暴露三个开关

`packages/web/src/views/Rules.vue`：表格现在只编辑 `path` / `tier` / `owner` / `mode` / `perAccount` / `linePrefix` / `keyStyle`，**没有** `syncAdds` / `syncRemoves` / `topLevelOnly`。补三列：

| 列名 | 绑定 | 默认 |
|---|---|---|
| 允许新增 | `r.syncAdds` | 未定义视为 true |
| 允许删除 | `r.syncRemoves` | 未定义视为 true；`r.path !== 'mods'` 时 **disabled**，hover 提示「只有 mods 目录允许删除服务端文件」 |
| 只比顶层 | `r.topLevelOnly` | 未定义视为 false |

保存（`save()`）时对 `path !== 'mods'` 的规则强制写入 `syncRemoves: false`，即使后端有人手改了也会被纠正。

### 2.4 文档

- `packages/server/src/config.ts` 的 `DirRule.syncRemoves` 注释补「仅对 `mods` 生效，其他目录一律走 `skippedRemoves`」。
- `docs/ADMIN_API.md` 的规则字段表同步更新这三列与生效范围。

## 三、测试（必须新增，全部进 `packages/server/test/admin.test.ts`）

1. `config` 规则即使 `syncRemoves: true`，也**不产生** `removes`，全部进 `skippedRemoves`，且 `removesBlocked` 有值。
2. `mods` 规则 `syncRemoves: true` 时行为与改动前一致（实例多的 jar 进 `removes`）。
3. `mods` 规则 `syncRemoves: false` 时进 `skippedRemoves`（回归）。
4. `apply()` 在 config 存在多余文件时不删任何文件（用临时目录造：仓库有 `config/a.cfg`、实例有 `config/a.cfg` + `config/b.cfg`，apply 后 `b.cfg` 仍在）。

## 四、验收（交给 Hermes 的证据）

- `npm test` 末行原文（用例总数不得少于改动前）。
- 本机夹具上 `GET /api/sync/preview` 的 JSON 片段：`config` 段 `removes` 为空数组、`skippedRemoves` 非空、`removesBlocked` 有值。
- 前端 `npm run build` 通过，并说明三个开关在页面上的位置。

## 五、明确不做

- 不改 agent（客户端侧 mirror 语义不动）。
- 不改清单协议。
- 不加「按目录白名单」这类新机制。
- 不碰 E3。
