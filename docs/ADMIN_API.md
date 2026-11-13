# 管理台接口契约（/api/*）

> 前端与后端按此实现，谁也别自作主张改字段。认证：cookie（`mcsync_admin`），除 `/api/login`、`/api/session` 外都要带。
> 返回一律 JSON；出错 `{ "error": "..." }` + 相应状态码（400 参数错 / 401 未登录 / 404 没有 / 409 冲突）。

## 认证

| 方法 | 路径 | 请求 | 回应 |
|---|---|---|---|
| POST | `/api/login` | `{"token":"..."}` | `{"ok":true}`（Set-Cookie） |
| POST | `/api/logout` | — | `{"ok":true}` |
| GET | `/api/session` | — | `{"authed":true/false}` |

## 总览

| GET | `/api/overview` | — | `{"version":N,"mods":N,"configFiles":N,"repoBytes":N,"lastSubmit":{"at":..,"profile":"Fgod"},"recycle":{"count":N,"bytes":N},"instance":{"running":true}}` |

## Mods

| 方法 | 路径 | 请求 | 回应 |
|---|---|---|---|
| GET | `/api/mods` | `?q=&type=` | `{"items":[ item ]}` |
| PATCH | `/api/mods/:file` | `{"name"?,"desc"?,"type"?}` | `{"item": item}` |
| DELETE | `/api/mods/:file` | — | `{"ok":true,"recycleId":"..."}` |
| POST | `/api/mods/upload` | multipart: `file`(必), `name?`, `desc?`, `type?` | `{"item": item, "detected":{"name":..,"desc":..}}` |

`item` = `{"file":"AAA-1.0.jar","dir":"mods","name":"...","desc":"...","type":"both|server|client","size":N,"sha256":"...","mtime":"ISO","uploadedAt":"ISO","hasHistory":true}`

- 类型三档：`both`(两边都要,默认) / `server`(服务端也要) / `client`(只有客户端)。
- 上传不填 name/desc 时，后端尽力从 jar 里读（fabric.mod.json → mcmod.info → META-INF/MANIFEST.MF）。
- 「28 个纯客户端 mod」预置在服务端配置里，命中即默认 `type=client`。

## 其它目录

| 方法 | 路径 | 请求 | 回应 |
|---|---|---|---|
| GET | `/api/dirs` | — | `{"dirs":[{"path":"resourcepacks","tier":"authoritative","owner":"both","mode":"mirror","fileCount":N,"bytes":N}]}` |
| GET | `/api/tree` | `?dir=<dir>` | `{"dir":"...","entries":[{"path":"repo-相对路径","name":"x.png","size":N,"mtime":"ISO","sha256":"..."}]}` |
| POST | `/api/dirs/upload` | multipart: `dir`, `file`, `subdir?` | `{"ok":true,"path":"..."} ` |
| DELETE | `/api/dirs/file` | `?path=<repo相对路径>` | `{"ok":true,"recycleId":"..."}` |

## Config 在线编辑

| 方法 | 路径 | 请求 | 回应 |
|---|---|---|---|
| GET | `/api/config/tree` | `?path=<仓库相对目录，可省>` | `{"path":"config/gtnh","entries":[{"path":"config/gtnh/x.cfg","name":"x.cfg","isDir":false,"size":N,"mtime":"ISO","strategy":"shared|union|line-union","strategyInherited":false,"linePrefix":"","keyStyle":"prefix|option"},{"path":"config/gtnh/sub","name":"sub","isDir":true,"size":0,"mtime":null,"strategy":"union","strategyInherited":true}]}` |
| GET | `/api/config/file` | `?path=config/x.cfg` | `{"path":..,"content":"...","size":N,"mtime":..,"binary":false}` |
| PUT | `/api/config/file` | `{"path":"config/x.cfg","content":"...","note"?}` | `{"ok":true,"historyId":"..."}` |
| GET | `/api/config/strategy` | — | `{"overrides":[{"path":"config/Waila.cfg","mode":"line-union","linePrefix":"","keyStyle":"option"}],"dirs":[...生效的目录规则...],"overridableDirs":["mods","config","resourcepacks","scripts"]}` |
| PUT | `/api/config/strategy` | `{"path":"config/Waila.cfg","mode":"shared|union|line-union","linePrefix"?,"keyStyle"?}` | `{"ok":true,"overrides":[...],"dirs":[...],"seeded":{"profiles":["Fgod"],"files":2},"removed":{...}|null}` |

- **目录树按目录懒加载**：不带 `path` 只返回各 config 目录**顶层**的直接子项；带 `path` 返回该目录的**直接子项**（不递归）。前端点开一级才拉一级——config 全量 1.5 万文件，一次递归读全树要几十秒。
  - `isDir=true` 的项可以再带 `path` 展开；目录不给 `mtime`（列表时不做 stat，省上万次系统调用）。
  - 目录排序：目录在前、再按名字。
  - 出错：400（`path` 不在 config 目录下 / 不是目录 / 非法路径）、404（没有这个目录）。
- 只允许改 `config/` 下的文本文件（含 service config 目录，见配置里的 `config_dirs`）。
- 保存前自动留旧版（进历史）；二进制/超大文件（>2MB）返回 `binary:true` 只读。

### config 同步策略（全服统一 / 每人一份 / 按项合并）

- **`shared`（默认，保持现状）**：不写 override，就是 `config.json` 里那条 `authoritative`+`mirror` 规则→服务端唯一真相，客户端改了会被覆盖回去。
- **`union`（每人一份）**：给该路径生成一条 `union`+`perAccount` 规则，落到 `profiles/<档案>/<路径>`；各档案各存一份、互不覆盖（客户端本地多出来的文件只跳过不删，退出时上交）。目录和单个文件都可以。
- **`line-union`（按项合并）**：**只能给单个文件**用。服务端按行取键合并，落到 `profiles/<档案>/<目录>/<名>.key.txt`；客户端把服务端那几行合并进本地文件（别的行原样不动）。
  - `keyStyle=option`（默认）：行以 `linePrefix` 开头时，键 = **第一个 `=` 之前**那段（没有 `=` 才退回 `:` 之前）——适合 Forge 的 `B:名=值` 和普通 `名=值`；`linePrefix` 留空 = 不限行首。
  - `keyStyle=prefix`：行以 `linePrefix` 开头时，键 = 第一个 `:` 或 `=` 之前那段（现状 `options.txt` 的 `key_`）；此风格**必须给 linePrefix**。
  - 取键前先去行首空白（Forge 的 cfg 选项是缩进的）；服务端 `core.ts` 的 `keyOf` 与 agent 的 `OptionsKeyMerger.keyName` 必须保持同一套规则。
- **生效与落点**：父规则自动把被覆盖的下层写进 `exclude`（`<path>/**`，单文件则排除该文件本身；基准是仓库相对路径），避免同一批文件在清单里出现两次。策略存在管理台数据仓（`meta.json` 的 `strategies`），改完立即 `invalidateManifest()`，不用重启。
- **切换时铺底**：切到 `union`/`line-union` 时，按**切换前那份全服统一内容**给每个已有档案目录写一份初始副本（`union` 整份复制、`line-union` 抽键行）；只补缺、不覆盖已有文件。改回 `shared` 时 `profiles/` 下的副本留着不删（对同步无影响）。
- **限制**：不允许嵌套（一条路径的上级或下级已设策略就报 400，上层那条说了算）；顶层目录本身（如 `config`）不能设——只能给它的下层路径设；非「全服统一」类目录（如 `custom`/`serverutilities` 这种 pack 自己管的）不参与。


## 回收站

| 方法 | 路径 | 请求 | 回应 |
|---|---|---|---|
| GET | `/api/recycle` | — | `{"items":[{"id":..,"path":..,"kind":"mod|file","size":N,"deletedAt":..,"deletedBy":..,"note":..}],"settings":{"keepDays":30,"keepBytes":2147483648,"usedBytes":N}}` |
| POST | `/api/recycle/:id/restore` | — | `{"ok":true,"path":..}` |
| DELETE | `/api/recycle/:id` | — | `{"ok":true}` |
| POST | `/api/recycle/purge` | — | `{"ok":true,"removed":N}` |
| PUT | `/api/recycle/settings` | `{"keepDays":N,"keepBytes":N}` | `{"settings":{...}}` |

## 版本历史

| 方法 | 路径 | 请求 | 回应 |
|---|---|---|---|
| GET | `/api/history` | `?path=<repo相对>` | `{"items":[{"id":..,"path":..,"version":N,"size":N,"savedAt":..,"savedBy":..,"note":..}]}` |
| GET | `/api/history/:id/content` | — | 原文件字节（用于对比/预览） |
| POST | `/api/history/:id/restore` | — | `{"ok":true,"path":..}` |

## 清单刷新 / 同步到 MC 服务端 / 实例

| 方法 | 路径 | 请求 | 回应 |
|---|---|---|---|
| POST | `/api/manifest/refresh` | — | `{"ok":true,"version":N}` |
| GET | `/api/sync/preview` | — | `{"target":{...},"adds":[...],"updates":[...],"removes":[...],"unchanged":N,"configSkippedAdds":[...],"configSkippedRemoves":[...]}` |
| POST | `/api/sync/apply` | — | `{"ok":true,"added":N,"updated":N,"removed":N,"version":N}` |
| GET | `/api/instance/status` | — | `{"running":true,"instance":"...","mcVersion":"..."}` |
| POST | `/api/instance/restart` | — | `{"ok":true,"message":"..."}` |

- `sync/apply` 处理「两边都要 + 服务端也要」的 mod（新增/覆盖/删除），以及 `config/` 里**两边都有的文件**（只覆盖，不新增不删除）。
- 仓库 `config/` 是客户端全量（上万文件），服务端 `config/` 是它的子集 + 若干服务端专属文件；所以 config 不整树镜像：服务端没有的进 `configSkippedAdds`（不推），服务端独有的进 `configSkippedRemoves`（不动）。
- 被覆盖/删除的实例文件先留底（`mcs-backup/`）。

### 重启按钮怎么接 MCSManager

`instance/*` 走 MCSManager **面板**的 API（不是 daemon 的端口）：

1. 面板里开 API 接口（系统配置 `enableApiKey` = true），给账号生成一把 API Key；
2. 配置里填 `mcs.baseUrl` = 面板地址（如 `http://127.0.0.1`）、`mcs.apiKey` = 那把 Key、`mcs.daemonId` = 节点 ID、`mcs.instanceUuid` = 实例 ID。

实现要求（少一个就 403）：`apikey` **必须走 URL 查询参数**，并且请求头必须带
`X-Requested-With: XMLHttpRequest` 和 `Content-Type: application/json; charset=utf-8`。
成功返回 `{"status":200,"data":true}`；失败时 `data` 是个中文错误串——**别拿 `data` 非空当成功**，只认 `status===200`。

## Agent 包

| 方法 | 路径 | 请求 | 回应 |
|---|---|---|---|
| GET | `/api/agent` | — | `{"latest":{"version":"0.3.0","sha256":..,"size":N,"uploadedAt":..},"clients":[{"machine":"..","profile":"..","agentVersion":"..","lastSeen":..}]}` |
| POST | `/api/agent/upload` | multipart: `file`(jar), `version` | `{"ok":true,"latest":{...}}` |
| GET | `/api/agent/download` | — | 最新 agent jar 原始字节 |

客户端版本上报：agent 每次 `/manifest` 请求带 `X-Agent-Version` 头 + `?machine=<主机名>`，服务端记下（内存 + 落盘）。

对外两个公开端点（自更新壳用，不走登录）：`GET /agent/version` → `{version,sha256,size,uploadedAt}`；`GET /agent/latest.jar` → jar 字节。
管理台的「上传并发布」= `POST /api/agent/upload`，**传上去就是对所有客户端发布**（它们下次启动按 sha256 自己换）。

## 静态与健康

- `GET /health`、`GET /manifest`、`GET /f/*`、`POST /submit` = 客户端同步接口（协议 2，见 ARCHITECTURE.md）。
- 管理台前端构建产物由本服务在 `/` 下发（SPA，未命中路径回退 index.html）。
