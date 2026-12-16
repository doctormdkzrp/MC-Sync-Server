# WO-18 下发脚本改用 ANSI（GBK，无 BOM）

## 背景

2026-12-16 用户要求：接入器下发的命令脚本按中文 Windows 的 ANSI（CP936 / GBK）编码，不用 UTF-8。带 BOM 的 UTF-8 在 PowerShell 5.1 虽能读，但 cmd / PS 按本机代码页读这份脚本时语义不一致，且用户明确指定 ANSI。当前实现有四处 UTF-8：

- `setupPs1()` 返回值前缀 `\ufeff`，路由 `/api/agent/setup.ps1` 与 `/agent/setup.ps1` 按 `charset=utf-8` 发出；
- `mcsync-prelaunch.cmd` / `mcsync-postexit.cmd` 里含中文 `rem` 注释，PS 安装脚本用 `UTF8Encoding($false)` 写盘。

## 目标

所有下发的「命令」文件（`setup.cmd`、`setup.ps1`、`mcsync-prelaunch.cmd`、`mcsync-postexit.cmd`）在中文 Windows 上按 ANSI（CP936）正确解码，没有乱码、没有 BOM，PowerShell 5.1 与 cmd 都能直接执行。

## 行为规格

1. **`setup.ps1`**
   - `setupPs1()` 返回值**不再带 `\ufeff`**；
   - `/api/agent/setup.ps1`（及如果有 `/agent/setup.ps1` 别名）返回 **GBK 字节**，响应头 `Content-Type: text/plain; charset=gbk`（不再 `utf-8`）；实现用 `iconv-lite`（`npm i iconv-lite` 进 `packages/server` 依赖并提交 lockfile；没有就实现一个最小 GBK 编码器也可，但优先用库）；
   - 编码后要保证往返：`iconv.decode(body,'gbk') === setupPs1()`；
   - `.cmd` 下载该文件用 `Invoke-WebRequest -OutFile` 原样落盘，不改字节。
2. **两个包装器模板**（`prelaunchWrapperCmd` / `postExitWrapperCmd`）
   - 中文 `rem` 注释改成英文 ASCII（如 `rem Minecraft modpack sync - pre-launch wrapper`）；
   - 模板里所有非 ASCII 字符清零，PS 写盘时用 ASCII / CP936 均可（结果字节必须全 ASCII）；功能行里的 `echo ...` 已是 ASCII，不动。
3. **`setup.cmd` 壳**：已是 ASCII-only，不动。
4. **真机执行验证必过**：GBK 的 `setup.ps1` 里含中文（`MCSync 同步配置` 快捷方式名、「安装 / 修复接线」按钮、「临时停用同步」等）。PowerShell 5.1 按 CP936 读它要能正常解析并显示中文，不能出 `Unexpected token` 或乱码弹窗。
5. `docs/`（`ARCHITECTURE.md`、`ADMIN_API.md` 里的编码口径）与单测同步更新。

## 前端下载入口（2026-12-16 用户追加，同本单一起做）

现在面板四个页面（总览 / Mods / 同步配置 / 系统）没有任何地方能点到 `setup.cmd`，只能记直链，用户不接受。在 `packages/web/src/views/Settings.vue` 的 agent 折叠组里（现有「下载 jar」「上传新版本」旁边）加一个按钮：

- 文案：**`下载一键接入器（.cmd）`**；
- 点击：同源触发下载 `/api/agent/setup.cmd`（浏览器已带登录 cookie，直接 `window.location.href` 或同源 `<a download>` 均可）；
- 说明文字（放在按钮旁或下方一行小字）：写明「含提交令牌，请勿外发；拷到要接入的机器双击，选实例后点安装」；
- 按钮在未登录时页面本来就进不来，不需要额外判断；不加二次确认弹窗；
- 不改其它页面、不改后端；`docs/ADMIN_API.md` 若有面板入口清单则补一行。

## 测试（改/加）

- 前端 `npm run build` 过；
- 现有 Playwright/单测（若有）不挂；无浏览器单测的内容由 Hermes 在真浏览器验收「系统」页按钮可见、点击后下载到 1373 字节级 `.cmd`（含 serverUrl/token）；

- 原「setup.ps1 带 BOM」的断言改为：响应体以 GBK 解码等于 `setupPs1()`，不以 `EF BB BF` 开头，按 UTF-8 严格解码会抛错/不成立；
- 包装器模板：非 ASCII 字符计数 = 0；
- 现有 7 条 WO-17 夹具测试在 PC 上重跑全绿（它们会真的跑 PowerShell，GBK 脚本解析不出来会在这里挂）；
- 服务端 `npm test`、`npm run build`、agent `gradle test` 全绿。

## 验收

- PC 上 `npm test` 全绿（不少于 178 条）；
- 交底附：响应头原文、`iconv.decode` 往返测试名、GBK 脚本真机执行结论；
- 部署（E3 dist 换新 + 重启）由 Hermes 做。

## 约束

- 不改协议、不改 agent、不动 E3、不删已有文档；不改其它 UTF-8 文件（`instance.cfg`、marker json、`agent-config.json` 继续 UTF-8）；
- 提交信息前缀 `WO-18:`。
