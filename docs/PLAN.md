# 里程碑

> 打勾 = 已做并验证。每步做完在对应行填日期 + 结果。

## M1 仓库骨架 + 架构/接口契约
- [x] 新建 `mc_sync_server` 仓库、目录、LICENSE（GPL-3.0）、README、.gitignore
- [x] `docs/ARCHITECTURE.md`（接口契约）、`docs/SPEC.md`（需求说明书）、`docs/PLAN.md`

## M2 服务端同步核心（Python → Node 迁移）
- [x] `packages/server`：config / core（manifest + submit + keyline 合并 + 快照 + 路径防护）/ server（Fastify 路由）
- [x] 24 单测全绿（tsx --test）
- [x] `tsc` 编译通过
- [x] 本地端到端冒烟：起真进程打真接口，`/health` `/manifest` `/f/` 200/404/403 全对（顺带修掉「启动完就 process.exit」的入口 bug；补了 CLI 集成测试，现 25 单测全绿）
- [x] 真机冒烟比对（用真实 GTNH 仓库 + 真 agent，与旧 Python 服务逐条比对 /manifest、/f/、/submit）——2026-10-18：清单 15996 文件零差异；真 agent `/submit` 实测 `HTTP 200 {"ok":true,...,"accepted":[...]}`

## M3 管理台后端
- [x] 元数据存储（mods 字段；预标 28 个纯客户端 mod 走 `admin.client_only_mods`）
- [x] 上传（mods 自动读 jar 名字/简介，读 mcmod.info / fabric.mod.json）、删除→回收站、类型三档
- [x] 刷新清单、同步到 MC 服务端（mods+config，先给 diff 再执行；复制保留时间戳）
- [x] config 在线编辑（留旧版可还原）
- [x] 其它目录浏览/上传/删除
- [x] 回收站（按时间 + 按大小配置化）、版本历史/还原
- [x] agent 包管理（上传/版本/公开取包端点）+ 客户端版本上报
- [x] 口令登录（cookie）
- [x] 重启 MC 服务端实例（MCSManager API）
- [x] 14 单测（与同步 26 个合计 40 全绿）

## M4 管理台前端（Vue 3）
- [x] 四页（Mods / Config / 其它目录 / 回收站）+ 动作（上传/同步/重启/历史）+ 登录页
- [x] Element Plus + CodeMirror；Vite 构建成静态文件由服务端发；真浏览器联调四页全通过

## M5 客户端 Java agent
- [x] 迁入 `packages/agent`（独立 Gradle 工程，只依赖 minimal-json）
- [x] 自更新壳 `packages/agent-bootstrap`（B 方案，断网兜底）+ 版本上报（`X-Agent-Version` / `?machine=`）
- [x] 在 PC 上构建：agent 编译 + 67 测试全绿；自更新壳 javac 通过
- [x] 真机冒烟：台式机已挂自更新壳跑真同步（2026-10-18：壳自动升到 0.3.0、同步 + `/submit` 200；断网兜底也验了：连不上服务端就用本地 jar 照常进游戏）。笔记本离线，待开机
- [x] 0.3.1：修档案名判定（stdin 里不认识的账号值不再当档案名用，改以 Prism 账号库为准）——真实启动实测 stdin 那个位置是占位垃圾值 `param`，曾导致两台机器串进同一档案

## M6 部署与验收
- [x] Dockerfile + compose + systemd unit + 配置样例（`deploy/`）
- [x] E3 并排试跑（38081）：真机比对清单逐条一致；管理台后端+前端接口走通；实例目录授权（User=root）；MCSManager key 已接
- [x] 中英文 README（README.md + README.en.md）
- [x] 重启按钮打通 MCSManager：走**面板** API（默认 80 端口）+ `apikey` 走 URL 参数 + 必带 `X-Requested-With: XMLHttpRequest`、`Content-Type: application/json; charset=utf-8`；只认 `status===200`
- [x] 整轮验收：E3 并排试跑全通；台式机已切到新服务端（38081）。**笔记本仍指旧 38080**——老服务保留到笔记本换过来为止

## M7 下一批（2026-10-18 用户提出，待开工）

- [x] **Config 页性能**：`GET /api/config/tree` 原来一次性递归读全树（1.5 万文件），实测一轮 **40 多秒**。已改成**按目录懒加载**（`?path=<目录>`，点开一级读一级；不带 `path` 只读顶层）——2026-10-18 做完并**已部署 E3**：
  - 本机真浏览器（1.6 万文件测试库）：首屏 1 个请求、顶层 200 项、8ms/14KB，页面加载 209ms；逐级点开每级 6~8ms，深三层正常，收起重开走缓存不重复请求。
  - E3 真库（15731 文件）：顶层 **279 项 / 4ms / 32KB**（旧接口同库 0.14s / 4.1MB）；二层 2ms；越界 400 / 不存在 404 / 非目录 400 全对。
  - 回归：部署前后 `/manifest` 指纹逐字节一致（default 15996 文件、Fgod 17177 文件、dirs 全 7 条）——客户端同步那半没被碰。
  - 回退包（E3 `/tmp/mcsync-rollback/old-20261018-221245.tgz`，旧 dist+web）。
  - 验证通道备注：容器里够不到 E3（只经主力机 SSH 跳板），`scripts/e3_tunnel.py` 能把 E3 面板搬到 `127.0.0.1:38091` 并自动注入 cookie 供 curl 用；但**浏览器里 SPA 的模块脚本在这条通道上不执行**（新旧两版都这样，是通道限制），要真浏览器点 E3 用本机浏览器直接开。
- [x] **config 的“统一 vs 各人各样”策略**（2026-10-18 完成并**已部署 E3**）：现在 `config/` 整棵树都是“全服统一”（客户端改动会被服务端那份覆盖回去）。但 `config/` 里混着两类文件：模组行为开关（必须统一）与 HUD/界面/布局（本来就该各人各样，如 Waila、Game Info XML）。已做成**可按目录/文件选策略**：全服统一（默认，保持现状）/ 每人一份（union）/ 按项合并（line-union）。
  - 服务端：`admin/strategy.ts`（校验 + 规则叠加 + 切换铺底）、`AdminStore.meta.json` 的 `strategies`、`PUT/GET /api/config/strategy`、树每项带 `strategy/strategyInherited`；父规则自动 `exclude` 被覆盖的下层；`core.setDirs()` 改完立即重建清单（不重启）。`ruleRepoPath` 的 line-union 分支改为**保留目录**（`profiles/<档案>/config/a/b.key.txt`，`options.txt` 仍落 `profiles/<档案>/options.key.txt`）。
  - 按项合并新增 **keyStyle=option**（键 = 第一个 `=` 之前，适配 Forge 的 `B:名=值`；取键前先去行首空白，替换时保留缩进）；默认仍可 `prefix`（`key_` 按键行）。服务端 `keyOf` 与 agent `OptionsKeyMerger.keyName` 同一套规则。
  - 客户端 agent（**0.3.2**，`I:\Git\Temp\mcsync-agent-build` 用主力机 JDK17 + 缓存 gradle 8.14.3 构建）：`optionsRule` 单值 → `keyRules[]` 多值；单文件 union 规则（把某个配置文件设成每人一份）在清单/扫描/上交三处都支持。
  - 服务端单测 **47/47**（新增 6 条策略用例：文件/目录 union、line-union 逐项合并、Forge B: 键、校验、生效规则读取）；前端 `vue-tsc` + 构建通过；**真浏览器点验通过**（切每人一份 → 2 个档案铺底 + 清单落到 `profiles/Fgod/…`、切按项合并 → `.key.txt` 抽出 157 个键、目录继承显示「每人一份 ↑」、改回统一回滚干净）。
  - 分析文档：`notes/gtnh-sync/config策略建议_V1.0.md`（哪些必须全服统一 / 哪些建议每人一份 / 哪些按项合并）。
- [x] **管理台补「Agent 包」页**（2026-10-18 完成并已部署 E3）：上传带版本号的新 jar + 列出每台客户端的版本/档案/最后在线时间。后端 `/api/agent*` 本来就有，只差前端。
  - 新页 `packages/web/src/views/Agent.vue` + 导航「Agent 包」：顶部当前发布（版本/大小/发布时间/sha256 前 12 位 + 下载）、中间上传（选 jar 自动从文件名抠版本号、上传前二次确认）、底部客户端表（版本徽章 最新/旧版/未知、超 48 小时没上线标灰、右上角「N 台还没换新」）。
  - 真浏览器验：文件框喂 0.3.2 jar → 版本号自动填 `0.3.2` → 确认框 → 上传成功、页面 sha256 与本地 `sha256sum` 一致；用真实上报接口造了 3 台客户端，徽章/计数/时间都对。
  - E3 已发布 **0.3.2**（sha256 `66b6334f…`，103,104 字节）：`/agent/version` 与 `/agent/latest.jar` 两条公开端点回读一致；现网两台（ZRP-PC 0.3.1、DESKTOP-D3N2SVD 0.3.0）下次开游戏会自动换。
  - 换包安全性核过：新旧 jar 的 agent 类清单**逐条相同**（26 个类，Premain-Class 一致），新包不引用任何外部类（老的 233KB 那份是「mod jar 兼当 agent」，带 56 个 mod 类和资源；纯 agent 包更小更合适）。
- [ ] 笔记本换壳 + 指向新服务端（待其开机）；之后老 Python 服务端 38080 可下线。

## M8 v0.4.0：通用化 + 可视化配置 + 规范开源（2026-11-14）

本版目标：不再专用于 GTNH，让陌生使用者照文档能部署；同步规则从改 JSON 变成网页里点。

### A. 界面与规则

- [x] 新增「同步规则」页：不加 JSON 也能改 `dirs`，带行内校验（`packages/web/src/views/Rules.vue`，可检查、可恢复 config.json 默认、可看面板覆盖状态）
- [x] 五个内置模板 `gtnh` / `forge-modern` / `fabric` / `vanilla-ish` / `minimal`，可一键套用
- [x] 首次进入引导：没有整合包信息或规则为空时在总览页给出横幅，可一键套模板
- [x] 总览页顶部加整合包信息卡（`packages/web/src/components/PackCard.vue`）
- [x] Agent 页改为每台机器一行，可删离线机器、可复制安装命令、可下载预启动脚本
- [ ] 所有页面显示「未配置」状态：目前 `Mods` 页与总览的实例状态标记会显示，`Config`、`其它目录`、回收站页仍不提示
- [x] 五个模板的后端数据：`packages/server/src/admin/presets.ts`
- [x] 规则接口：`GET/PUT /api/dirs/rules`、`/validate`、`/reset`、`/preset`
- [x] 首次引导所需的 `/api/system`、`/api/pack`

### B. 服务端

- [x] `pack` 字段：整合包名、游戏版本、加载器、加载器版本、备注，只作展示
- [x] `config.json` 升到 v2，旧配置可原样启动；新增字段走默认值
- [x] 环境变量覆盖：`MCSYNC_CONFIG`、`MCSYNC_HOST`、`MCSYNC_PORT`、`MCSYNC_REPO_ROOT`、`MCSYNC_DATA_DIR`、`MCSYNC_SUBMIT_TOKEN`、`MCSYNC_ADMIN_TOKEN`、`MCSYNC_PACK_NAME`、`MCSYNC_WEB_DIST`
- [x] 管理台接口：`/api/system`、`/api/pack`、`/api/dirs/rules` 四个动作、`/api/agent/clients`、`/api/admin/token`
- [x] 公开脚本端点 `/api/agent/prelaunch`、`/api/agent/install`，按 `os` 出对应脚本，内容永远以 0 退出
- [x] 登录限流（默认 10 次 / 300 秒）、会话天数可配（默认 30 天）
- [x] 管理台口令不再默认 `admin`：首次启动随机生成，写 `data/admin/admin.token` 并打印
- [x] 规则校验：路径、枚举、`line-union` 必须有取键方式，重复与重叠给提示

### C. 客户端

- [x] agent 升到 0.4.0，新增命令行：`sync`、`init`、`doctor`、`version`
- [x] 退出码区分：0 成功、1 有失败项、2 配置或参数错、3 服务端不可达（0.5.0 起 javaagent 的 3 也用于 mods 阻塞拦启动）
- [x] `init` 直接生成配置文件，`doctor` 逐项自检
- [x] 上报 `x-agent-platform` 与 `x-agent-pack`，管理台能看到平台与整合包
- [x] agent 升到 0.5.0：启动时序改造，`mods` 在进游戏前阻塞对齐（先删后下），其余目录仍放后台
- [x] mods 删除失败重试 3 次 / 间隔 200 ms，仍失败时按 `modsBlockingFailClosed`（默认开）拦下启动，退出码 `3`
- [x] `pendingDeletes` 落 `stateFile`，下次启动的阻塞阶段最先重试
- [x] 新增配置字段 `modsBlocking`、`modsBlockingSeconds`、`modsBlockingFailClosed`

### D. 部署

- [x] `deploy/Dockerfile` 多阶段构建，非 root（uid 10001），带 `HEALTHCHECK` 打 `/health`
- [x] `deploy/docker-compose.yml` 支持 `.env`，端口默认只绑 `127.0.0.1`
- [x] `deploy/.env.example`
- [x] `scripts/install-server.sh`（Linux）+ `scripts/install-server.ps1`（Windows），幂等，生成随机口令
- [x] `packages/server/src/cli/setup.ts`（`npm run setup`）：生成配置、规则、令牌，带 `--yes` 可无人值守
- [x] `deploy/config.example.json`（容器）与 `deploy/config.bare.example.json`（裸机）分开
- [x] `.dockerignore`
- [x] `scripts/build-release.sh`、`scripts/dev.sh`、`scripts/dev.ps1`

### E. 安全修复

- [x] 认证改为规范化 pathname 精确匹配，修掉 absolute-form 请求绕过
- [x] 路径处理统一走 `normalizeRel` + `validateRel` + `resolveWithin`，不再裸 join
- [x] 全局错误处理：路径类错误返回 400，其它返回 500 且不吐堆栈
- [x] 上交解包加解压上限（1 GiB × 4），超限返回 400
- [x] 口令比较用 `timingSafeEqual`
- [x] 状态文件丢失时版本号从快照文件名恢复，`pruneSnapshots` 不删最新一份
- [x] 回收站与版本历史不删刚写进去的那条，至少保留一条
- [x] 客户端新增 `SafePaths`：删除前用 `toRealPath` 复核真实位置，扫描时跳过链接目录，避免顺着 junction 删到实例外
- [x] 客户端删除只删文件，空目录单独收尾，不整树删

### F. 文档与仓库规范

- [x] `README.md` 与 `README.en.md` 重写：同步机制、容器与裸机两条起步路径、界面表、配置字段表、常用操作表、文档索引
- [x] `docs/ARCHITECTURE.md` 按实际实现重写
- [x] `docs/ADMIN_API.md` 按实际接口重写，标注请求与响应、错误码
- [x] `docs/SPEC.md` 补同步语义：两层 tier、三种 mode、三种策略
- [x] 新增 `CONTRIBUTING.md`：本地跑法、提交信息格式、三条历史提交的改写对照
- [x] 新增 `CHANGELOG.md`（Keep a Changelog）、`SECURITY.md`
- [x] 新增 `.editorconfig`
- [x] `.gitignore` 分组重写
- [x] GitHub Actions：`ci.yml`（服务端 Node 20/22、前端、agent）、`release.yml`（打 tag 出产物与 sha256）
- [x] Issue 模板

### G. 待办

- [ ] 笔记本换壳 + 指向新服务端，老 Python 服务端 38080 下线
- [ ] `Config`、`其它目录`、回收站页补「未配置」提示（当前只有 `Mods` 页与总览状态标记有，同 A 段最后一条）

## M9 上传时机与接入器（WO-15 ~ WO-17，2026-12-15/16）

- [x] WO-15：启动前 `--upload-pending` 上传后刷新清单再规划校验，首次同步即以退出码 0 结束
- [x] WO-16：agent 0.6.2，`sync --upload-only` + `mcsync-postexit.cmd` + `PostExitCommand`；退出后立即上传，下次启动兜底
- [x] WO-17：接入器持久入口与停用恢复（Prism 实例一键装/停用/查看状态）
