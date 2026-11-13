# 参与开发

## 环境要求

| 用途 | 版本 |
|---|---|
| 服务端 / 管理台开发 | Node.js 20 或 22，npm 10+ |
| Java agent 开发 | JDK 17，Gradle 8.x（仓库自带 wrapper，不需要预装） |
| 容器化部署 | Docker 24+ 与 Docker Compose v2 |

## 目录与职责

| 目录 | 内容 |
|---|---|
| `packages/server/` | 服务端：同步核心、管理台后端接口、命令行入口 |
| `packages/web/` | 管理台前端（Vue 3 + Vite） |
| `packages/agent/` | Minecraft 客户端 javaagent |
| `packages/agent-bootstrap/` | agent 自更新壳 |
| `deploy/` | Dockerfile、compose、systemd unit、配置样例 |
| `scripts/` | 安装与开发脚本 |
| `docs/` | 协议、接口、架构与需求文档 |

## 本地开发

服务端与管理台前端分开启动，前端在开发模式下把 `/api` 代理到服务端。

```bash
cd packages/server
npm ci
npm run dev
```

```bash
cd packages/web
npm ci
npm run dev
```

Java 侧：

```bash
cd packages/agent
./gradlew test build
```

Windows 上用 `gradlew.bat`。

## 提交前自检

```bash
cd packages/server && npm run build && npm test
cd packages/web && npm run type-check && npm run build
cd packages/agent && ./gradlew test build
```

服务端与前端改了源码必须写测试或说明为什么不写。新增管理台接口要同步更新 `docs/ADMIN_API.md`，新增同步字段要同步更新 `docs/SPEC.md`。

## 提交信息规范

采用 Conventional Commits 的一个子集。格式：

```
<type>(<scope>): <中文摘要>

<正文：为什么改>
```

### type

| type | 用途 |
|---|---|
| `feat` | 新增功能或接口 |
| `fix` | 修缺陷 |
| `docs` | 只改文档 |
| `refactor` | 不改行为的重构 |
| `test` | 只改测试 |
| `chore` | 杂务：依赖、忽略清单、目录整理 |
| `build` | 构建脚本与产物 |
| `ci` | CI / workflow |

一次提交同时包含功能与文档时，按主要意图选 type。功能与缺陷修复混在一起时拆成两个提交。

### scope

按影响面选，能对上目录名：

| scope | 范围 |
|---|---|
| `server` | `packages/server/` |
| `web` | `packages/web/` |
| `agent` | `packages/agent/` |
| `agent-bootstrap` | `packages/agent-bootstrap/` |
| `deploy` | `deploy/`、`scripts/` |
| `docs` | `docs/`、`README*`、`CONTRIBUTING.md`、`CHANGELOG.md` |
| `ci` | `.github/` |

跨多个 scope 的改动省略 scope，例如 `feat: 支持按整合包模板生成同步规则`。

### 摘要与正文

- 摘要用中文，动词开头，≤50 字，不加句号。
- 正文回答「为什么」。`git show` 能看出改了什么，看不出动机。
- 正文每行 ≤72 字，可分条。
- 不写「优化」「提升体验」「完善」这类没有信息量的词。
- 不写自我评价，例如「重大改进」「彻底解决」。

### 历史提交的改写对照

仓库早期提交用了「里程碑编号 + 分号串联」的写法，下面是三条真实提交与规范写法的对照。

**原写法**

```
M3: 管理台后端（元数据/上传/回收站/版本历史/config在线编辑/其它目录/同步到服务端/实例重启/agent包/口令登录）+ 14 单测（共39）
```

问题：一个提交塞了九个不相关的功能，摘要里没有主次；`M3` 是内部里程碑编号，仓库外看不懂；测试数量写在摘要里，后续会过期。

**规范写法**

```
feat(server): 管理台后端接口与口令登录

管理台需要不依赖命令行就能完成 mod 上传、回收站恢复与 config 在线编辑，
所以把发布流程搬到网页上。本次一次性补齐总览、mods、目录、config、
回收站、版本历史、同步到实例、实例重启与 agent 包九组接口。

口令登录按 HMAC 派生 cookie，避免把原始口令写进浏览器。
新增 14 个接口测试，服务端累计 39 个。
```

**原写法**

```
前端同步弹窗补显 config 只覆盖不增删（configSkippedAdds/configSkippedRemoves）
```

问题：摘要是「补显某个字段」，没有交代为什么会出现这个字段。读的人不知道「只覆盖不增删」是产品决策还是临时限制。

**规范写法**

```
fix(web): 同步预览显示 config 的跳过项

服务端同步 config 时只覆盖两边都有的文件，不新增也不删除，原因是仓库里的
config 是客户端全量配置，整树镜像到服务端会带进服务端不认识的键。
预览页原来只显示三项差异，使用者会以为漏同步，现在把跳过的增删单独列出。
```

**原写法**

```
M2: 服务端同步核心 Node/TS 迁移完成（协议2，24 单测全绿）
```

问题：说「迁移完成」但没说从什么迁到什么、为什么迁；`协议2` 没有解释。

**规范写法**

```
refactor(server): 同步核心迁移到 Node/TypeScript

原实现基于 Python，部署需要单独的运行环境，与静态管理台前端的构建链分离。
迁移到 Node 后服务端与前端共用一套工具链，协议升级到 2（清单新增 tier 与
owner 字段，上交接口按规则判断是否接受）。

行为与旧版一致，24 个单元测试覆盖清单生成与上交合并。
```

## 分支与 PR

- 默认分支 `main`，直接推送需要自测通过三个包的构建与测试。
- PR 描述写清改动动机与验证方式，不要只贴 diff。
- 涉及协议或配置格式变更时，在 PR 里说明旧配置是否还能启动。

## 提交前清理

不要提交构建产物、日志、运行时数据与凭据。`.gitignore` 已覆盖 `dist/`、`build/`、`node_modules/`、`data/`、`*.token`、`.env`，新增产物类型时补充忽略清单，不要用 `git add -f` 绕过。

## 文档用语

- 中文，句子短，先结论后依据。
- 命令必须可直接复制执行，路径与端口与代码一致。
- 不用第二人称，不用营销词。
- 未验证的行为标注「未验证」，不要写成确定事实。
