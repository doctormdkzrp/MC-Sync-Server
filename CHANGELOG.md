# 变更记录

本文件记录各版本的主要变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。

## [0.6.2] - 2026-12-16

### 新增

- 客户端 `sync --upload-only`：退出游戏后只上传本轮改过的个人数据，不下载、不删除、不合并；结果写 `.mcsync/last-upload.txt`，不覆盖 `last-sync.txt`。
- 接入器新增 `mcsync-postexit.cmd` 模板与 `PostExitCommand` 写入；启动前 `--upload-pending` 继续作为兜底。
- 客户端接入器改为可反复打开的 PowerShell 工具（`mcsync-setup.cmd` + `mcsync-setup.ps1`）：首次双击复制到 `%LOCALAPPDATA%\MCSync` 并创建桌面、开始菜单快捷方式，弹窗枚举 Prism 实例；支持安装/修复 `PreLaunchCommand` 与 `PostExitCommand`、临时停用/恢复同步、查看状态。已有 `agent-config.json` 不覆盖，旧布局 `<实例>\.mcsync\agent-config.json` 自动沿用。

### 修复

- 启动前上传后重新拉取清单再规划校验，一次启动不再因服务端版本变化而校验失败。

## [0.4.0] - 2026-11-14

从 GTNH 专用泛化为通用整合包同步工具，补齐部署与分发的完整链路。

### 新增

- 整合包信息 `pack`：名称、MC 版本、加载器、加载器版本、备注。随清单下发，仅用于展示。
- 内置整合包模板 `gtnh`、`forge-modern`、`fabric`、`vanilla-ish`、`minimal`，可按模板一次生成整套目录规则。
- 管理台「同步规则」页：表格编辑目录规则，保存前校验，可恢复配置文件里的原始规则。
- 管理台总览页加整合包信息卡；整合包或目录规则为空时给出首次使用横幅，可一键套模板。
- Agent 页改为每台机器一行，显示平台与整合包，可删离线机器记录，可复制安装命令与预启动脚本。
- 接口 `GET /api/system`、`GET/PUT /api/pack`、`GET /api/dirs/rules`、`PUT /api/dirs/rules`、`POST /api/dirs/rules/validate`、`POST /api/dirs/rules/reset`、`POST /api/dirs/rules/preset`、`POST /api/admin/token`。
- 接口 `GET /api/agent/clients`、`DELETE /api/agent/clients/:machine`、`GET /api/agent/prelaunch?os=`、`GET /api/agent/install?os=`。后两个为公开端点，返回纯文本脚本。
- agent 拉清单时上报 `x-agent-machine`、`x-agent-platform`、`x-agent-pack`，管理台据此显示每台机器的平台与整合包。
- agent 命令行：`sync`、`init`、`doctor`、`version`，选项 `--config`、`--dry-run`、`--json`，退出码 0/1/2/3。
- 环境变量覆盖：`MCSYNC_CONFIG`、`MCSYNC_HOST`、`MCSYNC_PORT`、`MCSYNC_REPO_ROOT`、`MCSYNC_DATA_DIR`、`MCSYNC_SUBMIT_TOKEN`、`MCSYNC_ADMIN_TOKEN`、`MCSYNC_PACK_NAME`、`MCSYNC_WEB_DIST`。
- 目录规则字段 `syncAdds`、`syncRemoves`、`topLevelOnly`，可分别控制推到实例时是否新增、是否删除、是否只比较顶层文件。
- 管理台登录限流（默认 10 次 / 300 秒）与可配置的会话有效期（默认 30 天）。
- 部署件：多阶段镜像、非 root 运行（uid 10001）、`HEALTHCHECK` 打 `/health`、`.dockerignore`、一键安装脚本。
- `npm run setup`（`packages/server/src/cli/setup.ts`）：生成配置文件、`dirs` 规则、`pack` 段、管理台字段与两个令牌文件；带 `--yes` 时全程不问，可在无人值守环境使用。
- CI 与发布工作流：服务端 Node 20/22 矩阵、前端类型检查与构建、agent 与引导壳的 Gradle 测试，打 tag 时汇总产物并附带校验和。

### 变更

- 版本号统一为 `0.4.0`，同步协议仍为 2。
- 配置文件向后兼容，缺字段走默认值。`dirs` 改为可由管理台整体覆盖。
- 清单结构增加可选字段 `pack` 与 `serverVersion`，旧 agent 忽略即可。
- 管理台口令不再有 `admin` 缺省值。
- 服务端依赖移除未被引用的 `@fastify/static`，静态文件由 `server.ts` 直接返回。

### 修复

- 认证钩子改用规范化后的 pathname，absolute-form 请求行不再绕过认证。
- 认证白名单改为精确匹配，不再按前缀放行。
- 所有拼接仓库路径的入口统一折叠 `.`/`..` 并做目录内校验，越界返回 400。
- 统一错误处理，`unsafe-path` 与 `invalid-*` 返回 400，其余返回 500 且不泄露堆栈。
- 上交包解压加输出上限，防止压缩炸弹耗尽内存。
- 上交令牌改用 `timingSafeEqual` 比较。
- 版本号丢失时从 `snapshots/` 里的最大版本号恢复；归档清理永不删除最新一份。
- 回收站与历史清理不再可能清掉刚写入的那一条，且至少保留 1 条。
- agent 路径校验增加真实路径比对并跳过链接，避免穿透删除。
- agent 下载超时后取消线程池并等待收尾；sha256 不匹配时重下一次。
- agent 校验 `Content-Length`，截断即判失败；空文件参与同步。
- agent 单个超长路径不再导致整批失败。
- agent 合并计划与清单的键口径统一。
- agent 日志按大小轮转，配置读取剥离 BOM。
- 管理台回收站设置回显字段名修正为 `recycleKeepDays` / `recycleKeepBytes`。

## [0.3.0] - 2026-10-18

### 新增

- 管理台后端：元数据、上传、删除进回收站、类型三档、刷新清单、实例同步、配置在线编辑、其它目录、版本历史与还原、agent 包管理、口令登录、实例重启。
- 管理台前端：Mods、Config、其它目录、回收站四页，Element Plus 与 CodeMirror。
- 客户端 agent 迁入 `packages/agent`，独立 Gradle 工程；自更新引导壳 `packages/agent-bootstrap`。
- 服务端公开端点 `/agent/version` 与 `/agent/latest.jar`，供引导壳取新版。
- 配置按文件或目录选择「全服统一 / 每人一份 / 按项合并」；`line-union` 增加 `keyStyle=option`，适配 Forge 的 `B:名=值`。
- 配置树按目录懒加载，一次只读一级。

### 变更

- 配置文件同步改为只覆盖两端同名的文件，不新增、不删除服务端专有文件。
- agent 判定档案名以启动器账号库为准，不再采用标准输入里的占位值。

### 修复

- 配置树一次递归读全树导致的大目录卡顿。
- 服务端进程启动后立即退出。

## [0.2.0] - 2026-10-18

### 变更

- 服务端同步核心从 Python 迁移到 Node.js + TypeScript，协议 2。迁移前后按真实仓库逐条比对清单、取文件、上交三条路径，结果一致。

## [0.1.0] - 2026-10-18

### 新增

- 仓库骨架、GPL-3.0 协议、接口契约与需求文档。
- 服务端同步核心：清单生成、按清单取文件、上交合并、按键行合并、快照与路径防护。

[0.4.0]: https://github.com/doctormdkzrp/MC-Sync-Server/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/doctormdkzrp/MC-Sync-Server/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/doctormdkzrp/MC-Sync-Server/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/doctormdkzrp/MC-Sync-Server/releases/tag/v0.1.0
