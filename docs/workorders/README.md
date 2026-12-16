# 工单说明（ServerSync P1 止血批）

写给：DSH（实现方）
验收：Hermes
依据：`需求确认书_V2.1`（`/opt/data/notes/gtnh-sync/需求确认书_V2_20261125.md`，另有一份内容相同的副本由 Hermes 放到 `docs/`）

## 顺序（按依赖排，前一张不绿不要开下一张）

| 序 | 工单 | 依赖 | 位置 |
|---|---|---|---|
| 1 | `WO-01-非mods目录禁删.md` | 无 | 服务端 + 前端 |
| 2 | `WO-03-版本号自动.md` | WO-01（同一批改动，避免 rebase 冲突） | 服务端 + 前端 |
| 3 | `WO-02-服务端自有文件收进库.md` | WO-03 的 `bumpVersion` | 服务端 + 前端 |
| 4 | `WO-04-agent-mods阻塞与fail-closed.md` | 无（独立，可并行） | agent（Gradle） |
| 5 | `WO-05-清单缓存失效.md` | WO-03（同一个 `bumpVersion`） | 服务端 |
| 6 | `WO-06-客户端删除权只给mods.md` | WO-01 | agent |
| 7 | `WO-07-union退出上传与本地较新保护.md` | 无（独立） | agent（Gradle） |

## 全局硬约束

1. **不改清单协议**：`protocol` 仍为 2，`/manifest` 结构不变。
2. **不改已有规则字段语义**：`tier` / `owner` / `mode` / `perAccount` / `linePrefix` / `keyStyle` / `exclude` 一个都不许改名或改含义；新增字段只能用缺省值保证向后兼容。
3. **单测必须全绿**：服务端 `npm test`（当前基线见提交即可，不许减少用例数）；前端 `npm run build` 必须过；agent `gradle test` 必须过。少一条都不算完成。
4. **提交信息用 `WO-xx: <一句话>` 前缀**，一张工单一个提交（前端与后端可拆两个，但都要带同一 WO 前缀）。不许 `--force` 推。
5. **不许动 E3**：`/opt/mc-sync`、`/srv/gtnh-sync`、`/etc/mc-sync` 一行都不许改，部署与真机验收由 Hermes 执行。
6. **不许删已有文档**，也不许改 `README.md` / `README.en.md` 的功能描述之外的东西。
7. **每张工单交付时必须附**：改了哪些文件、加了几条测试、`npm test` 的末行原文、`npm run build` 结果、以及一张工单要求的「证据」（单测名或接口响应片段）。

## 共同背景（每张工单都成立）

2026-11-25 发生过两次真实事故：

- 客户端启动时删了玩家机器上 7294 个文件（库里缺、客户端有的 config 被 mirror 当成多余）。
- mods 删除被文件锁挡住后静默失败，同一个 modid 两份 jar 共存，下次启动 Forge 报重复 mod。

P1 的目标是把这两类事故变成「不可能发生」，不是「尽量少发生」。

# 第二批：同步器（启动前同步）

依据：`docs/需求确认书_同步器_V1.1.md`（NAS 原文 `/opt/data/notes/gtnh-sync/同步器需求确认书_V1.1_20261209.md`）。
验收：Hermes。

## 顺序（前一张不绿不要开下一张）

| 序 | 工单 | 依赖 | 位置 |
|---|---|---|---|
| 8 | `WO-08-启动前sync入口.md` | 无 | agent |
| 9 | `WO-09-config白名单与键级差异.md` | WO-08 | 服务端 + agent |
| 10 | `WO-10-启动前上传个人数据.md` | WO-08 | agent |
| 11 | `WO-11-同步失败弹窗.md` | WO-08 | agent |
| 12 | `WO-12-Prism集成与安装器.md` | WO-08、WO-11 | agent + 脚本 |
| 13 | `WO-13-管理台前端重做.md` | WO-09 | 前端（Vue） |
| 14 | WO-14-文案收口.md | WO-08、WO-11 | agent |

前端页面统一在 WO-13 实现，视觉基准是 `docs/mockups/sync-panel-v1.html`。WO-09 只交付接口，不碰 `packages/web`。

## 第二批全局约束

1. 不改清单协议版本（`protocol` 仍为 2）；新字段只能以缺省值保证向后兼容。
2. 不改现有规则字段语义（`tier` / `owner` / `mode` / `perAccount` / `exclude` 等）。
3. 单测必须全绿：服务端 `npm test`、前端 `npm run build`、agent `gradle test`。用例数不少于动工前基线。
4. 提交信息用 `WO-xx: <一句话>` 前缀，一张工单一个提交，不许 `--force` 推。
5. 不许动 E3（`/opt/mc-sync`、`/srv/gtnh-sync`、`/etc/mc-sync`）。部署与真机验收由 Hermes 执行。
6. 不许删已有文档。
7. 交底口径与第一批相同：改了什么文件、加了几条测试、`npm test` 末行原文、一张工单要求的证据。

## 本期的边界

- 保留现有 agent 的 javaagent 用法不动；同步器与它可以并存。
- 不改 Prism Launcher 源码。
- 不做多整合包切换。
- 丙类内容（txloader、betterquesting、其余整合包原件）一律不碰。

# 第三批：上传时机与接入器（WO-15 ~ WO-17）

依据：2026-12-15 用户实测反馈与拍板（`agent.log` 证据见 WO-15 正文）。
验收：Hermes。

## 顺序

| 序 | 工单 | 依赖 | 位置 |
|---|---|---|---|
| 15 | `WO-15-启动前上传后刷新清单.md` | 无 | agent |
| 16 | `WO-16-退出后只上传.md` | WO-15（同一文件，按顺序做） | agent + 接入器模板 |
| 17 | `WO-17-接入器持久入口与停用恢复.md` | WO-16 的 `mcsync-postexit.cmd` 模板 | 服务端 `agentSetup.ts` + PS 脚本 |
| 18 | `WO-18-下发脚本改ANSI编码.md` | WO-17 | 服务端 `agentSetup.ts` + 路由 + 包装器模板 |

## 全局约束（同第二批第 1–7 条）

不改清单协议版本；不改规则字段语义；单测全绿（服务端 `npm test`、前端 `npm run build`、agent `gradle test`）且用例数不少于基线；提交信息 `WO-xx:`，一单一提交，不许 `--force`；不动 E3；不删已有文档；交付附改动文件、新增用例、测试末行原文与工单要求的证据。

## 本批边界

- 上传只针对乙类个人数据（地图、NEI 书签、options.txt 键位行）；config 仍归服务端权威，客户端上传一律被拒，别改这条。
- 退出后命令只上传，不做下载/删除/合并（用户 2026-12-15 拍板）。
- 工具形态用 cmd + PowerShell WinForms，不做 exe。
- 两台机器升级（0.6.2 + 新接入器）由 Hermes 部署与真机验收。
