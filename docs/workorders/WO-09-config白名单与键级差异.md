# WO-09 config 白名单与键级差异

## 目标

config 同步从「整目录镜像」改为「只同步白名单内的文件」。白名单外一律不下载、不覆盖、不删除。覆盖前计算键级差异并写进日志与摘要。

现状：`/etc/mc-sync/config.json` 的 config 规则是 `syncAdds:false, syncRemoves:false` 的整目录覆盖，1.85 万个文件都参与比对，每次预览报出几百个键的版本差异，没有参考价值。

## 范围

- 服务端 `packages/server/src/config.ts`：新增顶层配置 `configWhitelist: string[]`
- 服务端 `packages/server/src/admin/mcinstance.ts`：`plan()` 对 `config` 只处理白名单内路径；白名单外计入新的 `configOutOfScope` 计数，不进 adds/updates/removes
- 服务端 `packages/server/src/admin/routes.ts`：`/manifest` 响应增加 `configWhitelist` 字段；新增 `GET /api/config/whitelist`、`PUT /api/config/whitelist`、`POST /api/config/whitelist/seed`、`GET /api/config/diff?path=`（均需登录）
- agent `packages/agent/src/main/java/.../Manifest.java`：解析新字段，缺省为空数组（向后兼容）
- agent `SyncPlanner`：config 只处理白名单内文件
- agent 新增 `packages/agent/src/main/java/.../CfgDiff.java`：Forge cfg 键级比较（段栈 + 键 + 值），输出 `键: 旧值 -> 新值`
- 新增服务端 `packages/server/src/admin/cfgdiff.ts`：与 agent 同口径的键级比较，供 `/api/config/diff` 使用
- 前端页面不在本工单范围，见 WO-13（本工单只交付接口）
- 新增测试：`CfgDiffTest`（服务端与 agent 各一份语义一致的用例集）、`ConfigWhitelistPlanTest`

## 行为规格

### 白名单语义

- 元素是相对 `config/` 的路径，允许 `*` 通配一层文件名。例：`GregTech/GregTech.cfg`、`IguanaTinkerTweaks/*.cfg`。
- 空数组表示「不同步任何 config」，不是「全部同步」。
- 白名单只影响 config 目录；mods 仍是全镜像。

### 初始白名单

从 `/opt/data/gtnh-addons/config-delta/2026-11-26/apply_config.py` 的 `CFG_PATCHES` 与 `INI_PATCHES` 提取文件名，生成初始清单（99 个 cfg + 4 个 ini，去重后按目录分组）。生成脚本放 `packages/server/scripts/seed-whitelist.mjs`，输出 JSON 供 PUT 接口使用。

### 键级差异

- 解析 Forge cfg：支持嵌套段 `{ }`、键名带引号、`S:` 多行列表、`B:/I:/D:/S:` 类型前缀。
- 比较口径：浮点按 1e-6 相对误差；布尔只与 0/1 互等，`2` 不等于 `true`；其余字符串逐字比较。
- 输出顺序按文件内出现顺序。
- 二进制或非 UTF-8 文件不做键级比较，只报「整文件覆盖」。

### 客户端行为

- 白名单内、库中存在的文件：库覆盖本地。
- 白名单内、库中不存在、本地存在：**不删除**，日志 WARN 记一行「库中无此白名单文件」。
- 白名单外：完全不读、不写、不删。

## 验收

1. 服务端 `npm test` 与 `npm run build` 通过。
2. 用本地夹具库跑 `GET /api/sync/preview`：白名单外文件不出现在 adds/updates/removes；`configOutOfScope` 数量等于夹具里白名单外文件数。
3. 改夹具里一个白名单文件的某个键，`GET /api/config/diff?path=...` 返回该键的 `before` 与 `after`；`/api/sync/preview` 出现该文件的 `updates`。
4. 跑 agent `sync`，日志出现同样的键级行。
5. 单测覆盖：嵌套段、带引号键名、多行列表、浮点归一、布尔 `2 != true`、白名单外不删除。
6. 用 E3 当前库的 674 个键差异场景回归（Hermes 提供夹具）：白名单外的文件不产生任何覆盖。

## 证据

改动文件清单、新增测试名与用例数、`npm test` 最后 20 行、预览响应片段（含 `configOutOfScope` 与一条键级 change）、agent 日志片段。
