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
