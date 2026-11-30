import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mkTmp } from "./tmp.js";
import * as zlib from "node:zlib";
import type { FastifyInstance } from "fastify";

import { ServerConfig, DirRule } from "../src/config.js";
import { SyncCore } from "../src/core.js";
import { buildApp } from "../src/server.js";
import { AdminStore } from "../src/admin/store.js";
import { McInstance, SyncPlan } from "../src/admin/mcinstance.js";
import { readJarMeta } from "../src/admin/jarmeta.js";

const ADMIN_TOKEN = "admin-test-token";
const COOKIE = "mcsync_admin";

const DIRS: DirRule[] = [
  { path: "mods", tier: "authoritative", owner: "both", mode: "mirror", exclude: ["**/*.disabled"] },
  // config 的口径是「只覆盖两边都有的，不新增不删除」
  {
    path: "config",
    tier: "authoritative",
    owner: "both",
    mode: "mirror",
    exclude: [],
    syncAdds: false,
    syncRemoves: false,
  },
  { path: "resourcepacks", tier: "authoritative", owner: "both", mode: "mirror", exclude: [] },
  { path: "journeymap", tier: "union", owner: "client", mode: "union", exclude: [], perAccount: true },
];

/** 做一个真 zip（deflate），用来验证 jar 元数据读取（CRC 置 0 无妨——读取端不校验 CRC）。 */
function makeJar(entries: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, "utf-8");
    const data = Buffer.from(content, "utf-8");
    const comp = zlib.deflateRawSync(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(0, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lh, nameBuf, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(0, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(entries).length, 8);
  eocd.writeUInt16LE(Object.keys(entries).length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function multipart(fields: Record<string, string>, file?: { name: string; data: Buffer }): {
  payload: Buffer;
  contentType: string;
} {
  const boundary = "----mcsyncTest" + Math.random().toString(16).slice(2);
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  if (file) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`
      )
    );
    parts.push(file.data, Buffer.from("\r\n"));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

interface Ctx {
  tmp: string;
  repo: string;
  app: FastifyInstance;
  cookie: string;
  cfg: ServerConfig;
  core: SyncCore;
  instance: McInstance;
  write(rel: string, data: Buffer | string): void;
  read(rel: string): Buffer;
  exists(rel: string): boolean;
}

async function makeCtx(dirs: DirRule[] = DIRS): Promise<Ctx> {
  const tmp = mkTmp("mc-sync-admin-");
  const repo = path.join(tmp, "repo");
  for (const d of ["mods", "config", "resourcepacks", "journeymap"]) {
    fs.mkdirSync(path.join(repo, d), { recursive: true });
  }
  fs.mkdirSync(path.join(tmp, "mcs-mods"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "mcs-config"), { recursive: true });

  const cfg: ServerConfig = {
    repo_root: repo,
    state_file: path.join(tmp, "state.json"),
    snapshot_dir: path.join(tmp, "snapshots"),
    snapshot_keep: 5,
    submit_token: "submit-token",
    dirs,
    admin: {
      enabled: true,
      token: ADMIN_TOKEN,
      recycle_keep_days: 30,
      recycle_keep_bytes: 100 * 1024 * 1024,
    },
  };
  (cfg as any).mcs = {
    instanceModsDir: path.join(tmp, "mcs-mods"),
    instanceConfigDir: path.join(tmp, "mcs-config"),
  };

  const core = new SyncCore(cfg);
  const store = new AdminStore(path.join(tmp, "admin"), repo, ["clientonly-1.0.jar"], cfg.admin);
  const instance = new McInstance(cfg, store);
  const app = buildApp(core, { store, instance, cfg });

  const ctx: Ctx = {
    tmp,
    repo,
    app,
    cookie: "",
    cfg,
    core,
    instance,
    write(rel, data) {
      const p = path.join(repo, ...rel.split("/"));
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, data);
    },
    read(rel) {
      return fs.readFileSync(path.join(repo, ...rel.split("/")));
    },
    exists(rel) {
      return fs.existsSync(path.join(repo, ...rel.split("/")));
    },
  };

  const res = await app.inject({
    method: "POST",
    url: "/api/login",
    payload: { token: ADMIN_TOKEN },
  });
  const sc = res.headers["set-cookie"];
  const raw = Array.isArray(sc) ? sc[0] : String(sc);
  ctx.cookie = raw.split(";")[0];
  return ctx;
}

function api(ctx: Ctx, opts: any): Promise<any> {
  return ctx.app.inject({ ...opts, cookies: { [COOKIE]: ctx.cookie.split("=")[1] } });
}

async function json(ctx: Ctx, opts: any): Promise<{ status: number; body: any }> {
  const res = await api(ctx, opts);
  let body: any = null;
  try {
    body = res.json();
  } catch {
    body = res.rawPayload;
  }
  return { status: res.statusCode, body };
}

// ---------------------------------------------------------------------------

test("未登录访问 /api 一律 401", async () => {
  const ctx = await makeCtx();
  const res = await ctx.app.inject({ method: "GET", url: "/api/mods" });
  assert.equal(res.statusCode, 401);
  const s = await ctx.app.inject({ method: "GET", url: "/api/session" });
  assert.equal(s.json().authed, false);
});

test("登录后 /api/session 为真，错口令 401", async () => {
  const ctx = await makeCtx();
  const bad = await ctx.app.inject({ method: "POST", url: "/api/login", payload: { token: "nope" } });
  assert.equal(bad.statusCode, 401);
  const good = await ctx.app.inject({ method: "GET", url: "/api/session", cookies: { [COOKIE]: ctx.cookie.split("=")[1] } });
  assert.equal(good.json().authed, true);
});

test("mods 列表：元数据 + 预置纯客户端类型", async () => {
  const ctx = await makeCtx();
  ctx.write("mods/AAA-1.0.jar", "aaa");
  ctx.write("mods/clientonly-1.0.jar", "cl");
  const { status, body } = await json(ctx, { method: "GET", url: "/api/mods" });
  assert.equal(status, 200);
  const byFile = new Map(body.items.map((i: any) => [i.file, i]));
  assert.equal(byFile.get("AAA-1.0.jar").type, "both");
  assert.equal(byFile.get("clientonly-1.0.jar").type, "client"); // 预置名单命中
});

test("改类型 + 上传 jar 自动读名字简介 + 覆盖留历史", async () => {
  const ctx = await makeCtx();
  ctx.write("mods/AAA-1.0.jar", "aaa");
  const patch = await json(ctx, { method: "PATCH", url: "/api/mods/AAA-1.0.jar", payload: { type: "server", desc: "手写简介" } });
  assert.equal(patch.body.item.type, "server");
  assert.equal(patch.body.item.desc, "手写简介");

  const jar = makeJar({
    "fabric.mod.json": JSON.stringify({ id: "gtit", name: "GT Interesting Thing", description: "有趣的玩意", version: "1.2" }),
  });
  const mp = multipart({ type: "both" }, { name: "GTIT-1.2.jar", data: jar });
  const up = await json(ctx, {
    method: "POST",
    url: "/api/mods/upload",
    payload: mp.payload,
    headers: { "content-type": mp.contentType },
  });
  assert.equal(up.status, 200);
  assert.equal(up.body.item.name, "GT Interesting Thing");
  assert.equal(up.body.item.desc, "有趣的玩意");
  assert.equal(up.body.detected.source, "fabric.mod.json");
});

test("删除 → 回收站 → 还原", async () => {
  const ctx = await makeCtx();
  ctx.write("mods/AAA-1.0.jar", "aaa");
  const del = await json(ctx, { method: "DELETE", url: "/api/mods/AAA-1.0.jar" });
  assert.equal(del.status, 200);
  assert.ok(!ctx.exists("mods/AAA-1.0.jar"));
  const rc = await json(ctx, { method: "GET", url: "/api/recycle" });
  assert.equal(rc.body.items.length, 1);
  const id = rc.body.items[0].id;
  const rest = await json(ctx, { method: "POST", url: `/api/recycle/${id}/restore` });
  assert.equal(rest.status, 200);
  assert.equal(ctx.read("mods/AAA-1.0.jar").toString(), "aaa");
});

test("config 在线编辑：写 + 历史 + 还原", async () => {
  const ctx = await makeCtx();
  ctx.write("config/a.cfg", "v1\n");
  const put1 = await json(ctx, {
    method: "PUT",
    url: "/api/config/file",
    payload: { path: "config/a.cfg", content: "v2\n", note: "第一次改" },
  });
  assert.equal(put1.status, 200);
  assert.equal(ctx.read("config/a.cfg").toString(), "v2\n");

  const put2 = await json(ctx, {
    method: "PUT",
    url: "/api/config/file",
    payload: { path: "config/a.cfg", content: "v3\n" },
  });
  assert.equal(put2.status, 200);

  const hist = await json(ctx, { method: "GET", url: "/api/history?path=config/a.cfg" });
  assert.equal(hist.body.items.length, 2); // v1、v2 各留一版

  // 还原到 v1 那一版（最早的）
  const v1 = hist.body.items.find((h: any) => h.version === 1);
  const back = await json(ctx, { method: "POST", url: `/api/history/${v1.id}/restore` });
  assert.equal(back.status, 200);
  assert.equal(ctx.read("config/a.cfg").toString(), "v1\n");
});

test("config 只允许改 config 目录", async () => {
  const ctx = await makeCtx();
  const res = await json(ctx, { method: "PUT", url: "/api/config/file", payload: { path: "mods/x.cfg", content: "no" } });
  assert.equal(res.status, 400);
});

test("config 树按目录懒加载：顶层不递归，点开才读下一级", async () => {
  const ctx = await makeCtx();
  ctx.write("config/a.cfg", "a");
  ctx.write("config/gtnh/y.cfg", "yy");
  ctx.write("config/gtnh/deep/x.cfg", "x");

  // 顶层：只有 a.cfg 和 gtnh 目录；gtnh 底下的文件一个都不在
  const top = await json(ctx, { method: "GET", url: "/api/config/tree" });
  assert.equal(top.status, 200);
  assert.deepEqual(top.body.entries.map((e: any) => e.name).sort(), ["a.cfg", "gtnh"]);
  const gtnh = top.body.entries.find((e: any) => e.name === "gtnh");
  assert.equal(gtnh.isDir, true);
  assert.equal(gtnh.path, "config/gtnh");
  assert.equal(gtnh.mtime, null); // 目录不 stat
  const a = top.body.entries.find((e: any) => e.name === "a.cfg");
  assert.equal(a.isDir, false);
  assert.equal(a.size, 1);

  // 点开一级：只读这一层（deep 目录 + y.cfg），再往里不读
  const one = await json(ctx, { method: "GET", url: "/api/config/tree?path=config/gtnh" });
  assert.equal(one.body.path, "config/gtnh");
  assert.deepEqual(one.body.entries.map((e: any) => e.name).sort(), ["deep", "y.cfg"]);

  const deep = await json(ctx, { method: "GET", url: "/api/config/tree?path=config/gtnh/deep" });
  assert.deepEqual(deep.body.entries.map((e: any) => e.name), ["x.cfg"]);
  assert.equal(deep.body.entries[0].path, "config/gtnh/deep/x.cfg");
  assert.equal(deep.body.entries[0].isDir, false);

  // 越界（不在 config 下）/ 不存在 / 不是目录
  assert.equal((await json(ctx, { method: "GET", url: "/api/config/tree?path=mods" })).status, 400);
  assert.equal((await json(ctx, { method: "GET", url: "/api/config/tree?path=config/nope" })).status, 404);
  assert.equal((await json(ctx, { method: "GET", url: "/api/config/tree?path=config/a.cfg" })).status, 400);
});

test("其它目录：列目录 / 树 / 上传 / 删除", async () => {
  const ctx = await makeCtx();
  ctx.write("resourcepacks/MyPack.zip", "pk");
  const dirs = await json(ctx, { method: "GET", url: "/api/dirs" });
  const rp = dirs.body.dirs.find((d: any) => d.path === "resourcepacks");
  assert.equal(rp.fileCount, 1);
  assert.equal(rp.bytes, 2);

  const tree = await json(ctx, { method: "GET", url: "/api/tree?dir=resourcepacks" });
  assert.equal(tree.body.entries[0].path, "resourcepacks/MyPack.zip");

  const mp = multipart({ dir: "resourcepacks", subdir: "sub" }, { name: "new.zip", data: Buffer.from("zz") });
  const up = await json(ctx, {
    method: "POST",
    url: "/api/dirs/upload",
    payload: mp.payload,
    headers: { "content-type": mp.contentType },
  });
  assert.equal(up.status, 200);
  assert.equal(up.body.path, "resourcepacks/sub/new.zip");

  const del = await json(ctx, { method: "DELETE", url: "/api/dirs/file?path=resourcepacks/sub/new.zip" });
  assert.equal(del.status, 200);
  assert.ok(!ctx.exists("resourcepacks/sub/new.zip"));
});

test("回收站保留策略（按大小清最老，但永不删最新一条）", async () => {
  const ctx = await makeCtx();
  // 先塞一个 300B 的，再设上限 200B，删一个大的触发清理
  ctx.write("mods/big.jar", "x".repeat(300));
  ctx.write("mods/small.jar", "y".repeat(50));

  const set = await json(ctx, { method: "PUT", url: "/api/recycle/settings", payload: { keepBytes: 200, keepDays: 0 } });
  assert.equal(set.status, 200);

  await json(ctx, { method: "DELETE", url: "/api/mods/big.jar" });
  const rc = await json(ctx, { method: "GET", url: "/api/recycle" });
  // 单个文件就超上限时，最新放进来的这条必须留着——否则用户点「删除」等于永久删除，
  // 而 UI 还提示「已进回收站」。
  assert.equal(rc.body.items.length, 1);
  assert.equal(rc.body.items[0].path, "mods/big.jar");
  assert.ok(rc.body.settings.usedBytes > 0);
});

test("同步到服务端：预览 + 执行 + 纯客户端不下发 + config 只覆盖不增删", async () => {
  const ctx = await makeCtx();
  ctx.write("mods/AAA-1.0.jar", "aaa");
  ctx.write("mods/clientonly-1.0.jar", "cl");
  ctx.write("config/a.cfg", "cfg1"); // 服务端没有 → 不推（进 configSkippedAdds）
  ctx.write("config/shared.cfg", "cfgnew"); // 两边都有、内容不同 → 覆盖
  // 实例侧：旧 AAA（覆盖）、多余 stale.jar（删）、shared.cfg（覆盖）、server-only.cfg（不动）
  fs.writeFileSync(path.join(ctx.tmp, "mcs-mods", "AAA-1.0.jar"), "old");
  fs.writeFileSync(path.join(ctx.tmp, "mcs-mods", "stale.jar"), "stale");
  fs.writeFileSync(path.join(ctx.tmp, "mcs-config", "shared.cfg"), "cfgold");
  fs.writeFileSync(path.join(ctx.tmp, "mcs-config", "server-only.cfg"), "srv");

  const prev = await json(ctx, { method: "GET", url: "/api/sync/preview" });
  assert.equal(prev.status, 200);
  assert.ok(prev.body.updates.includes("mods/AAA-1.0.jar"));
  assert.ok(prev.body.updates.includes("config/shared.cfg"));
  assert.ok(prev.body.removes.includes("mods/stale.jar"));
  assert.ok(!prev.body.adds.includes("mods/clientonly-1.0.jar")); // 纯客户端不下发
  assert.ok(prev.body.skippedAdds.includes("config/a.cfg")); // 服务端没有的 config：不推
  assert.ok(prev.body.skippedRemoves.includes("config/server-only.cfg")); // 服务端独有的：不动
  assert.ok(!prev.body.adds.includes("config/a.cfg"));

  const app2 = await json(ctx, { method: "POST", url: "/api/sync/apply" });
  assert.equal(app2.status, 200);
  assert.equal(app2.body.updated, 2);
  assert.equal(app2.body.removed, 1);
  assert.equal(fs.readFileSync(path.join(ctx.tmp, "mcs-mods", "AAA-1.0.jar"), "utf-8"), "aaa");
  assert.ok(!fs.existsSync(path.join(ctx.tmp, "mcs-mods", "stale.jar")));
  assert.ok(!fs.existsSync(path.join(ctx.tmp, "mcs-mods", "clientonly-1.0.jar")));
  assert.equal(fs.readFileSync(path.join(ctx.tmp, "mcs-config", "shared.cfg"), "utf-8"), "cfgnew");
  assert.ok(!fs.existsSync(path.join(ctx.tmp, "mcs-config", "a.cfg"))); // 没被塞进去
  assert.ok(fs.existsSync(path.join(ctx.tmp, "mcs-config", "server-only.cfg"))); // 没被删

  // 被覆盖/删除的实例文件应该留了底（AAA、stale、shared.cfg 三个）
  const backups = fs
    .readdirSync(path.join(ctx.tmp, "admin", "mcs-backup"), { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith(".blob"));
  assert.equal(backups.length, 3);
});

test("清单刷新只动版本缓存、不动数据", async () => {
  const ctx = await makeCtx();
  ctx.write("mods/AAA-1.0.jar", "aaa");
  const r = await json(ctx, { method: "POST", url: "/api/manifest/refresh" });
  assert.equal(r.body.ok, true);
  assert.equal(r.body.version, 1);
});

// ---- WO-01：删除权只给 mods ----

test("WO-01：config 规则即使 syncRemoves:true 也不产生 removes", async () => {
  // 故意把 config 写成「允许删除」，验证硬规则而不是配置在兜底
  const ctx = await makeCtx([
    { path: "mods", tier: "authoritative", owner: "both", mode: "mirror" },
    { path: "config", tier: "authoritative", owner: "both", mode: "mirror", syncRemoves: true },
  ]);
  ctx.write("config/a.cfg", "cfg1");
  fs.writeFileSync(path.join(ctx.tmp, "mcs-config", "a.cfg"), "cfg1");
  fs.writeFileSync(path.join(ctx.tmp, "mcs-config", "b.cfg"), "只在实例上");

  const prev = await json(ctx, { method: "GET", url: "/api/sync/preview" });
  assert.equal(prev.status, 200);
  const cfgDiff = prev.body.dirs.find((d: any) => d.path === "config");
  assert.deepEqual(cfgDiff.removes, []);
  assert.deepEqual(cfgDiff.skippedRemoves, ["b.cfg"]);
  assert.equal(cfgDiff.removesBlocked, "非 mods 目录不允许删除");
  // plan() 拍平后的顶层字段也不该有 config 的删除项
  assert.ok(!prev.body.removes.includes("config/b.cfg"));
});

test("WO-01：mods 规则 syncRemoves:true 行为与改动前一致", async () => {
  const ctx = await makeCtx([
    { path: "mods", tier: "authoritative", owner: "both", mode: "mirror", syncRemoves: true },
  ]);
  ctx.write("mods/AAA-1.0.jar", "aaa");
  fs.writeFileSync(path.join(ctx.tmp, "mcs-mods", "AAA-1.0.jar"), "old");
  fs.writeFileSync(path.join(ctx.tmp, "mcs-mods", "stale.jar"), "stale");

  const prev = await json(ctx, { method: "GET", url: "/api/sync/preview" });
  assert.ok(prev.body.removes.includes("mods/stale.jar"));
  const modsDiff = prev.body.dirs.find((d: any) => d.path === "mods");
  assert.equal(modsDiff.removesBlocked, undefined);

  const app2 = await json(ctx, { method: "POST", url: "/api/sync/apply" });
  assert.equal(app2.body.removed, 1);
  assert.ok(!fs.existsSync(path.join(ctx.tmp, "mcs-mods", "stale.jar")));
});

test("WO-01：mods 规则 syncRemoves:false 进 skippedRemoves（回归）", async () => {
  const ctx = await makeCtx([
    { path: "mods", tier: "authoritative", owner: "both", mode: "mirror", syncRemoves: false },
  ]);
  ctx.write("mods/AAA-1.0.jar", "aaa");
  fs.writeFileSync(path.join(ctx.tmp, "mcs-mods", "stale.jar"), "stale");

  const prev = await json(ctx, { method: "GET", url: "/api/sync/preview" });
  assert.deepEqual(prev.body.removes, []);
  assert.ok(prev.body.skippedRemoves.includes("mods/stale.jar"));
  // mods 是「允许删」的目录，所以不是被硬规则拦的，不该有 removesBlocked
  const modsDiff = prev.body.dirs.find((d: any) => d.path === "mods");
  assert.equal(modsDiff.removesBlocked, undefined);

  const app2 = await json(ctx, { method: "POST", url: "/api/sync/apply" });
  assert.equal(app2.body.removed, 0);
  assert.ok(fs.existsSync(path.join(ctx.tmp, "mcs-mods", "stale.jar")));
});

test("WO-01：apply() 在 config 存在多余文件时不删任何文件", async () => {
  // 这就是 2026-11-25 事故的复现：config 下多出来的文件必须原样留在实例上
  const ctx = await makeCtx([
    { path: "mods", tier: "authoritative", owner: "both", mode: "mirror" },
    { path: "config", tier: "authoritative", owner: "both", mode: "mirror" },
  ]);
  ctx.write("config/a.cfg", "cfg1");
  ctx.write("config/shared.cfg", "new");
  fs.writeFileSync(path.join(ctx.tmp, "mcs-config", "a.cfg"), "cfg1");
  fs.writeFileSync(path.join(ctx.tmp, "mcs-config", "b.cfg"), "只在这里有");
  fs.writeFileSync(path.join(ctx.tmp, "mcs-config", "shared.cfg"), "old");

  const app2 = await json(ctx, { method: "POST", url: "/api/sync/apply" });
  assert.equal(app2.status, 200);
  assert.equal(app2.body.removed, 0);
  assert.ok(fs.existsSync(path.join(ctx.tmp, "mcs-config", "b.cfg"))); // 关键：还在
  assert.equal(fs.readFileSync(path.join(ctx.tmp, "mcs-config", "b.cfg"), "utf-8"), "只在这里有");
  assert.equal(fs.readFileSync(path.join(ctx.tmp, "mcs-config", "shared.cfg"), "utf-8"), "new"); // 覆盖仍然生效
});

// ---- WO-03：版本号自动前进 ----

/** 用同一份 cfg 重新构造一个 SyncCore，模拟「服务重启」。 */
function reboot(ctx: Ctx): SyncCore {
  return new SyncCore(ctx.cfg);
}

/**
 * 把指纹基线对齐到磁盘现状。
 * 测试里 ctx.write() 直接写盘（绕过了 core），在真实场景里那正是「外部改动」，
 * 所以造完夹具要显式 bumpVersion 一次，让基线追上——后面才测得到「相对它的变化」。
 */
function alignBaseline(ctx: Ctx): void {
  ctx.core.bumpVersion("seed");
}

test("WO-03：改了库内容后重启，版本号 +1 且给出漂移提示", async () => {
  const ctx = await makeCtx();
  ctx.write("mods/AAA-1.0.jar", "aaa");
  alignBaseline(ctx);
  // 直接在磁盘上造一次「绕过服务端的改库」（等价于 git checkout、直接拷文件、手工编辑）
  fs.writeFileSync(path.join(ctx.repo, "mods", "BBB-1.0.jar"), "bbb");

  const core2 = reboot(ctx);
  assert.equal(core2.version, ctx.core.version + 1, "外部改动必须让版本号自动 +1");
  assert.ok(core2.driftWarning, "要给出漂移提示");
  assert.ok(core2.driftWarning!.note.includes("自动 +1"));
  assert.ok(core2.driftWarning!.detectedAt);

  // 版本号要真的落到 state.json（不是只在内存里）
  const state = JSON.parse(fs.readFileSync(ctx.cfg.state_file!, "utf-8"));
  assert.equal(state.version, core2.version);
  assert.equal(state.fingerprint, core2.fingerprintHash);

  // 再重启一次：基线已经对齐，不该再 +1
  const core3 = reboot(ctx);
  assert.equal(core3.version, core2.version, "基线对齐后不该再发号");
  assert.equal(core3.driftWarning, null);
});

test("WO-03：没改任何文件重启，版本号不变、没有漂移提示", async () => {
  const ctx = await makeCtx();
  ctx.write("mods/AAA-1.0.jar", "aaa");
  alignBaseline(ctx);
  const core2 = reboot(ctx);
  assert.equal(core2.version, ctx.core.version);
  assert.equal(core2.driftWarning, null);
  assert.equal(core2.fingerprintHash, ctx.core.fingerprintHash, "内容没变，指纹必须一样");
});

test("WO-03：state.json 没有 fingerprint 时只写基线、不发号", async () => {
  const ctx = await makeCtx();
  ctx.write("mods/AAA-1.0.jar", "aaa");
  // 模拟老版本留下的 state.json：只有 version，没有 fingerprint
  fs.writeFileSync(ctx.cfg.state_file!, JSON.stringify({ version: 7, generated: "2026-01-01T00:00:00Z" }));

  const core2 = reboot(ctx);
  assert.equal(core2.version, 7, "没有基线时不能因为『指纹对不上』就乱发号");
  assert.equal(core2.driftWarning, null, "没有基线不算漂移");

  const state = JSON.parse(fs.readFileSync(ctx.cfg.state_file!, "utf-8"));
  assert.equal(state.version, 7);
  assert.ok(typeof state.fingerprint === "string" && state.fingerprint.length === 64, "要把基线补写进去");
  assert.ok(state.fingerprintAt);
});

test("WO-03：bumpVersion 之后 state 里的指纹与当前文件树一致", async () => {
  const ctx = await makeCtx();
  ctx.write("mods/AAA-1.0.jar", "aaa");
  const before = ctx.core.version;

  // 改库（走正常路径写文件）再 bumpVersion —— 这是「有改库出口都必须调用」的契约
  ctx.write("mods/CCC-1.0.jar", "ccc");
  ctx.core.bumpVersion("test");

  assert.equal(ctx.core.version, before + 1);
  const state = JSON.parse(fs.readFileSync(ctx.cfg.state_file!, "utf-8"));
  assert.equal(state.version, ctx.core.version);
  assert.equal(state.fingerprint, ctx.core.fingerprintHash);

  // 指纹与磁盘现状对得上：再重启不该被判成漂移
  const core2 = reboot(ctx);
  assert.equal(core2.version, ctx.core.version);
  assert.equal(core2.driftWarning, null);
});

test("WO-03：改 mods 内容（size 变）也算漂移，指纹不是只看路径", async () => {
  const ctx = await makeCtx();
  ctx.write("mods/AAA-1.0.jar", "aaa");
  const samePath = path.join(ctx.repo, "mods", "AAA-1.0.jar");
  fs.writeFileSync(samePath, "aaabbb"); // 同一路径、内容变长
  const core2 = reboot(ctx);
  assert.equal(core2.version, ctx.core.version + 1, "同路径内容变化必须被识别");
});

test("WO-03：GET /api/system 返回 version / fingerprint / driftWarning", async () => {
  const ctx = await makeCtx();
  ctx.write("mods/AAA-1.0.jar", "aaa");
  const r = await json(ctx, { method: "GET", url: "/api/system" });
  assert.equal(r.status, 200);
  assert.equal(r.body.version, 1);
  assert.equal(typeof r.body.fingerprint, "string");
  assert.equal(r.body.fingerprint.length, 64);
  assert.equal(typeof r.body.fingerprintAt, "string");
  assert.ok(r.body.fingerprintAt.length > 0);
  assert.equal(r.body.driftWarning, null, "没有漂移时必须是 null，不能是 undefined 或 {}");
});

// ---- WO-02：服务端自有文件收进库 ----

/** 造一个「服务端实例 config 目录下多出几个文件」的场景，返回 ctx。 */
async function makeAdoptCtx(): Promise<Ctx> {
  const ctx = await makeCtx();
  ctx.write("config/a.cfg", "a");
  ctx.write("config/shared.cfg", "from-repo");
  // 实例侧：repo 里有的两个文件 + 三个 repo 没有的（模组自生成 / 用户游戏内配的）
  const instConfig = path.join(ctx.tmp, "mcs-config");
  fs.writeFileSync(path.join(instConfig, "a.cfg"), "a");
  fs.writeFileSync(path.join(instConfig, "shared.cfg"), "from-instance");
  fs.mkdirSync(path.join(instConfig, "gtit", "trade"), { recursive: true });
  fs.writeFileSync(path.join(instConfig, "gtit", "trade", "pages.json"), '{"pages":[]}');
  fs.mkdirSync(path.join(instConfig, "enderio"), { recursive: true });
  fs.writeFileSync(path.join(instConfig, "enderio", "PoweredSpawnerConfig_User.json"), "{}");
  fs.writeFileSync(path.join(instConfig, "server-only.cfg"), "server-only");
  return ctx;
}

test("WO-02：收不存在的路径 / 不在 skippedRemoves 的路径 → 400", async () => {
  const ctx = await makeAdoptCtx();

  // config/shared.cfg 两边都有、内容不同 —— 它在 updates 里，不在 skippedRemoves 里
  let r = await json(ctx, {
    method: "POST",
    url: "/api/instance/adopt",
    payload: { paths: ["config/shared.cfg"] },
  });
  assert.equal(r.status, 400);
  assert.ok(r.body.failed.some((f: any) => f.error === "path not adoptable"));
  assert.deepEqual(r.body.adopted, []);

  // 胡乱编一个不存在的路径
  r = await json(ctx, { method: "POST", url: "/api/instance/adopt", payload: { paths: ["config/nope.cfg"] } });
  assert.equal(r.status, 400);

  // 空数组 / 非数组
  r = await json(ctx, { method: "POST", url: "/api/instance/adopt", payload: { paths: [] } });
  assert.equal(r.status, 400);
  r = await json(ctx, { method: "POST", url: "/api/instance/adopt", payload: { paths: "config/a.cfg" } });
  assert.equal(r.status, 400);
});

test("WO-02：收一个文件 → 仓库里出现，再 preview 就不再是 skippedRemoves", async () => {
  const ctx = await makeAdoptCtx();
  const before = await json(ctx, { method: "GET", url: "/api/sync/preview" });
  assert.ok(before.body.skippedRemoves.includes("config/gtit/trade/pages.json"), "先得在服务端自有清单里");
  assert.ok(!ctx.exists("config/gtit/trade/pages.json"));

  const r = await json(ctx, {
    method: "POST",
    url: "/api/instance/adopt",
    payload: { paths: ["config/gtit/trade/pages.json"] },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.adopted, ["config/gtit/trade/pages.json"]);
  assert.equal(r.body.version, 2, "收进库要发一次版本号");

  assert.ok(ctx.exists("config/gtit/trade/pages.json"), "仓库里必须出现");
  assert.equal(ctx.read("config/gtit/trade/pages.json").toString(), '{"pages":[]}', "内容要原样");

  const after = await json(ctx, { method: "GET", url: "/api/sync/preview" });
  assert.ok(!after.body.skippedRemoves.includes("config/gtit/trade/pages.json"), "收完之后不该再列在这里");
});

/**
 * 把几个路径强行标成「服务端自有」，用来验证收进库时对「仓库里已有同名文件」的判定。
 *
 * 正常流程下 skippedRemoves 里的文件仓库里都没有，所以 needsConfirm 只有在
 * **竞争**时才出现：用户看到预览之后、点按钮之前，仓库里恰好多了这个文件。
 * 这里用 planOverride 复现那段时间差（真实场景详见 McInstance.adopt 的注释）。
 */
function planWithSkipped(ctx: Ctx, dirPath: string, rels: string[]): SyncPlan {
  const plan = ctx.instance.plan();
  const d = plan.dirs.find((x) => x.path === dirPath);
  if (!d) throw new Error(`plan 里没有 ${dirPath}`);
  d.skippedRemoves = [...d.skippedRemoves, ...rels];
  plan.skippedRemoves = [...plan.skippedRemoves, ...rels.map((r) => `${dirPath}/${r}`)];
  return plan;
}

test("WO-02：目标已存在且内容不同、confirm=false → needsConfirm，仓库文件不动", async () => {
  const ctx = await makeAdoptCtx();
  // 模拟「预览之后仓库里多了这个文件」
  ctx.write("config/gtit/trade/pages.json", "REPO-VERSION");
  const plan = planWithSkipped(ctx, "config", ["gtit/trade/pages.json"]);

  const r = ctx.instance.adopt(["config/gtit/trade/pages.json"], false, plan);
  assert.deepEqual(r.needsConfirm, ["config/gtit/trade/pages.json"]);
  assert.deepEqual(r.adopted, []);
  assert.equal(ctx.read("config/gtit/trade/pages.json").toString(), "REPO-VERSION", "没确认就不能覆盖仓库");

  // confirm:true 之后才覆盖
  const r2 = ctx.instance.adopt(["config/gtit/trade/pages.json"], true, plan);
  assert.deepEqual(r2.adopted, ["config/gtit/trade/pages.json"]);
  assert.equal(ctx.read("config/gtit/trade/pages.json").toString(), '{"pages":[]}');
});

test("WO-02：两边内容相同 → unchanged，不发版本号", async () => {
  const ctx = await makeAdoptCtx();
  // 仓库里已有同名同内容的文件（同样模拟预览后的变化）
  ctx.write("config/enderio/PoweredSpawnerConfig_User.json", "{}");
  const plan = planWithSkipped(ctx, "config", ["enderio/PoweredSpawnerConfig_User.json"]);

  const before = ctx.core.version;
  const r = ctx.instance.adopt(["config/enderio/PoweredSpawnerConfig_User.json"], false, plan);
  assert.deepEqual(r.unchanged, ["config/enderio/PoweredSpawnerConfig_User.json"]);
  assert.deepEqual(r.adopted, []);
  assert.equal(ctx.core.version, before, "没有实际写入就不该发号");
  assert.equal(ctx.read("config/enderio/PoweredSpawnerConfig_User.json").toString(), "{}");
});

test("WO-02：paths 超过 200 条 → 400", async () => {
  const ctx = await makeAdoptCtx();
  const many = Array.from({ length: 201 }, (_, i) => `config/x${i}.cfg`);
  const r = await json(ctx, { method: "POST", url: "/api/instance/adopt", payload: { paths: many } });
  assert.equal(r.status, 400);
  assert.ok(String(r.body.error).includes("200"), `报错要说明上限：${r.body.error}`);
});

test("WO-02：路径带 .. 或绝对是绝对路径 → 400，仓库里不留东西", async () => {
  const ctx = await makeAdoptCtx();
  const bad = ["config/../../etc/passwd", "/etc/passwd", "C:\\Windows\\win.ini", "config/gtit/../../escape.cfg"];
  for (const p of bad) {
    const r = await json(ctx, { method: "POST", url: "/api/instance/adopt", payload: { paths: [p], confirm: true } });
    assert.equal(r.status, 400, `${p} 必须被拒`);
    assert.deepEqual(r.body.adopted, [], `${p} 不能真的写进去`);
  }
  assert.ok(!ctx.exists("escape.cfg"), "越界路径不能在仓库根上留下文件");
});

// ---- WO-05：改库之后清单缓存必须失效 ----

test("WO-05：收进库之后不点刷新，/manifest 的版本号与 /health 一致且新文件可见", async () => {
  const ctx = await makeAdoptCtx();

  // 先拉一次清单，把缓存建立起来（真实场景：用户先看过预览/清单才去点收进库）
  const before = await manifestOf(ctx);
  assert.ok(!before.files.some((f: any) => f.path === "config/gtit/trade/pages.json"), "收之前清单里不该有");
  assert.equal(before.version, ctx.core.version);

  const r = await json(ctx, {
    method: "POST",
    url: "/api/instance/adopt",
    payload: { paths: ["config/gtit/trade/pages.json"] },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.adopted, ["config/gtit/trade/pages.json"]);

  // 关键：中间不调 /api/manifest/refresh
  const health = await json(ctx, { method: "GET", url: "/health" });
  const sys = await json(ctx, { method: "GET", url: "/api/system" });
  const after = await manifestOf(ctx);

  assert.equal(health.body.version, r.body.version, "/health 要和 adopt 返回的版本号一致");
  assert.equal(sys.body.version, r.body.version, "/api/system 要和 adopt 返回的版本号一致");
  assert.equal(after.version, r.body.version, "/manifest 必须立刻跟上，不能还是旧版本号");
  assert.ok(
    after.files.some((f: any) => f.path === "config/gtit/trade/pages.json"),
    "新收进库的文件必须立刻出现在清单里，否则客户端永远拿不到"
  );
});

test("WO-05：删除文件之后不点刷新，清单里该文件已消失且版本号 +1", async () => {
  const ctx = await makeAdoptCtx();

  // 先拉清单建立缓存，确认待删文件在清单里
  const before = await manifestOf(ctx);
  assert.ok(before.files.some((f: any) => f.path === "config/a.cfg"), "删之前清单里要有");
  const versionBefore = before.version;

  const del = await json(ctx, { method: "DELETE", url: "/api/dirs/file?path=config/a.cfg" });
  assert.equal(del.status, 200);

  const after = await manifestOf(ctx);
  assert.equal(after.version, versionBefore + 1, "删一个文件只发一次号");
  assert.ok(!after.files.some((f: any) => f.path === "config/a.cfg"), "删掉的文件必须立刻从清单里消失");

  const health = await json(ctx, { method: "GET", url: "/health" });
  assert.equal(health.body.version, after.version, "/health 与 /manifest 不能各说各话");
});

test("WO-05：submit() 之后版本只 +1 一次，清单里能立刻看到上交的 union 档", async () => {
  const ctx = await makeCtx();
  // 先拉清单建立缓存
  const before = await manifestOf(ctx, "default");
  const versionBefore = before.version;
  assert.ok(!before.files.some((f: any) => f.localPath === "journeymap/x.txt"));

  const obj = await submitTar(ctx, { "journeymap/x.txt": "from-client" }, "default");
  assert.equal(obj.version, versionBefore + 1, "一次 submit 只能 +1，不能因为 bumpVersion 与旧的 invalidate 重复而多发");

  const after = await manifestOf(ctx, "default");
  assert.equal(after.version, obj.version, "/manifest 要跟上 submit 的版本号");
  assert.ok(
    after.files.some((f: any) => f.localPath === "journeymap/x.txt"),
    "上交的文件必须立刻在清单里（journeymap 是 perAccount，清单里的 path 带 profiles/<档案>/ 前缀，用 localPath 比）"
  );
});

test("WO-05：保存 config 之后不点刷新，清单里立刻是新内容（不是旧 sha256）", async () => {
  const ctx = await makeAdoptCtx();

  // 先拉清单建立缓存，记下 a.cfg 原来的 sha256
  const before = await manifestOf(ctx);
  const oldEntry = before.files.find((f: any) => f.localPath === "config/a.cfg");
  assert.ok(oldEntry, "夹具里要有 config/a.cfg");
  const oldSha = oldEntry.sha256;
  const versionBefore = before.version;

  const save = await json(ctx, {
    method: "PUT",
    url: "/api/config/file",
    payload: { path: "config/a.cfg", content: "a-改过了" },
  });
  assert.equal(save.status, 200);

  const after = await manifestOf(ctx);
  const newEntry = after.files.find((f: any) => f.localPath === "config/a.cfg");
  assert.ok(newEntry, "改完还得在清单里");
  assert.notEqual(newEntry.sha256, oldSha, "清单里的 sha256 必须是改后的，否则客户端以为没变、不会下载");
  assert.equal(newEntry.size, Buffer.byteLength("a-改过了"), "size 也要跟着更新");
  assert.equal(after.version, versionBefore + 1, "保存 config 发一次号");
  assert.equal(after.version, ctx.core.version, "清单版本号要和服务端版本号一致");
});

test("WO-05：套用模板之后清单立刻按新规则重建，不需要再点刷新", async () => {
  const ctx = await makeCtx();
  ctx.write("mods/AAA-1.0.jar", "jarbytes");
  ctx.write("config/a.cfg", "a");

  // 先拉清单建立缓存（此时按 DIRS 的四条规则）
  const before = await manifestOf(ctx);
  const versionBefore = before.version;

  // 套用 gtnh 模板：规则与夹具的 DIRS 不同（多出 scripts/resourcepacks/resources）
  const preset = await json(ctx, { method: "POST", url: "/api/dirs/rules/preset", payload: { id: "gtnh" } });
  assert.equal(preset.status, 200);

  const after = await manifestOf(ctx);
  assert.equal(after.version, ctx.core.version, "清单版本号必须与服务端一致");
  assert.ok(after.version > versionBefore, "改规则要发号");
  // 规则变了，清单的 dirs 段必须跟着变（旧缓存会一直报着旧的四条规则）
  assert.ok(
    JSON.stringify(after.dirs) !== JSON.stringify(before.dirs),
    "规则改完之后清单的 dirs 段必须重建，不能还是旧缓存"
  );
  assert.ok(after.dirs.length > before.dirs.length, "gtnh 模板的规则条数比夹具多");
});

test("agent 包上传/查看/下载 + 客户端版本上报", async () => {
  const ctx = await makeCtx();
  const mp = multipart({ version: "0.3.0" }, { name: "agent.jar", data: Buffer.from("JARDATA") });
  const up = await json(ctx, {
    method: "POST",
    url: "/api/agent/upload",
    payload: mp.payload,
    headers: { "content-type": mp.contentType },
  });
  assert.equal(up.status, 200);
  assert.equal(up.body.latest.version, "0.3.0");

  const list = await json(ctx, { method: "GET", url: "/api/agent" });
  assert.equal(list.body.latest.version, "0.3.0");

  const dl = await api(ctx, { method: "GET", url: "/api/agent/download" });
  assert.equal(dl.statusCode, 200);
  assert.equal(dl.rawPayload.toString(), "JARDATA");

  // 客户端拉清单时上报版本
  await ctx.app.inject({ method: "GET", url: "/manifest?machine=zrp-pc&profile=Fgod", headers: { "x-agent-version": "0.2.5" } });
  const list2 = await json(ctx, { method: "GET", url: "/api/agent" });
  const client = list2.body.clients.find((c: any) => c.machine === "zrp-pc");
  assert.equal(client.agentVersion, "0.2.5");
});

test("总览数字对得上", async () => {
  const ctx = await makeCtx();
  ctx.write("mods/AAA-1.0.jar", "aaa");
  ctx.write("mods/BBB-1.0.jar", "bbbb");
  ctx.write("config/a.cfg", "cc");
  const { body } = await json(ctx, { method: "GET", url: "/api/overview" });
  assert.equal(body.mods, 2);
  assert.equal(body.configFiles, 1);
  assert.equal(body.version, 1);
  assert.equal(body.recycle.count, 0);
});

test("agent 公开端点免登录可取（客户端用）", async () => {
  const ctx = await makeCtx();
  const none = await ctx.app.inject({ method: "GET", url: "/agent/version" });
  assert.equal(none.statusCode, 404);

  const mp = multipart({ version: "0.3.0" }, { name: "a.jar", data: Buffer.from("JAR") });
  await json(ctx, {
    method: "POST",
    url: "/api/agent/upload",
    payload: mp.payload,
    headers: { "content-type": mp.contentType },
  });

  const v = await ctx.app.inject({ method: "GET", url: "/agent/version" }); // 不带 cookie
  assert.equal(v.statusCode, 200);
  assert.equal(v.json().version, "0.3.0");
  const jar = await ctx.app.inject({ method: "GET", url: "/agent/latest.jar" });
  assert.equal(jar.statusCode, 200);
  assert.equal(jar.rawPayload.toString(), "JAR");
});

test("readJarMeta 能从 mcmod.info 兜底（1.7.10 Forge 常见）", () => {
  const jar = makeJar({
    "mcmod.info": JSON.stringify([{ modid: "gtnh", name: "GT New Horizons", description: "困难整合包" }]),
  });
  const m = readJarMeta(jar);
  assert.equal(m.name, "GT New Horizons");
  assert.equal(m.desc, "困难整合包");
  assert.equal(m.source, "mcmod.info");
});

// ---------------------------------------------------------------------------
// 「全服统一 / 每人一份 / 按项合并」策略
// ---------------------------------------------------------------------------

function writeOctal(header: Buffer, offset: number, length: number, value: number): void {
  header.write(value.toString(8).padStart(length - 1, "0"), offset, "ascii");
  header[offset + length - 1] = 0;
}

function ustarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512);
  const nameBytes = Buffer.from(name, "utf-8");
  if (nameBytes.length <= 100) nameBytes.copy(header, 0);
  else {
    const idx = name.lastIndexOf("/");
    Buffer.from(name.slice(idx + 1), "utf-8").copy(header, 0);
    Buffer.from(name.slice(0, idx), "utf-8").copy(header, 345);
  }
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header[156] = 0x30;
  header.write("ustar", 257, "ascii");
  header[262] = 0;
  header.write("00", 263, "ascii");
  for (let i = 148; i < 156; i++) header[i] = 0x20;
  let sum = 0;
  for (const b of header) sum += b;
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  return header;
}

function makeTarGz(entries: Record<string, Buffer | string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, data] of Object.entries(entries)) {
    const buf = typeof data === "string" ? Buffer.from(data) : data;
    blocks.push(ustarHeader(name, buf.length), buf);
    const pad = (512 - (buf.length % 512)) % 512;
    if (pad) blocks.push(Buffer.alloc(pad));
  }
  blocks.push(Buffer.alloc(512), Buffer.alloc(512));
  return zlib.gzipSync(Buffer.concat(blocks));
}

async function putStrategy(ctx: Ctx, payload: any): Promise<{ status: number; body: any }> {
  return json(ctx, { method: "PUT", url: "/api/config/strategy", payload });
}

async function manifestOf(ctx: Ctx, profile?: string): Promise<any> {
  const url = profile ? `/manifest?profile=${profile}` : "/manifest";
  const res = await ctx.app.inject({ method: "GET", url, headers: { "x-sync-token": "submit-token" } });
  assert.equal(res.statusCode, 200);
  return res.json();
}

async function submitTar(ctx: Ctx, entries: Record<string, string>, profile?: string): Promise<any> {
  const url = profile ? `/submit?profile=${profile}` : "/submit";
  const res = await ctx.app.inject({
    method: "POST",
    url,
    headers: { "x-sync-token": "submit-token", "content-type": "application/gzip" },
    payload: makeTarGz(entries),
  });
  assert.equal(res.statusCode, 200);
  return res.json();
}

const WAILA = "B:showOreDictTooltip=true\nI:waila.cfg.posx=0\nS:name=waila\n";

test("策略：单文件设「每人一份」→ 父规则挖洞、清单落到 profiles/<档案>/、铺底只补缺", async () => {
  const ctx = await makeCtx();
  ctx.write("config/Waila.cfg", WAILA);
  ctx.write("config/gtnh/y.cfg", "yy");
  fs.mkdirSync(path.join(ctx.repo, "profiles", "Fgod"), { recursive: true });

  // 默认：全服统一
  const before = await json(ctx, { method: "GET", url: "/api/config/tree" });
  assert.equal(before.body.entries.find((e: any) => e.name === "Waila.cfg").strategy, "shared");
  const m0 = await manifestOf(ctx);
  assert.ok(m0.files.some((f: any) => f.path === "config/Waila.cfg"));
  assert.ok(!m0.files.some((f: any) => f.dir === "config/Waila.cfg"));

  const put = await putStrategy(ctx, { path: "config/Waila.cfg", mode: "union" });
  assert.equal(put.status, 200);
  assert.equal(put.body.seeded.files, 1);
  assert.deepEqual(put.body.seeded.profiles, ["Fgod"]);
  // 父规则被挖洞 + 新规则落在 config/Waila.cfg
  const parent = put.body.dirs.find((d: any) => d.path === "config");
  assert.deepEqual(parent.exclude, ["config/Waila.cfg"]);
  const rule = put.body.dirs.find((d: any) => d.path === "config/Waila.cfg");
  assert.equal(rule.mode, "union");
  assert.equal(rule.perAccount, true);
  assert.equal(rule.tier, "union");
  // 铺底：按切换前那份内容给已有档案复制一份
  assert.equal(ctx.read("profiles/Fgod/config/Waila.cfg").toString(), WAILA);

  const mf = await manifestOf(ctx, "Fgod");
  assert.ok(!mf.files.some((f: any) => f.path === "config/Waila.cfg"), "统一那份不该再下发");
  const uf = mf.files.find((f: any) => f.dir === "config/Waila.cfg");
  assert.equal(uf.path, "profiles/Fgod/config/Waila.cfg");
  assert.equal(uf.localPath, "config/Waila.cfg");
  assert.equal(uf.tier, "union");

  // 树上能看到：自己设的 vs 继承来的
  const after = await json(ctx, { method: "GET", url: "/api/config/tree" });
  const w = after.body.entries.find((e: any) => e.name === "Waila.cfg");
  assert.equal(w.strategy, "union");
  assert.equal(w.strategyInherited, false);
  const dir = await json(ctx, { method: "GET", url: "/api/config/tree?path=config" });
  assert.equal(dir.status, 200);

  // 改回全服统一：规则回到基础集合
  const back = await putStrategy(ctx, { path: "config/Waila.cfg", mode: "shared" });
  assert.equal(back.status, 200);
  assert.deepEqual(back.body.overrides, []);
  assert.equal(back.body.removed.mode, "union");
  assert.deepEqual(back.body.dirs.find((d: any) => d.path === "config").exclude, []);
  const m2 = await manifestOf(ctx);
  assert.ok(m2.files.some((f: any) => f.path === "config/Waila.cfg"));
});

test("策略：目录设「每人一份」→ 整目录挖洞 + 该目录下文件都在各档案那份里", async () => {
  const ctx = await makeCtx();
  ctx.write("config/NEI/client.cfg", "inventory.hidden=false\n");
  ctx.write("config/NEI/handlers.cfg", "x=1\n");
  ctx.write("config/other.cfg", "o=1\n");

  const put = await putStrategy(ctx, { path: "config/NEI", mode: "union" });
  assert.equal(put.status, 200);
  assert.deepEqual(put.body.dirs.find((d: any) => d.path === "config").exclude, ["config/NEI/**"]);

  // 档案还没有副本时：清单里这个目录一个文件都没有（客户端保留本地那份，退出时上交）
  const mfEmpty = await manifestOf(ctx, "pxtwocat");
  assert.ok(!mfEmpty.files.some((f: any) => f.dir === "config/NEI"));
  assert.ok(mfEmpty.files.some((f: any) => f.path === "config/other.cfg"), "同目录下别的文件照旧统一下发");

  // 真实场景：档案已存在 → 切策略时已铺底（或客户端上交过一次），清单里就是 profiles/<档案>/config/NEI/...
  fs.mkdirSync(path.join(ctx.repo, "profiles", "Fgod", "config", "NEI"), { recursive: true });
  fs.writeFileSync(
    path.join(ctx.repo, "profiles", "Fgod", "config", "NEI", "client.cfg"),
    "inventory.hidden=true\n"
  );
  const mf = await manifestOf(ctx, "Fgod");
  const nei = mf.files.find((f: any) => f.dir === "config/NEI" && f.localPath === "config/NEI/client.cfg");
  assert.equal(nei.path, "profiles/Fgod/config/NEI/client.cfg");
  assert.equal(nei.tier, "union");
  assert.ok(!mf.files.some((f: any) => f.path === "config/NEI/client.cfg"));

  // 上交：union 目录照收
  const obj = await submitTar(ctx, { "config/NEI/client.cfg": "inventory.hidden=true\n" }, "Fgod");
  assert.ok(obj.accepted.includes("config/NEI/client.cfg"));
  assert.deepEqual(obj.rejected, []);
  assert.equal(ctx.read("profiles/Fgod/config/NEI/client.cfg").toString(), "inventory.hidden=true\n");
});

test("策略：单文件设「按项合并」→ 各档案一份 .key.txt，上交按键行逐项合并、别的项不丢", async () => {
  const ctx = await makeCtx();
  const orig = "inventory.hidden=false\ngui.scale=2\nnotAKeyLine\n";
  ctx.write("config/NEI/client.cfg", orig);
  fs.mkdirSync(path.join(ctx.repo, "profiles", "default"), { recursive: true });

  const put = await putStrategy(ctx, {
    path: "config/NEI/client.cfg",
    mode: "line-union",
    linePrefix: "",
    keyStyle: "option",
  });
  assert.equal(put.status, 200);
  const rule = put.body.dirs.find((d: any) => d.path === "config/NEI/client.cfg");
  assert.equal(rule.mode, "line-union");
  assert.equal(rule.keyStyle, "option");
  // 铺底：把「键行」抽成 .key.txt（嵌套路径保留目录）
  assert.equal(
    ctx.read("profiles/default/config/NEI/client.key.txt").toString(),
    "inventory.hidden=false\ngui.scale=2\n"
  );

  const mf = await manifestOf(ctx, "default");
  const entry = mf.files.find((f: any) => f.dir === "config/NEI/client.cfg");
  assert.equal(entry.path, "profiles/default/config/NEI/client.key.txt");
  assert.equal(entry.localPath, "config/NEI/client.cfg");
  assert.equal(entry.keyStyle, "option");
  assert.equal(entry.linePrefix, undefined); // 空前缀不下发

  // 上交：只改一项，另一项与新增项都要在（逐项合并）
  const obj = await submitTar(ctx, { "config/NEI/client.cfg": "inventory.hidden=true\nnewthing=5\n" }, "default");
  assert.ok(obj.accepted.includes("config/NEI/client.cfg"));
  assert.equal(obj.keyLines, 3); // 合并结果里一共 3 个键（原有的两项 + 新增的一项）
  const merged = ctx.read("profiles/default/config/NEI/client.key.txt").toString();
  assert.ok(merged.includes("inventory.hidden=true"));
  assert.ok(merged.includes("gui.scale=2"));
  assert.ok(merged.includes("newthing=5"));
  assert.ok(!merged.includes("notAKeyLine"));
  assert.equal(ctx.read("config/NEI/client.cfg").toString(), orig, "统一那份不动");

  // 再来一轮：第一轮的项还在
  await submitTar(ctx, { "config/NEI/client.cfg": "gui.scale=3\n" }, "default");
  const merged2 = ctx.read("profiles/default/config/NEI/client.key.txt").toString();
  assert.ok(merged2.includes("gui.scale=3"));
  assert.ok(merged2.includes("newthing=5"));
});

test("策略：Forge 的 B:名=值 也能按项合并（keyStyle=option 取第一个 = 之前）", async () => {
  const ctx = await makeCtx();
  ctx.write("config/Waila.cfg", "B:showOreDictTooltip=true\nI:posx=0\nB:other=false\n");
  fs.mkdirSync(path.join(ctx.repo, "profiles", "default"), { recursive: true });
  const put = await putStrategy(ctx, { path: "config/Waila.cfg", mode: "line-union" });
  assert.equal(put.status, 200);
  assert.equal(put.body.dirs.find((d: any) => d.path === "config/Waila.cfg").keyStyle, "option");
  const obj = await submitTar(ctx, { "config/Waila.cfg": "B:other=true\n" });
  assert.equal(obj.keyLines, 3);
  const merged = ctx.read("profiles/default/config/Waila.key.txt").toString();
  assert.ok(merged.includes("B:other=true"), merged);
  assert.ok(!merged.includes("B:other=false"));
  assert.ok(merged.includes("B:showOreDictTooltip=true"), merged);
  assert.ok(merged.includes("I:posx=0"), merged);
});

test("策略校验：目录不能按项合并、不能嵌套、只能在全服统一目录下、路径必须存在", async () => {
  const ctx = await makeCtx();
  ctx.write("config/gtnh/y.cfg", "y");
  ctx.write("config/gtnh/deep/x.cfg", "x");

  assert.equal((await putStrategy(ctx, { path: "config/gtnh", mode: "line-union" })).status, 400);
  assert.equal((await putStrategy(ctx, { path: "mods/AAA.jar", mode: "union" })).status, 400);
  assert.equal((await putStrategy(ctx, { path: "config/nope.cfg", mode: "union" })).status, 400);
  assert.equal((await putStrategy(ctx, { path: "config", mode: "union" })).status, 400); // 不能把整个 config 变各人各样
  assert.equal((await putStrategy(ctx, { path: "config/gtnh/y.cfg", mode: "bad" })).status, 400);

  // 自上而下：父目录先设，子文件再设 → 拒绝
  assert.equal((await putStrategy(ctx, { path: "config/gtnh", mode: "union" })).status, 200);
  const nested = await putStrategy(ctx, { path: "config/gtnh/deep/x.cfg", mode: "union" });
  assert.equal(nested.status, 400);
  assert.match(nested.body.error, /上层/);
  // 自下而上：子文件先设，父目录再设 → 拒绝
  const ctx2 = await makeCtx();
  ctx2.write("config/gtnh/y.cfg", "y");
  ctx2.write("config/gtnh/deep/x.cfg", "x");
  assert.equal((await putStrategy(ctx2, { path: "config/gtnh/deep/x.cfg", mode: "union" })).status, 200);
  const nested2 = await putStrategy(ctx2, { path: "config/gtnh", mode: "union" });
  assert.equal(nested2.status, 400);
  assert.match(nested2.body.error, /底下/);
});

test("策略：能读到「当前生效的规则」列表（管理台照着显示）", async () => {
  const ctx = await makeCtx();
  ctx.write("config/Waila.cfg", "B:x=true\n");
  await putStrategy(ctx, { path: "config/Waila.cfg", mode: "line-union", linePrefix: "B:", keyStyle: "option" });
  const st = await json(ctx, { method: "GET", url: "/api/config/strategy" });
  assert.equal(st.status, 200);
  assert.equal(st.body.overrides.length, 1);
  assert.equal(st.body.overrides[0].path, "config/Waila.cfg");
  assert.deepEqual(st.body.overridableDirs, ["mods", "config", "resourcepacks"]);
  const rule = st.body.dirs.find((d: any) => d.path === "config/Waila.cfg");
  assert.equal(rule.linePrefix, "B:");
  assert.equal(rule.keyStyle, "option");
});

// ---------------------------------------------------------------------------
// 一键接入器（.cmd + .ps1）
// ---------------------------------------------------------------------------

test("一键接入的 .ps1 公开可取、带 BOM、不含提交令牌", async () => {
  const ctx = await makeCtx();
  const res = await ctx.app.inject({ method: "GET", url: "/api/agent/setup.ps1" });
  assert.equal(res.statusCode, 200);
  const body = res.rawPayload.toString("utf8");
  // 带 BOM：PowerShell 5.1 读 UTF-8 无 BOM 会按 CP936 解码，中文乱码且语法报错
  assert.equal(body.charCodeAt(0), 0xfeff);
  assert.match(body, /PrismLauncher/);
  assert.match(body, /-javaagent/);
  assert.match(body, /\.minecraft/);
  assert.ok(!body.includes("submit-token"), "公开脚本里不能出现提交令牌");
  // Prism 的 INI 会把反斜杠当转义吃掉，instance.cfg 里必须写正斜杠
  assert.ok(body.includes("$posixJar"), "instance.cfg 里的路径要转成正斜杠");
  // 继承已有配置里的 keepGlobs / accounts —— 丢了会删错文件（2026-11-26 删过 279 个）
  assert.ok(body.includes("if ($carry)"), "要继承已有配置");
  // JvmArgs / OverrideJavaArgs 必须落在 [General] 段：老实现追加到文件末尾，落进 [UI] 段等于没写
  assert.ok(body.includes("$generalIdx"), "[General] 段定位");
  assert.ok(body.includes("$body[$i].Trim() -eq '[General]'"), "[General] 段定位");
  assert.ok(body.includes("$stray"), "写完要回读校验段归属");
  assert.ok(!body.includes("$out.Add('JvmArgs=' + $newJvm)\n  [System.IO.File]::WriteAllLines"), "不许再追加到文件末尾");
  // 自更新壳：脚本必须自己装壳并指向壳，否则每台新机器都要手工换 jar
  assert.ok(body.includes("gtnh-sync-bootstrap.jar"), "要装自更新壳");
  assert.ok(body.includes("$bootB64 = @'"), "壳要以内嵌 base64 提供（服务端没有壳的下载端点）");
  assert.ok(body.includes("$bootOk"), "壳写完要校验");
  assert.ok(/if \(\$posixBoot -match/.test(body), "-javaagent 默认指向壳");
  assert.ok(body.includes("回退为直接挂 agent"), "壳失败要回退到裸 agent");
});

test("一键接入的 .cmd 必须登录；内容含服务端地址与提交令牌，并指向 .ps1", async () => {
  const ctx = await makeCtx();
  const anon = await ctx.app.inject({ method: "GET", url: "/api/agent/setup.cmd" });
  assert.equal(anon.statusCode, 401);

  const res = await api(ctx, {
    method: "GET",
    url: "/api/agent/setup.cmd",
    headers: { host: "192.168.50.42:38081" },
  });
  assert.equal(res.statusCode, 200);
  const body = res.rawPayload.toString("utf8");
  assert.ok(body.includes("http://192.168.50.42:38081"), "服务端地址要按请求的 Host 生成");
  assert.ok(body.includes("submit-token"), "要内嵌提交令牌，小白不用手抄");
  assert.ok(body.includes("/api/agent/setup.ps1"));
  assert.match(body, /^@echo off/);
});
