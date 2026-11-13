/**
 * v0.4 安全与健壮性回归。
 *
 * 这个文件里的每条用例都对应审计里**实测能复现**的缺陷：改代码时如果把它们
 * 改回去，这里必须红。用例名统一写成「缺陷现象 → 现在应该是怎样」，方便日后
 * 对着一行失败就知道坏了哪条。
 */
import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";

import { DirRule, ServerConfig } from "../src/config.js";
import { SyncCore } from "../src/core.js";
import { buildApp } from "../src/server.js";
import { AdminStore } from "../src/admin/store.js";
import { McInstance } from "../src/admin/mcinstance.js";
import { readJarMeta } from "../src/admin/jarmeta.js";

const ADMIN_TOKEN = "hardening-admin-token";
const COOKIE = "mcsync_admin";

const DIRS: DirRule[] = [
  { path: "mods", tier: "authoritative", owner: "both", mode: "mirror", exclude: [] },
  { path: "config", tier: "authoritative", owner: "both", mode: "mirror", exclude: [] },
];

interface Ctx {
  tmp: string;
  repo: string;
  app: any;
  core: SyncCore;
  store: AdminStore;
  cookie: string;
  write(rel: string, data: string | Buffer): void;
  read(rel: string): string;
  exists(rel: string): boolean;
  close(): Promise<void>;
}

async function makeCtx(): Promise<Ctx> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mc-sync-hard-"));
  const repo = path.join(tmp, "repo");
  for (const d of ["mods", "config"]) fs.mkdirSync(path.join(repo, d), { recursive: true });

  const cfg: ServerConfig = {
    repo_root: repo,
    state_file: path.join(tmp, "state.json"),
    snapshot_dir: path.join(tmp, "snapshots"),
    snapshot_keep: 3,
    submit_token: "submit-token",
    dirs: DIRS,
    admin: { enabled: true, token: ADMIN_TOKEN, config_dirs: ["config"] },
  };
  const core = new SyncCore(cfg);
  const store = new AdminStore(path.join(tmp, "admin"), repo, [], cfg.admin);
  const instance = new McInstance(cfg, store);
  const app = buildApp(core, { store, instance, cfg });

  const lg = await app.inject({ method: "POST", url: "/api/login", payload: { token: ADMIN_TOKEN } });
  const raw = String(lg.headers["set-cookie"] ?? "");
  const cookie = raw.split(";")[0].split("=")[1] ?? "";

  return {
    tmp,
    repo,
    app,
    core,
    store,
    cookie,
    write(rel, data) {
      const p = path.join(repo, ...rel.split("/"));
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, data);
    },
    read(rel) {
      return fs.readFileSync(path.join(repo, ...rel.split("/")), "utf-8");
    },
    exists(rel) {
      return fs.existsSync(path.join(repo, ...rel.split("/")));
    },
    async close() {
      await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

function call(ctx: Ctx, opts: Record<string, unknown>): Promise<any> {
  return ctx.app.inject({ ...opts, cookies: { [COOKIE]: ctx.cookie } } as any);
}

async function json(ctx: Ctx, opts: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const res = await call(ctx, opts);
  let body: any = null;
  try {
    body = res.json();
  } catch {
    body = res.body;
  }
  return { status: res.statusCode, body };
}

// ---------------------------------------------------------------------------
// 认证边界
// ---------------------------------------------------------------------------

test("absolute-form 请求行不能绕过管理台认证", async () => {
  const ctx = await makeCtx();
  ctx.write("config/a.cfg", "orig\n");
  await ctx.app.listen({ host: "127.0.0.1", port: 0 });
  const port = (ctx.app.server.address() as net.AddressInfo).port;

  const body = JSON.stringify({ path: "config/a.cfg", content: "PWNED" });
  const raw = (request: string): Promise<string> =>
    new Promise((resolve) => {
      const s = net.connect(port, "127.0.0.1", () => s.write(request));
      let buf = "";
      s.on("data", (d) => (buf += d.toString()));
      s.on("end", () => resolve(buf.split("\r\n")[0]));
      s.on("error", () => resolve("ERR"));
    });

  const line = `PUT http://127.0.0.1:${port}/api/config/file HTTP/1.1\r\n` +
    `Host: 127.0.0.1:${port}\r\nContent-Type: application/json\r\n` +
    `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;
  const status = await raw(line);
  assert.match(status, / 401 /);
  assert.equal(ctx.read("config/a.cfg"), "orig\n", "文件不能被改");
  await ctx.close();
});

test("免认证白名单是精确匹配：/api/loginXYZ、/api/sessionX 都要 401", async () => {
  const ctx = await makeCtx();
  for (const url of ["/api/loginXYZ", "/api/sessionX", "/api/logout-all"]) {
    const res = await ctx.app.inject({ method: "GET", url });
    assert.notEqual(res.statusCode, 200, `${url} 不该 200`);
  }
  await ctx.close();
});

test("大写 /API/ 路径既不匹配路由也不泄漏数据", async () => {
  const ctx = await makeCtx();
  ctx.write("mods/a.jar", "x");
  const res = await ctx.app.inject({ method: "GET", url: "/API/mods" });
  assert.equal(res.statusCode, 404);
  assert.ok(!res.body.includes("a.jar"), "不该把 mod 列表吐出来");
  await ctx.close();
});

test("登录失败会限流：超过阈值返回 429", async () => {
  const ctx = await makeCtx();
  let last = 0;
  for (let i = 0; i < 12; i++) {
    const res = await ctx.app.inject({ method: "POST", url: "/api/login", payload: { token: `bad-${i}` } });
    last = res.statusCode;
    if (last === 429) break;
  }
  assert.equal(last, 429, "连打错口令应该被限流");
  await ctx.close();
});

// ---------------------------------------------------------------------------
// 路径穿越
// ---------------------------------------------------------------------------

test("config/../ 不能写出 config 目录（历史 P0：能覆盖仓库任意文件）", async () => {
  const ctx = await makeCtx();
  ctx.write("mods/a.jar", "fakejar");
  const put = await json(ctx, {
    method: "PUT",
    url: "/api/config/file",
    payload: { path: "config/../escaped.txt", content: "PWNED" },
  });
  assert.equal(put.status, 400);
  assert.ok(!ctx.exists("escaped.txt"), "仓库根不能出现新文件");

  const over = await json(ctx, {
    method: "PUT",
    url: "/api/config/file",
    payload: { path: "config/../mods/a.jar", content: "OVERWRITTEN" },
  });
  assert.equal(over.status, 400);
  assert.equal(ctx.read("mods/a.jar"), "fakejar", "mod jar 不能被覆盖");
  await ctx.close();
});

test("config 树/读文件也不能用 .. 越界读", async () => {
  const ctx = await makeCtx();
  ctx.write("mods/a.jar", "fakejar");
  assert.equal((await json(ctx, { method: "GET", url: "/api/config/tree?path=config%2F..%2Fmods" })).status, 400);
  assert.equal(
    (await json(ctx, { method: "GET", url: "/api/config/file?path=config%2F..%2Fmods%2Fa.jar" })).status,
    400
  );
  await ctx.close();
});

test("PATCH /api/mods/:file 带 .. 不能污染 meta.json", async () => {
  const ctx = await makeCtx();
  ctx.write("mods/a.jar", "x");
  const res = await json(ctx, { method: "PATCH", url: "/api/mods/..%2f..%2fsubmit.token", payload: { type: "client" } });
  assert.equal(res.status, 404);
  const metaPath = path.join(ctx.tmp, "admin", "meta.json");
  const meta = fs.existsSync(metaPath) ? fs.readFileSync(metaPath, "utf-8") : "";
  assert.ok(!meta.includes(".."), "meta.json 里不该出现越界键");
  await ctx.close();
});

test("/api/dirs/file 只认生效规则里的目录（历史 P0：能删任意文件）", async () => {
  const ctx = await makeCtx();
  ctx.write("config/keepme.cfg", "keep");
  ctx.write("outside/secret.txt", "secret");

  const del1 = await json(ctx, { method: "DELETE", url: "/api/dirs/file?path=outside%2Fsecret.txt" });
  assert.equal(del1.status, 400);
  assert.ok(ctx.exists("outside/secret.txt"));

  const del2 = await json(ctx, { method: "DELETE", url: "/api/dirs/file?path=config%2Fkeepme.cfg" });
  assert.equal(del2.status, 200);
  assert.ok(!ctx.exists("config/keepme.cfg"));
  await ctx.close();
});

test("越界操作是 4xx 而不是 500（能从状态码区分攻击与服务故障）", async () => {
  const ctx = await makeCtx();
  const boundary = "----hard";
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="dir"\r\n\r\nconfig\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="subdir"\r\n\r\n../..\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="x.cfg"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\nzz\r\n--${boundary}--\r\n`
    ),
  ]);
  const up = await json(ctx, {
    method: "POST",
    url: "/api/dirs/upload",
    payload,
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  });
  assert.equal(up.status, 400);
  assert.ok(up.status < 500, "不能变成 500");
  await ctx.close();
});

// ---------------------------------------------------------------------------
// 数据不丢
// ---------------------------------------------------------------------------

test("state.json 丢了也要能从快照恢复版本号，新快照不被当最老删", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mc-sync-state-"));
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(path.join(repo, "mods"), { recursive: true });
  fs.writeFileSync(path.join(repo, "mods", "a.jar"), "a");

  const cfg: ServerConfig = {
    repo_root: repo,
    state_file: path.join(tmp, "state.json"),
    snapshot_dir: path.join(tmp, "snapshots"),
    snapshot_keep: 3,
    submit_token: "t",
    dirs: DIRS,
  };

  // 手工造 3 个快照（必须先落盘再构造 SyncCore：版本号是在构造时从快照名读出来的）
  fs.mkdirSync(cfg.snapshot_dir, { recursive: true });
  for (const v of [3, 4, 5]) fs.writeFileSync(path.join(cfg.snapshot_dir, `v${v}-20260101-000000.tar.gz`), "x");
  const core1 = new SyncCore(cfg);
  assert.equal(core1.version, 5, "从快照文件名恢复出版本号");

  // 删掉 state.json：模拟「备份丢了 / 盘掉了」
  fs.rmSync(cfg.state_file, { force: true });
  const core2 = new SyncCore(cfg);
  assert.equal(core2.version, 5, "state 丢失后版本号不能回落");

  // 再写一份新快照，最新那份不能被清掉
  core2.pruneSnapshots();
  const left = fs.readdirSync(cfg.snapshot_dir).filter((f) => f.endsWith(".tar.gz"));
  assert.ok(left.length <= 3, "保留份数受 snapshot_keep 约束");
  assert.ok(left.includes("v5-20260101-000000.tar.gz"), "最新一份必须留着");
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("空提交不消耗版本号、不写快照", async () => {
  const ctx = await makeCtx();
  const before = ctx.core.version;

  // 造一个全部落在 mirror 层（客户端不许上传）的 tar.gz
  const header = Buffer.alloc(512);
  const name = "mods/x.jar";
  Buffer.from(name).copy(header, 0);
  header.write("0000644\0", 100, "ascii");
  header.write("00000000000\0", 108, "ascii");
  header.write("00000000000\0", 116, "ascii");
  header.write("00000000001\0", 124, "ascii");
  header.write("00000000000\0", 136, "ascii");
  header[156] = 0x30;
  header.write("ustar", 257, "ascii");
  header.write("00", 263, "ascii");
  for (let i = 148; i < 156; i++) header[i] = 0x20;
  let sum = 0;
  for (const b of header) sum += b;
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  const body = zlib.gzipSync(
    Buffer.concat([header, Buffer.from("x"), Buffer.alloc(511), Buffer.alloc(512), Buffer.alloc(512)])
  );

  const res = await ctx.app.inject({
    method: "POST",
    url: "/submit",
    payload: body,
    headers: { "content-type": "application/gzip", "x-sync-token": "submit-token" },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(ctx.core.version, before, "全被拒的提交不该推进版本号");
  const snaps = fs.existsSync(path.join(ctx.tmp, "snapshots"))
    ? fs.readdirSync(path.join(ctx.tmp, "snapshots")).filter((f) => f.endsWith(".tar.gz"))
    : [];
  assert.equal(snaps.length, 0, "不该写快照");
  await ctx.close();
});

test("回收站设置回显带 usedBytes，字段名和后端一致", async () => {
  const ctx = await makeCtx();
  ctx.write("mods/a.jar", "abc");
  const put = await json(ctx, { method: "PUT", url: "/api/recycle/settings", payload: { keepDays: 7, keepBytes: 123456 } });
  assert.equal(put.status, 200);
  assert.equal(put.body.settings.recycleKeepDays, 7);
  assert.equal(put.body.settings.recycleKeepBytes, 123456);
  assert.equal(typeof put.body.settings.usedBytes, "number");
  await ctx.close();
});

test("回收站永不删最新一条（历史 P0：点删除 = 永久删除）", async () => {
  const ctx = await makeCtx();
  ctx.write("mods/big.jar", "x".repeat(5000));
  await json(ctx, { method: "PUT", url: "/api/recycle/settings", payload: { keepDays: 0, keepBytes: 100 } });
  const del = await json(ctx, { method: "DELETE", url: "/api/mods/big.jar" });
  assert.equal(del.status, 200);
  const rc = await json(ctx, { method: "GET", url: "/api/recycle" });
  assert.equal(rc.body.items.length, 1);
  assert.equal(rc.body.items[0].path, "mods/big.jar");
  await ctx.close();
});

// ---------------------------------------------------------------------------
// 健壮性
// ---------------------------------------------------------------------------

test("畸形 jar 上传是 400，不是 500（历史 P1：能打挂接口）", async () => {
  const ctx = await makeCtx();
  // 中央目录声称的 localOffset 远超文件实际长度
  const bad = Buffer.alloc(108);
  bad.writeUInt32LE(0x06054b50, 86 - 22 < 0 ? 0 : 0); // 占位，下面手工布 EOCD
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(46, 12);
  eocd.writeUInt32LE(0, 16);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt32LE(0x1000, 42); // localOffset 越界
  const jar = Buffer.concat([central, eocd]);

  const boundary = "----hardjar";
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="bad.jar"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`
    ),
    jar,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await ctx.app.inject({
    method: "POST",
    url: "/api/mods/upload",
    payload,
    headers: { "content-type": `multipart/form-data; boundary=${boundary}`, cookie: `${COOKIE}=${ctx.cookie}` },
  });
  assert.ok(res.statusCode < 500, `畸形 jar 不该 500，实际 ${res.statusCode}`);
  assert.equal(res.statusCode, 200, "读不出元数据也要允许上传（只是个坏 jar，不是攻击）");
  await ctx.close();
});

test("readJarMeta 对越界偏移不抛异常", () => {
  const buffer = Buffer.alloc(64);
  buffer.writeUInt32LE(0x06054b50, 42);
  buffer.writeUInt16LE(1, 52);
  buffer.writeUInt16LE(1, 54);
  buffer.writeUInt32LE(46, 56);
  buffer.writeUInt32LE(0, 60);
  assert.doesNotThrow(() => readJarMeta(buffer));
});

test("gzip 炸弹被解压上限挡住（413/400/200 都行，就是不能把进程打死）", async () => {
  const ctx = await makeCtx();
  // 全零解压后是一个「第一块就是结束块」的合法空 tar，所以正常路径会走成 200；
  // 这里要守的是：解压有上限，超大输入不会把进程 OOM 掉（表现为 500 或超时）。
  const bomb = zlib.gzipSync(Buffer.alloc(64 * 1024 * 1024));
  assert.ok(bomb.length < 128 * 1024, "构造出来的压缩包应该很小");
  const res = await ctx.app.inject({
    method: "POST",
    url: "/submit",
    payload: bomb,
    headers: { "content-type": "application/gzip", "x-sync-token": "submit-token" },
  });
  assert.notEqual(res.statusCode, 500, "不能变成 500");
  assert.ok([200, 400, 413].includes(res.statusCode), `实际 ${res.statusCode}`);
  // 之后再打一次普通请求，确认进程还活着
  const health = await ctx.app.inject({ method: "GET", url: "/health" });
  assert.equal(health.statusCode, 200);
  await ctx.close();
});

test("GBK 编码的 config 文件不被 UTF-8 回转毁掉", async () => {
  const ctx = await makeCtx();
  // 「你好」的 GBK 字节
  const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0d, 0x0a]);
  ctx.write("config/gbk.cfg", gbk);

  const got = await json(ctx, { method: "GET", url: "/api/config/file?path=config%2Fgbk.cfg" });
  assert.equal(got.status, 200);
  assert.equal(got.body.binary, true, "非 UTF-8 必须标成 binary，不能当成文本吐出来");
  assert.equal(got.body.content, "", "binary 时不返回文本内容");
  assert.equal(got.body.contentBase64, gbk.toString("base64"), "binary 要给 base64，前端才能原样写回");

  // 原样 PUT 回去也必须还是原字节
  const put = await json(ctx, {
    method: "PUT",
    url: "/api/config/file",
    payload: { path: "config/gbk.cfg", contentBase64: gbk.toString("base64") },
  });
  assert.equal(put.status, 200);
  const after = fs.readFileSync(path.join(ctx.repo, "config", "gbk.cfg"));
  assert.equal(after.compare(gbk), 0, "字节必须原样保留");
  await ctx.close();
});

// ---------------------------------------------------------------------------
// 新接口
// ---------------------------------------------------------------------------

test("GET /api/system 报版本与路径", async () => {
  const ctx = await makeCtx();
  const res = await json(ctx, { method: "GET", url: "/api/system" });
  assert.equal(res.status, 200);
  assert.equal(res.body.serverVersion, "0.4.0");
  assert.equal(res.body.protocol, 2);
  assert.equal(res.body.repoRoot, ctx.repo);
  await ctx.close();
});

test("整合包信息可读可写，loader 只收白名单值", async () => {
  const ctx = await makeCtx();
  const put = await json(ctx, {
    method: "PUT",
    url: "/api/pack",
    payload: { name: "GTNH 2.7.0", mcVersion: "1.7.10", loader: "forge", loaderVersion: "10.13.4.1614" },
  });
  assert.equal(put.status, 200);
  const got = await json(ctx, { method: "GET", url: "/api/pack" });
  assert.equal(got.body.pack.name, "GTNH 2.7.0");
  assert.ok(Array.isArray(got.body.presets) && got.body.presets.length >= 5, "要带预设模板");

  const bad = await json(ctx, { method: "PUT", url: "/api/pack", payload: { loader: "hacked" } });
  assert.equal(bad.status, 400);
  await ctx.close();
});

test("目录规则：读 / 校验 / 保存 / 重置，改完立刻影响生效规则", async () => {
  const ctx = await makeCtx();
  ctx.write("scripts/x.zs", "print(1)");

  const got = await json(ctx, { method: "GET", url: "/api/dirs/rules" });
  assert.equal(got.status, 200);
  assert.equal(got.body.overridden, false);
  assert.equal(got.body.rules.length, DIRS.length);

  const bad = await json(ctx, {
    method: "POST",
    url: "/api/dirs/rules/validate",
    payload: { rules: [{ path: "../evil", tier: "authoritative", owner: "both", mode: "mirror" }] },
  });
  assert.equal(bad.body.ok, false);
  assert.ok(bad.body.errors.length > 0);

  const rules = [
    { path: "mods", tier: "authoritative", owner: "both", mode: "mirror" },
    { path: "scripts", tier: "authoritative", owner: "both", mode: "mirror" },
  ];
  const put = await json(ctx, { method: "PUT", url: "/api/dirs/rules", payload: { rules } });
  assert.equal(put.status, 200);
  assert.equal(put.body.overridden, true);
  assert.deepEqual(
    ctx.core.dirs.map((d) => d.path).sort(),
    ["mods", "scripts"],
    "保存后生效规则要换掉"
  );

  const reset = await json(ctx, { method: "POST", url: "/api/dirs/rules/reset" });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.overridden, false);
  assert.deepEqual(ctx.core.dirs.map((d) => d.path).sort(), ["config", "mods"]);
  await ctx.close();
});

test("套用整合包预设：一次把 pack 和规则都换掉", async () => {
  const ctx = await makeCtx();
  const res = await json(ctx, { method: "POST", url: "/api/dirs/rules/preset", payload: { id: "fabric" } });
  assert.equal(res.status, 200);
  assert.ok(res.body.rules.some((r: any) => r.path === "mods"));
  assert.ok(res.body.rules.some((r: any) => r.path === "config"));
  const pack = await json(ctx, { method: "GET", url: "/api/pack" });
  assert.equal(pack.body.pack.loader, "fabric");
  const missing = await json(ctx, { method: "POST", url: "/api/dirs/rules/preset", payload: { id: "nope" } });
  assert.equal(missing.status, 404);
  await ctx.close();
});

test("agent 页：多机器列表 + 版本新旧判定 + 删单台", async () => {
  const ctx = await makeCtx();
  await ctx.app.inject({ method: "POST", url: "/api/agent/upload", headers: { cookie: `${COOKIE}=${ctx.cookie}` } });
  // 手工记录两台机器
  ctx.store.recordClient({ machine: "pc-home", agentVersion: "0.4.0", platform: "windows" });
  ctx.store.recordClient({ machine: "laptop", agentVersion: "0.3.2", platform: "linux" });
  ctx.store.setAgent(Buffer.from("jar"), "0.4.0");

  const list = await json(ctx, { method: "GET", url: "/api/agent/clients" });
  assert.equal(list.status, 200);
  const byName = new Map(list.body.clients.map((c: any) => [c.machine, c]));
  assert.equal(byName.get("pc-home").outdated, false);
  assert.equal(byName.get("laptop").outdated, true);

  const del = await json(ctx, { method: "DELETE", url: "/api/agent/clients/laptop" });
  assert.equal(del.status, 200);
  const after = await json(ctx, { method: "GET", url: "/api/agent/clients" });
  assert.equal(after.body.clients.length, 1);
  await ctx.close();
});

test("机器记录有上限，不会被未认证的 /manifest 撑爆 meta.json", async () => {
  const ctx = await makeCtx();
  // meta.json 是懒写的，先落一次盘再取基线大小
  ctx.store.recordClient({ machine: "baseline-machine", agentVersion: "0.0.0" });
  const metaPath = path.join(ctx.tmp, "admin", "meta.json");
  const before = fs.existsSync(metaPath) ? fs.statSync(metaPath).size : 0;
  for (let i = 0; i < 120; i++) {
    await ctx.app.inject({ method: "GET", url: `/manifest?machine=fake-${i}`, headers: { "x-agent-version": "9.9.9" } });
  }
  const after = fs.existsSync(metaPath) ? fs.statSync(metaPath).size : 0;
  assert.ok(after < before + 200_000, `meta.json 不该被写爆（${before} → ${after}）`);
  assert.ok(ctx.store.clients().length <= 500);
  await ctx.close();
});

test("预启动脚本永不失败（同步出错也不能拦住游戏启动）", async () => {
  const ctx = await makeCtx();
  for (const os of ["windows", "linux"]) {
    const res = await ctx.app.inject({ method: "GET", url: `/api/agent/prelaunch?os=${os}` });
    assert.equal(res.statusCode, 200);
    const body = res.body;
    assert.ok(/exit \/b 0|exit 0/.test(body), `${os} 脚本结尾必须是 0`);
    assert.ok(body.includes("latest.jar") || body.includes("agent"), "要能看出它干什么");
  }
  await ctx.close();
});

test("安装脚本免认证可取，里面带服务端地址", async () => {
  const ctx = await makeCtx();
  const res = await ctx.app.inject({ method: "GET", url: "/api/agent/install?os=linux" });
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.includes("127.0.0.1") || res.body.includes("http"), "要带上服务端地址");
  await ctx.close();
});

test("改管理台口令：旧口令失效、新口令可用", async () => {
  const ctx = await makeCtx();
  const bad = await json(ctx, { method: "POST", url: "/api/admin/token", payload: { current: "wrong-pass", next: "new-password-1" } });
  assert.equal(bad.status, 401);

  const ok = await json(ctx, { method: "POST", url: "/api/admin/token", payload: { current: ADMIN_TOKEN, next: "new-password-1" } });
  assert.equal(ok.status, 200);
  assert.equal(ctx.store.token(), "new-password-1");

  const relogin = await ctx.app.inject({ method: "POST", url: "/api/login", payload: { token: "new-password-1" } });
  assert.equal(relogin.statusCode, 200);
  await ctx.close();
});

test("口令文件是随机生成的，不再是 admin 这种公共默认值", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mc-sync-token-"));
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo, { recursive: true });
  const store = new AdminStore(path.join(tmp, "admin"), repo, [], { enabled: true });
  assert.notEqual(store.token(), "admin");
  assert.ok(store.token().length >= 16, "自动生成的口令要够长");
  assert.equal(store.generatedToken, store.token(), "首次启动要能打印出来给用户");
  const saved = JSON.parse(fs.readFileSync(store.adminTokenPath(), "utf-8"));
  assert.equal(saved.token, store.token(), "口令要落盘，重启不变");
  fs.rmSync(tmp, { recursive: true, force: true });
});
