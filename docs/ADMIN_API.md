# 管理台接口

本文档对应服务端 `packages/server/src/admin/routes.ts`。字段名与取值以代码为准，改动接口要同步改这里。

## 认证

除少数公开端点外，所有 `/api/*` 都需要带 cookie `mcsync_admin`。

公开端点按完整路径精确匹配，不带前缀放行：`POST /api/login`、`POST /api/logout`、`GET /api/session`、`GET /api/agent/version`、`GET /api/agent/latest.jar`、`GET /api/agent/prelaunch`、`GET /api/agent/install`、`GET /api/agent/setup.ps1`。

cookie 值是口令的 HMAC-SHA256，不是口令本身。客户端不需要计算，登录后由浏览器自动携带。

登录失败返回 401，同一 IP 在 `admin.login_window_seconds` 窗口内失败 `admin.login_max_attempts` 次后返回 429。

在反向代理后面部署时，把 `admin.trust_proxy` 设为 `true`，限流与审计才能拿到真实客户端地址。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/login` | 登录 |
| POST | `/api/logout` | 退出 |
| GET | `/api/session` | 查询登录状态 |
| POST | `/api/admin/token` | 修改口令 |

### POST /api/login

```http
POST /api/login
Content-Type: application/json

{"token":"<管理台口令>"}
```

成功返回 `{"ok":true}` 并下发 cookie。口令错误返回 401 `{"error":"口令不对"}`，触发限流返回 429 `{"error":"失败次数过多，请稍后再试"}`。

### GET /api/session

```json
{"authed": true}
```

### POST /api/admin/token

```json
{"current": "<当前口令>", "next": "<新口令，至少 8 位>"}
```

成功返回 `{"ok":true,"tokenPath":"<口令文件路径>"}`，同时换发 cookie。当前口令不对返回 401，新口令过短返回 400。

## 错误约定

- 出错统一返回 `{"error":"中文说明"}`。
- 状态码含义：400 参数错或路径越界，401 未登录或口令不对，404 目标不存在，409 冲突，413 内容过大，429 尝试过于频繁，500 服务端内部错误。
- 500 不返回堆栈。

## 系统与整合包

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/system` | 版本、平台、路径、整合包与规则概况 |
| GET | `/api/pack` | 读整合包信息与模板列表 |
| PUT | `/api/pack` | 写整合包信息 |
| GET | `/api/overview` | 总览统计 |

### GET /api/system

```json
{
  "serverVersion": "0.4.0",
  "protocol": 2,
  "node": "v20.11.0",
  "platform": "linux",
  "repoRoot": "/repo",
  "dataDir": "/data/admin",
  "pack": {"name": "GTNH 2.9.0", "mcVersion": "1.7.10", "loader": "forge"},
  "dirsCount": 7,
  "adminEnabled": true,
  "instanceConfigured": true,
  "panelConfigured": true,
  "version": 42,
  "fingerprint": "9f2c…（64 位十六进制）",
  "fingerprintAt": "2026-11-26 00:16:31",
  "driftWarning": null
}
```

`version` 是当前仓库版本号，客户端对齐时用它判断是否需要重新取清单。

`fingerprint` 是仓库内容的指纹（每条生效规则覆盖的文件的「相对路径:大小:mtime」排序后取 sha256），只在服务启动和版本号变化时重算一次，`/manifest` 请求不重算。`fingerprintAt` 是这条指纹的生成时间。

`driftWarning` 平时是 `null`；服务启动时发现库内容和上次记录的指纹对不上（有人在服务停止时直接拷了文件、`git checkout`、手工编辑），说明版本号已经被外部改动作废，服务会自动把 `version` +1 并把这条记录写在这里：

```json
{"detectedAt": "2026-11-26 00:16:31", "note": "库被外部改动，版本已自动 +1（上次基线 2026-11-25 23:12:04）"}
```

管理台首页看到它就显示一条红条，点「知道了」按 `detectedAt` 记在本地，同一次漂移不再重复提示。

### GET /api/pack

```json
{
  "pack": {"name": "GTNH 2.9.0", "mcVersion": "1.7.10", "loader": "forge", "loaderVersion": "10.13.4.1614", "notes": ""},
  "presets": [
    {"id": "gtnh", "name": "GTNH", "description": "GTNH 1.7.10 Forge",
     "pack": {"name": "GTNH", "mcVersion": "1.7.10", "loader": "forge"},
     "dirs": [ … ]}
  ]
}
```

`presets` 是内置模板的完整内容，含 `pack` 与 `dirs`，界面可直接用。

### PUT /api/pack

请求体是 `PackInfo`，所有字段可省略。

| 字段 | 上限 | 取值 |
| --- | --- | --- |
| `name` | 120 字符 | 任意 |
| `mcVersion` | 40 字符 | 任意 |
| `loader` | — | `forge` / `fabric` / `neoforge` / `quilt` / `vanilla` / `other` |
| `loaderVersion` | 60 字符 | 任意 |
| `notes` | 2000 字符 | 任意 |

`loader` 不在白名单内返回 400 `{"error":"loader 取值不合法"}`。成功返回 `{"ok":true,"pack":{…}}`。

整合包信息会写进客户端清单的 `pack` 字段，只用于展示。

### GET /api/overview

```json
{
  "version": 42,
  "pack": {"name": "GTNH 2.9.0"},
  "mods": 231,
  "configFiles": 1184,
  "repoBytes": 524288000,
  "repoFiles": 15731,
  "lastSubmit": {"at": "2026-11-14T02:00:00.000Z", "profile": "Fgod"},
  "recycle": {"count": 3, "bytes": 1048576},
  "settings": {"recycleKeepDays": 30, "recycleKeepBytes": 2147483648, "historyKeepDays": 30, "historyKeepBytes": 2147483648},
  "instance": {"running": true, "configured": true},
  "clients": 4,
  "agent": {"version": "0.4.0", "size": 103104, "uploadedAt": "2026-11-14T01:00:00.000Z"}
}
```

`mods` 只数顶层 jar，`configFiles` 递归统计。

## 同步规则

目录规则的生效顺序：`data_dir/meta.json` 的 `dirRules` 存在时整体替换 `config.json` 的 `dirs`，否则用 `config.json` 的 `dirs`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/dirs/rules` | 读当前规则 |
| POST | `/api/dirs/rules/validate` | 只校验，不保存 |
| PUT | `/api/dirs/rules` | 保存规则 |
| POST | `/api/dirs/rules/reset` | 清空覆盖，回到配置文件 |
| POST | `/api/dirs/rules/preset` | 取或套用整合包模板 |
| GET | `/api/dirs` | 各目录的文件数与占用 |
| GET | `/api/tree?dir=` | 列某个目录的文件 |
| POST | `/api/dirs/upload` | 上传文件到指定目录 |
| DELETE | `/api/dirs/file?path=` | 删文件，进回收站 |

### 规则对象

| 字段 | 必填 | 取值 | 说明 |
| --- | --- | --- | --- |
| `path` | 是 | 相对路径 | 不含 `..`，不以 `/` 或盘符开头 |
| `tier` | 是 | `authoritative` / `union` | — |
| `owner` | 是 | `both` / `client` / `server` | `server` 的并集层不接收上交 |
| `mode` | 是 | `mirror` / `union` / `line-union` | — |
| `perAccount` | 否 | 布尔 | 按账号分存 |
| `linePrefix` | 否 | 字符串 | `line-union` 的行前缀，如 `key_` |
| `keyStyle` | 否 | `prefix` / `option` | 取键方式 |
| `exclude` | 否 | 字符串数组 | glob，如 `**/*.disabled` |
| `syncAdds` | 否 | 布尔，默认 `true` | 「同步到实例」时是否允许新增 |
| `syncRemoves` | 否 | 布尔，默认 `true` | 「同步到实例」时是否允许删除。**仅对 `mods` 生效**，见下 |
| `topLevelOnly` | 否 | 布尔，默认 `false` | 只比较顶层文件 |

`mode=line-union` 且 `keyStyle=prefix` 时 `linePrefix` 必填。

**删除权只给 `mods`**：`path !== "mods"` 的规则即使在配置里写了 `syncRemoves: true`，同步预览时也不会产生任何 `removes`，多出来的实例文件一律落进 `skippedRemoves`，并在该目录的差异里带上 `removesBlocked: "非 mods 目录不允许删除"`。这条是目录层面的硬规则，不是配置开关——`config`、`scripts`、`resourcepacks` 这些目录里既有模组运行时自动生成的文件，也有玩家在游戏里改出来的数据，删掉不可逆。内置模板给这些规则显式写了 `syncRemoves: false`，只是为了让 `config.json` 自解释。

### GET /api/dirs/rules

```json
{
  "rules": [{"path": "mods", "tier": "authoritative", "owner": "both", "mode": "mirror"}],
  "fromConfig": [{"path": "mods", "tier": "authoritative", "owner": "both", "mode": "mirror"}],
  "overridden": true,
  "presets": [{"id": "gtnh", "name": "GTNH", "description": "GTNH 1.7.10 Forge"}]
}
```

`fromConfig` 是配置文件里的原始规则，`overridden` 表示当前是否被管理台覆盖。

### POST /api/dirs/rules/validate

请求体 `{"rules":[…]}`，返回：

```json
{"ok": true, "errors": [], "warnings": ["仓库里还没有「kubejs」这个目录（同步时会自动跳过）"], "rules": [ … ]}
```

`ok` 为 false 时 `errors` 给逐条原因。校验规则：

- `path` 不能为空，不能含 `..`，不能是绝对路径或带盘符。
- `path` 不能重复。
- `tier` / `owner` / `mode` / `keyStyle` 只能是上表列举的取值。
- `mode=line-union` 且 `keyStyle=prefix` 时空 `linePrefix` 视为错误。
- `exclude` 必须是字符串数组。

警告不影响保存，包括目录不存在、两条规则路径重叠、`owner=server` 放在并集层。

### PUT /api/dirs/rules

请求体 `{"rules":[…]}`。传 `null` 表示清空覆盖，回到 `config.json` 的规则。

成功返回 `{"ok":true,"rules":[…],"warnings":[…],"overridden":true}`。有错返回 400 `{"error":"规则有问题","errors":[…]}`。

保存后立即生效，不需要重启服务端。已存在的账号目录不会被回填，只有切换单个文件的策略时才会铺底。

### POST /api/dirs/rules/reset

无请求体，返回 `{"ok":true,"rules":[…],"overridden":false}`。

### POST /api/dirs/rules/preset

请求体 `{"id":"gtnh","apply":true}`。`apply` 缺省为 true，套用模板并写入规则；显式传 `false` 时只返回模板内容，不改动现有规则。

两种情况下都会把模板里的 `pack` 写入整合包信息。

成功返回 `{"ok":true,"preset":{"id":"gtnh","name":"GTNH"},"rules":[…],"pack":{…}}`。未知 id 返回 404 `{"error":"没有这个模板"}`。

模板只提供规则，不检查目录是否真的存在。

### GET /api/dirs

```json
{
  "dirs": [
    {"path": "mods", "tier": "authoritative", "owner": "both", "mode": "mirror",
     "perAccount": false, "linePrefix": "", "keyStyle": "", "fileCount": 231, "bytes": 524288000}
  ]
}
```

### GET /api/tree?dir=mods

```json
{
  "dir": "mods",
  "entries": [{"path": "mods/AAA-1.0.jar", "name": "AAA-1.0.jar", "size": 123456, "mtime": "2026-11-13T10:00:00.000Z", "sha256": "…"}]
}
```

`sha256` 只对 8 MiB 以内的文件计算，超过时为空串。

缺 `dir` 返回 400 `缺 dir`；不在同步目录里返回 400 `不在同步目录里`；非法路径返回 400 `非法目录`。

### POST /api/dirs/upload

`multipart/form-data`，字段 `dir`（目标目录）、`subdir`（可选，子目录）、`file`（文件本体）。

成功返回 `{"ok":true,"path":"mods/sub/文件名"}`。

### DELETE /api/dirs/file?path=mods/x.jar

成功返回 `{"ok":true,"recycleId":"…"}`。文件进回收站，可从回收站恢复。

## Mods

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/mods?q=&type=` | 列表，可按名字搜索、按类型过滤 |
| PATCH | `/api/mods/:file` | 改名字、描述、类型 |
| DELETE | `/api/mods/:file` | 删除，进回收站 |
| POST | `/api/mods/upload` | 上传 jar |
| GET | `/api/mods/client-only` | 读纯客户端 mod 名单 |

### mod 对象

```json
{
  "file": "AAA-1.0.jar",
  "dir": "mods",
  "name": "AAA",
  "desc": "",
  "type": "both",
  "size": 123456,
  "sha256": "…",
  "mtime": "2026-11-13T10:00:00.000Z",
  "uploadedAt": "2026-11-13T10:00:00.000Z",
  "hasHistory": false
}
```

`type` 取值 `both` / `server` / `client`。`client` 的 mod 不会同步到服务端实例。

`sha256` 只对 32 MiB 以内的 jar 计算，超过时为空串。

### PATCH /api/mods/:file

```json
{"name": "AAA", "desc": "说明", "type": "both"}
```

`name` 上限 200 字符，`desc` 上限 1000 字符。返回 `{"item":{…}}`。

### POST /api/mods/upload

`multipart/form-data`，字段 `file`。只接受 `.jar`，其它扩展名返回 400 `{"error":"mods 只收 .jar"}`。

返回 `{"item":{…},"detected":{"name":"AAA","desc":"…","source":"mcmod.info"}}`。`detected` 是从 jar 里读出的元数据，失败时为空。

### GET /api/mods/client-only

```json
{"list": ["journeymap-1.7.10.jar"], "count": 1}
```

名单来自 `admin.client_only_mods`。

## Config

只允许操作 `admin.config_dirs` 里列出的目录，默认是 `config`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/config/tree?path=` | 列目录，懒加载 |
| GET | `/api/config/file?path=` | 读文件 |
| PUT | `/api/config/file` | 写文件，自动留历史 |
| GET | `/api/config/strategy` | 读单文件策略覆盖 |
| PUT | `/api/config/strategy` | 设或清单文件策略 |

### GET /api/config/tree?path=config

不带 `path` 时只列顶层目录。返回：

```json
{
  "path": "config",
  "entries": [
    {"path": "config/aaa", "name": "aaa", "isDir": true, "size": 0, "mtime": null,
     "strategy": "shared", "strategyInherited": false, "linePrefix": "", "keyStyle": "",
     "canSetStrategy": false},
    {"path": "config/aaa.cfg", "name": "aaa.cfg", "isDir": false, "size": 2048,
     "mtime": "2026-11-13T10:00:00.000Z", "strategy": "union", "strategyInherited": true,
     "linePrefix": "", "keyStyle": "", "canSetStrategy": true}
  ]
}
```

`strategy` 取值 `shared` / `union` / `line-union`。`strategyInherited` 为 true 表示这一级没单独设，跟着上层走。

`canSetStrategy` 为 false 表示这条不能设策略：目录本身、或者不在可设范围内。

错误：400 `只允许看 config 目录`、400 `非法路径`、400 `不是目录`、404 `没有这个目录`。

### GET /api/config/file?path=config/aaa.cfg

```json
{"path": "config/aaa.cfg", "content": "…", "size": 2048, "mtime": "2026-11-13T10:00:00.000Z", "binary": false}
```

超过 2 MiB 或判定为二进制时 `content` 为空，并带 `tooLarge: true` 或 `binary: true`。

### PUT /api/config/file

```json
{"path": "config/aaa.cfg", "content": "…", "note": "改了个参数"}
```

成功返回 `{"ok":true,"historyId":"…"}`。覆盖前的内容进历史，可在 Config 页查看和恢复。

内容超过 2 MiB 返回 413 `{"error":"内容太大（上限 2 MB）"}`。

### GET /api/config/strategy

```json
{
  "overrides": [{"path": "config/aaa.cfg", "mode": "union", "linePrefix": "", "keyStyle": ""}],
  "dirs": [ … ],
  "overridableDirs": ["config"]
}
```

`dirs` 是叠加覆盖后的生效规则。

### PUT /api/config/strategy

```json
{"path": "config/aaa.cfg", "mode": "line-union", "linePrefix": "key_", "keyStyle": "prefix"}
```

`mode` 取 `shared` 时表示清除该文件的覆盖。

约束：只能给 `authoritative` + `mirror` + 非 `perAccount` 目录**下面**的文件或目录设策略，顶层目录本身不能设；同一分支不允许嵌套两层策略。

成功返回 `{"ok":true,"overrides":[…],"dirs":[…],"seeded":{"profiles":1,"files":0},"removed":[]}`。

`seeded` 表示切换策略时给已有账号目录铺底的份数。

错误：400 `mode 只能是 shared / union / line-union`、400 `「按键行」取键方式必须填行前缀（例如 key_）`、404 `仓库里没有「xxx」`。

## 回收站与历史

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/recycle` | 列表与配额设置 |
| POST | `/api/recycle/:id/restore` | 恢复 |
| DELETE | `/api/recycle/:id` | 彻底删除 |
| POST | `/api/recycle/purge` | 清空 |
| PUT | `/api/recycle/settings` | 改配额 |
| GET | `/api/history?path=` | 某文件的历史版本 |
| GET | `/api/history/:id/content` | 取历史版本内容 |
| POST | `/api/history/:id/restore` | 恢复到该版本 |

### GET /api/recycle

```json
{
  "items": [{"id":"…","path":"mods/x.jar","kind":"mod","size":123456,
             "deletedAt":"2026-11-13T10:00:00.000Z","deletedBy":"admin","note":""}],
  "settings": {"recycleKeepDays":30,"recycleKeepBytes":2147483648,
               "historyKeepDays":30,"historyKeepBytes":2147483648,"usedBytes":1048576}
}
```

`kind` 取值 `mod` / `file`。回收站与版本历史分别有天数与容量两道上限，超出的按时间淘汰。

### POST /api/recycle/:id/restore

成功返回 `{"ok":true,"path":"mods/x.jar"}`。原路径已有同名文件时会被历史覆盖一次。找不到返回 404 `{"error":"找不到或已失效"}`。

### PUT /api/recycle/settings

```json
{"recycleKeepDays": 30, "recycleKeepBytes": 2147483648,
 "historyKeepDays": 30, "historyKeepBytes": 2147483648}
```

为兼容旧调用，`keepDays` / `keepBytes` 会被当作 `recycleKeepDays` / `recycleKeepBytes` 读取。返回体与 `GET /api/recycle` 相同。

### GET /api/history?path=config/aaa.cfg

```json
{"items": [{"id":"…","path":"config/aaa.cfg","version":3,"size":2048,
            "savedAt":"2026-11-13T10:00:00.000Z","savedBy":"admin","note":"改了个参数"}]}
```

### GET /api/history/:id/content

直接返回文件字节，`Content-Type: application/octet-stream`，`Content-Disposition: attachment` 带原始文件名。找不到返回 404。

### POST /api/history/:id/restore

成功返回 `{"ok":true,"path":"config/aaa.cfg"}`。

## 清单、同步与实例

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/manifest/refresh` | 强制重建清单 |
| GET | `/api/sync/preview` | 与实例的差异清单 |
| POST | `/api/sync/apply` | 执行同步 |
| POST | `/api/instance/adopt` | 把服务端自有文件收进权威库 |
| GET | `/api/instance/status` | 实例状态 |
| POST | `/api/instance/restart` | 重启实例 |

### POST /api/manifest/refresh

清缓存并重扫，返回 `{"ok":true,"version":42}`。

这个接口**只重建清单、不发号**：版本号数字取自当前状态，不会因为调用它而加 1。它用于「有人绕过管理台直接改了库」的场景——手工 `cp` 进去的文件不会触发 `bumpVersion`，点一下这里能立刻让清单看到它们；真正把新版本推给客户端靠的是发号，而发号在日常的每个写库动作里都会自动发生，并且会一并清掉清单缓存，所以**平时不需要点刷新**。绕过管理台改库的发号由启动时的漂移检测兜住，见 `docs/ARCHITECTURE.md` 的「版本号与内容指纹」。

### GET /api/sync/preview

未配置实例时返回：

```json
{"configured": false, "instanceRoot": "", "dirs": [],
 "totals": {"adds": 0, "updates": 0, "removes": 0, "unchanged": 0},
 "adds": [], "updates": [], "removes": [], "skippedAdds": [], "skippedRemoves": []}
```

已配置时 `configured` 为 true，`dirs` 是每条规则的明细：

```json
{
  "configured": true,
  "instanceRoot": "/mcs-instance",
  "dirs": [
    {"path": "mods", "target": "/mcs-instance/mods", "synced": true,
     "adds": ["AAA-1.0.jar"], "updates": [], "removes": ["旧.jar"],
     "unchanged": 230, "skippedAdds": [], "skippedRemoves": [],
     "note": ""},
    {"path": "config", "target": "/mcs-instance/config", "synced": true,
     "adds": [], "updates": [], "removes": [],
     "unchanged": 172, "skippedAdds": [], "skippedRemoves": ["gtit/trade/pages.json"],
     "removesBlocked": "非 mods 目录不允许删除", "note": ""}
  ],
  "totals": {"adds": 1, "updates": 0, "removes": 1, "unchanged": 230},
  "adds": ["mods/AAA-1.0.jar"],
  "updates": [],
  "removes": ["mods/旧.jar"],
  "skippedAdds": [],
  "skippedRemoves": []
}
```

`totals` 与四个顶层数组是给界面直接用的汇总，路径都带目录前缀。

`skippedAdds` 对应 `syncAdds:false`：实例上没有的文件不新增。`skippedRemoves` 有两种来源：一是 `syncRemoves:false` 的配置选择，二是**非 `mods` 目录的硬规则**——后者会在该目录的明细里额外带上 `"removesBlocked": "非 mods 目录不允许删除"`，用来区分「你选了不删」和「系统不让删」。前端据此把后者展示成「服务端自有文件，不同步也不删除」。

只有 `tier=authoritative` + `mode=mirror` + `owner` 不是 `client` + 非 `perAccount` 的规则参与同步。`mods` 目录里类型为 `client` 的 jar 跳过。

### POST /api/sync/apply

无请求体，内部重新取一次差异再执行。

成功返回 `{"ok":true,"added":3,"updated":2,"removed":1,"failed":[],"version":42}`。

有失败时返回 `{"ok":false,…,"failed":[{"path":"mods/x.jar","error":"…"}],"rolledBack":true}`：只要有一条失败就立即停止，已改动的按备份回滚。`failed` 非空返回 500，为空返回 400。

覆盖与删除前，旧内容备份到 `data_dir/mcs-backup/`。

### POST /api/instance/adopt

把实例上「服务端自有、不同步也不删除」的文件收进权威库，之后它们会像其它文件一样下发给客户端。

```json
{"paths": ["config/gtit/trade/pages.json"], "confirm": false}
```

`paths` 必须是用仓库根写法的相对路径（带目录前缀，如 `config/gtit/trade/pages.json`）。`confirm` 省略即 false。

只接受当前预览里出现在 `skippedRemoves` 的路径——也就是 `skippedRemoves` 里列出来的那些。不在清单里的路径会被拒，因为「收进库」只允许作用于同步流程明确不会碰的文件。

```json
{"ok": true,
 "adopted": ["config/gtit/trade/pages.json"],
 "needsConfirm": [],
 "unchanged": [],
 "failed": [],
 "version": 43}
```

- `adopted`：仓库里新建或（`confirm:true` 时）覆盖成功的。
- `needsConfirm`：仓库里已有同名文件且内容不同，`confirm` 为 false 时不覆盖，列在这里等确认。
- `unchanged`：两边内容相同，什么都没做。
- `failed`：`[{"path": "…", "error": "…"}]`，逐条原因（`path not adoptable` / `路径越界` / `实例上找不到这个文件`）。
- `version`：本次若真有文件收进库，版本号 +1（`bumpVersion("adopt")`）；全是 `unchanged` 时不变。

错误响应：

| 状态 | 条件 | body |
| --- | --- | --- |
| 400 | `paths` 不是数组或为空 | `{"error": "paths 必须是非空数组"}` |
| 400 | `paths` 里有非字符串 | `{"error": "paths 里必须都是字符串"}` |
| 400 | 超过 200 条 | `{"error": "一次最多收 200 个文件"}` |
| 400 | 一条都没成（全 `failed`） | `{"ok": false, …, "failed": [...]}` |
| 401 | 未登录 | 见「认证」 |

限制：单次最多 200 条；只按文件收，不提供按目录批量；收进库后要删除仍走回收站。

### GET /api/instance/status

```json
{"running": true, "configured": true, "panelConfigured": true,
 "instanceRoot": "/mcs-instance", "raw": { … }}
```

`configured` 表示实例目录已配置，`panelConfigured` 表示面板 API 已配置。`raw` 是面板返回的原始 JSON，未配置时为 null。

### POST /api/instance/restart

成功返回 `{"ok":true,"message":"实例已重启并回到运行状态","confirmed":true}`。

下发成功但 45 秒内没等到实例恢复运行时，`ok` 仍为 true，`confirmed` 为 false，`message` 说明需要到面板确认。

面板返回非 200 时返回 `{"ok":false,"message":"重启失败：<面板给的中文错误>"}`。此时 `message` 是错误说明，不要当成功回执。

## Agent 包与客户端

| 方法 | 路径 | 认证 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/agent/version` | 无 | 最新包元信息 |
| GET | `/api/agent/latest.jar` | 无 | 最新包字节 |
| GET | `/api/agent/prelaunch?os=&serverUrl=` | 无 | 预启动脚本 |
| GET | `/api/agent/install?os=&serverUrl=` | 无 | 安装脚本 |
| GET | `/api/agent/setup.ps1` | 无 | 接入器 PowerShell 主体（不含令牌） |
| GET | `/api/agent/setup.cmd` | 需要 | 带服务地址与提交令牌的接入器 cmd，下载为 `mcsync-setup.cmd` |
| GET | `/api/agent` | 需要 | 最新包与客户端列表 |
| GET | `/api/agent/clients` | 需要 | 客户端列表 |
| DELETE | `/api/agent/clients/:machine` | 需要 | 删一台机器的记录 |
| POST | `/api/agent/upload` | 需要 | 上传新包 |
| GET | `/api/agent/download` | 需要 | 下载当前包 |

### GET /api/agent/version

```json
{
  "version": "0.4.0",
  "sha256": "…",
  "size": 103104,
  "uploadedAt": "2026-11-14T01:00:00.000Z",
  "url": "/agent/latest.jar",
  "prelaunch": "/api/agent/prelaunch"
}
```

还没有上传过包时返回 404 `{"error":"还没有发布 agent 包"}`。引导壳与 `doctor` 都靠这个接口判断是否有新版。

### GET /api/agent/prelaunch?os=windows

返回 `text/plain; charset=utf-8`，`Content-Disposition: inline`。`os` 取 `windows` 或 `linux`，其它值按 Linux 处理。

`serverUrl` 可选，缺省时按 `X-Forwarded-Proto` / `X-Forwarded-Host` / `Host` 拼出当前服务地址。

脚本内容保证永远以 0 退出，同步失败不影响游戏启动。

脚本调用的是 agent 的 CLI `sync`，只做对齐，不做上交：CLI 跑完即退出进程，不注册 shutdown hook。
需要退出游戏时上交并集档时，客户端要走 `-javaagent`，那是启动器 JVM 参数的事，与本端点无关。

### GET /api/agent/install?os=windows

同样返回 `text/plain`。内容是把这个服务地址、令牌与配置一起装好的一次性命令，可直接粘进 PowerShell 或 bash。

脚本只落上面那条预启动命令接法：下载 jar、写配置、取回预启动脚本，然后打印两种接入方式的提示。
它不改 `instance.cfg`，也不写 `-javaagent`。

### GET /api/agent

```json
{
  "latest": {"version":"0.4.0","sha256":"…","size":103104,"uploadedAt":"2026-11-14T01:00:00.000Z"},
  "clients": [
    {"machine":"DESKTOP-ABC","profile":"Fgod","agentVersion":"0.4.0",
     "lastSeen":"2026-11-14T01:30:00.000Z","platform":"win32","packName":"GTNH 2.9.0","outdated":false}
  ]
}
```

`latest` 未上传过时为 null。`outdated` 由当前最新版本实时比较得出，不存在库里。

客户端信息来自客户端拉清单时带的请求头：

```
x-agent-version: 0.4.0
x-agent-machine: DESKTOP-ABC
x-agent-platform: win32
x-agent-pack: GTNH 2.9.0
```

### DELETE /api/agent/clients/:machine

成功返回 `{"ok":true}`。没有这台机器的记录返回 404 `{"error":"没有这台机器的记录"}`。

### POST /api/agent/upload

`multipart/form-data`，字段 `file` 与 `version`。

返回 `{"ok":true,"latest":{…}}`。上传成功后客户端下次拉清单会看到新版本号。

### GET /api/agent/download

返回 jar 字节，附件名固定为 `gtnh-sync-agent.jar`。

## 上传与体积限制

| 项 | 上限 |
| --- | --- |
| 单次上传文件 | 512 MiB |
| 单次 multipart 文件数 | 1 |
| 单次 multipart 字段数 | 20 |
| config 文件在线编辑 | 2 MiB |
| 客户端上交请求体 | 1 GiB（解压后 4 GiB） |
