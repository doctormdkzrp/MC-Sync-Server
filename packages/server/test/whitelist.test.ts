import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTmp } from "./tmp.js";

import { DirRule, ServerConfig } from "../src/config.js";
import { SyncCore } from "../src/core.js";
import { AdminStore } from "../src/admin/store.js";
import { McInstance } from "../src/admin/mcinstance.js";
import { buildApp } from "../src/server.js";
import { groupWhitelist, matchesAny, normalizeWhitelist, segmentMatch, whitelistMatch } from "../src/whitelist.js";

// --- 纯函数口径 -------------------------------------------------------------

test("白名单：单层通配 * 不跨目录", () => {
  assert.equal(segmentMatch("*.cfg", "GregTech.cfg"), true);
  assert.equal(segmentMatch("*.cfg", "a/b.cfg"), false);
  assert.equal(segmentMatch("GregTech/*.cfg", "GregTech/a.cfg"), true);
  assert.equal(whitelistMatch("IguanaTinkerTweaks/*.cfg", "IguanaTinkerTweaks/main.cfg"), true);
  assert.equal(whitelistMatch("IguanaTinkerTweaks/*.cfg", "IguanaTinkerTweaks/sub/main.cfg"), false);
});

test("白名单：精确路径大小写不敏感，段数必须一致", () => {
  assert.equal(whitelistMatch("GregTech/GregTech.cfg", "gregtech/gregtech.cfg"), true);
  assert.equal(whitelistMatch("GregTech/GregTech.cfg", "GregTech/Other.cfg"), false);
  assert.equal(whitelistMatch("GregTech.cfg", "GregTech/GregTech.cfg"), false);
});

test("白名单：写不写 config/ 前缀都认", () => {
  assert.equal(whitelistMatch("config/GregTech/GregTech.cfg", "GregTech/GregTech.cfg"), true);
  assert.equal(whitelistMatch("GregTech/GregTech.cfg", "config/GregTech/GregTech.cfg"), true);
});

test("白名单：空数组 ≠ 全部同步", () => {
  assert.equal(matchesAny([], "GregTech/GregTech.cfg"), false);
  assert.equal(matchesAny(undefined, "GregTech/GregTech.cfg"), false);
  assert.equal(matchesAny(null, "GregTech/GregTech.cfg"), false);
  assert.equal(matchesAny(["GregTech/GregTech.cfg"], "GregTech/GregTech.cfg"), true);
});

test("白名单：校验拒绝绝对路径、.. 与根目录", () => {
  const bad = normalizeWhitelist(["/etc/passwd", "E:/x.cfg", "../outside.cfg", "", "config", "a/../../b.cfg"]);
  assert.equal(bad.list.length, 0);
  assert.equal(bad.errors.length, 6);
});

test("白名单：校验规整反斜杠并去重排序", () => {
  const ok = normalizeWhitelist(["b/B.cfg", "a/A.cfg", "a\\A.cfg", "./c/C.cfg"]);
  assert.deepEqual(ok.list, ["a/A.cfg", "b/B.cfg", "c/C.cfg"]);
  assert.equal(ok.errors.length, 0);
});

test("白名单：按一级目录分组", () => {
  const g = groupWhitelist(["a/x.cfg", "a/y.cfg", "b/*.cfg", "root.cfg"]);
  assert.deepEqual(g.groups["a"], ["a/x.cfg", "a/y.cfg"]);
  assert.deepEqual(g.groups["b"], ["b/*.cfg"]);
  assert.deepEqual(g.groups["(config 根目录)"], ["root.cfg"]);
  assert.deepEqual(g.wildcard, ["b/*.cfg"]);
});

// --- configOutOfScope -------------------------------------------------------

const DIRS: DirRule[] = [
  { path: "mods", tier: "authoritative", owner: "both", mode: "mirror", exclude: [] },
  { path: "config", tier: "authoritative", owner: "both", mode: "mirror", exclude: [], syncAdds: false, syncRemoves: false },
];

function setup(): { cfg: ServerConfig; store: AdminStore; instance: McInstance; repo: string; inst: string } {
  const tmp = mkTmp("mc-sync-whitelist-");
  const repo = path.join(tmp, "repo");
  const inst = path.join(tmp, "inst-config");
  fs.mkdirSync(path.join(repo, "mods"), { recursive: true });
  fs.mkdirSync(path.join(repo, "config", "GregTech"), { recursive: true });
  fs.mkdirSync(path.join(repo, "config", "journeymap"), { recursive: true });
  fs.mkdirSync(inst, { recursive: true });
  fs.writeFileSync(path.join(repo, "config", "GregTech", "GregTech.cfg"), "I:x=1\n");
  fs.writeFileSync(path.join(repo, "config", "journeymap", "waypoints.txt"), "hello\n");
  // 实例上：一个白名单内但内容不同、一个白名单外（必须完全不动）
  fs.mkdirSync(path.join(inst, "GregTech"), { recursive: true });
  fs.writeFileSync(path.join(inst, "GregTech", "GregTech.cfg"), "I:x=2\n");
  fs.mkdirSync(path.join(inst, "journeymap"), { recursive: true });
  fs.writeFileSync(path.join(inst, "journeymap", "waypoints.txt"), "local-only\n");

  const cfg: ServerConfig = {
    repo_root: repo,
    state_file: path.join(tmp, "state.json"),
    dirs: DIRS,
    mcs: { instanceConfigDir: inst },
  };
  const core = new SyncCore(cfg);
  const store = new AdminStore(path.join(tmp, "admin"), repo, [], cfg.admin);
  const instance = new McInstance(cfg, store);
  return { cfg, store, instance, repo, inst };
}

test("configOutOfScope：白名单外的文件不进 adds/updates/removes", () => {
  const { store, instance } = setup();
  store.setConfigWhitelist(["GregTech/*.cfg"]);
  const plan = instance.plan();
  const dir = plan.dirs.find((d) => d.path === "config")!;
  assert.equal(dir.updates.includes("GregTech/GregTech.cfg"), true);
  assert.equal(dir.updates.includes("journeymap/waypoints.txt"), false);
  assert.equal(dir.skippedRemoves.includes("journeymap/waypoints.txt"), false);
  assert.equal(dir.configOutOfScope, 1);
  assert.equal(plan.configOutOfScope, 1);
});

test("configOutOfScope：没配白名单 = 老行为，白名单外也照旧比对", () => {
  const { instance } = setup();
  const plan = instance.plan();
  const dir = plan.dirs.find((d) => d.path === "config")!;
  assert.equal(dir.configOutOfScope, undefined);
  assert.equal(plan.configOutOfScope, 0);
  assert.equal(dir.updates.includes("journeymap/waypoints.txt"), true);
});

test("configOutOfScope：空数组表示不同步任何 config，全部计入 outOfScope", () => {
  const { store, instance } = setup();
  store.setConfigWhitelist([]);
  const plan = instance.plan();
  const dir = plan.dirs.find((d) => d.path === "config")!;
  assert.deepEqual(dir.adds, []);
  assert.deepEqual(dir.updates, []);
  assert.deepEqual(dir.removes, []);
  assert.deepEqual(dir.skippedRemoves, []);
  assert.equal(dir.configOutOfScope, 2);
  assert.equal(plan.configOutOfScope, 2);
});

test("configOutOfScope：白名单只影响 config 规则，mods 不受限", () => {
  const { cfg, store } = setup();
  fs.writeFileSync(path.join(cfg.repo_root, "mods", "a.jar"), "x");
  store.setConfigWhitelist([]);
  const plan = new McInstance(cfg, store).plan();
  const mods = plan.dirs.find((d) => d.path === "mods")!;
  assert.equal(mods.adds.length, 1);
  assert.equal(mods.configOutOfScope, undefined);
});

test("manifest 带着白名单一起下发（客户端才知道同步范围）", () => {
  const { cfg, store } = setup();
  store.setConfigWhitelist(["GregTech/*.cfg"]);
  const core = new SyncCore(cfg);
  core.setConfigWhitelist(store.configWhitelist());
  const manifest = core.getManifest("default");
  assert.deepEqual(manifest.configWhitelist, ["GregTech/*.cfg"]);
});

test("manifest 没配白名单时不带这个字段（老客户端也不会误解成空数组）", () => {
  const { cfg } = setup();
  const manifest = new SyncCore(cfg).getManifest("default");
  assert.equal("configWhitelist" in manifest, false);
});

// --- HTTP 接口 ---------------------------------------------------------------

const ADMIN_TOKEN = "whitelist-test-token";
const COOKIE = "mcsync_admin";

async function makeApi(): Promise<{ app: any; store: AdminStore; cookie: string; repo: string; inst: string }> {
  const { cfg, store, repo, inst } = setup();
  cfg.admin = { ...(cfg.admin ?? {}), enabled: true, token: ADMIN_TOKEN };
  store.setToken(ADMIN_TOKEN);
  const core = new SyncCore(cfg);
  const instance = new McInstance(cfg, store);
  const app = buildApp(core, { store, instance, cfg });
  const res = await app.inject({ method: "POST", url: "/api/login", payload: { token: ADMIN_TOKEN } });
  const sc = res.headers["set-cookie"];
  const raw = Array.isArray(sc) ? sc[0] : String(sc);
  return { app, store, cookie: raw.split(";")[0].split("=")[1], repo, inst };
}

test("PUT /api/config/whitelist 落库并 bump 版本", async () => {
  const { app, store, cookie } = await makeApi();
  const before = (await app.inject({ method: "GET", url: "/manifest" })).json().version;
  const res = await app.inject({
    method: "PUT",
    url: "/api/config/whitelist",
    cookies: { [COOKIE]: cookie },
    payload: { whitelist: ["GregTech/*.cfg"] },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().whitelist, ["GregTech/*.cfg"]);
  assert.equal(res.json().source, "admin");
  assert.deepEqual(store.configWhitelist(), ["GregTech/*.cfg"]);
  const after = (await app.inject({ method: "GET", url: "/manifest" })).json();
  assert.equal(after.version, before + 1);
  assert.deepEqual(after.configWhitelist, ["GregTech/*.cfg"]);
});

test("PUT /api/config/whitelist 拒绝非法条目", async () => {
  const { app, cookie } = await makeApi();
  const res = await app.inject({
    method: "PUT",
    url: "/api/config/whitelist",
    cookies: { [COOKIE]: cookie },
    payload: { whitelist: ["../escape.cfg"] },
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().errors.length, 1);
});

test("PUT /api/config/whitelist 传 null 恢复「跟随配置文件」", async () => {
  const { app, store, cookie } = await makeApi();
  await app.inject({
    method: "PUT",
    url: "/api/config/whitelist",
    cookies: { [COOKIE]: cookie },
    payload: { whitelist: ["a.cfg"] },
  });
  const res = await app.inject({
    method: "PUT",
    url: "/api/config/whitelist",
    cookies: { [COOKIE]: cookie },
    payload: { whitelist: null },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(store.configWhitelist(), null);
  assert.equal(res.json().source, "default");
});

test("POST /api/config/whitelist/seed 合并，replace 才替换", async () => {
  const { app, cookie } = await makeApi();
  await app.inject({
    method: "PUT",
    url: "/api/config/whitelist",
    cookies: { [COOKIE]: cookie },
    payload: { whitelist: ["a/A.cfg"] },
  });
  const merged = await app.inject({
    method: "POST",
    url: "/api/config/whitelist/seed",
    cookies: { [COOKIE]: cookie },
    payload: { entries: ["b/B.cfg"] },
  });
  assert.equal(merged.statusCode, 200);
  assert.deepEqual(merged.json().whitelist, ["a/A.cfg", "b/B.cfg"]);
  const replaced = await app.inject({
    method: "POST",
    url: "/api/config/whitelist/seed",
    cookies: { [COOKIE]: cookie },
    payload: { entries: ["c/C.cfg"], replace: true },
  });
  assert.deepEqual(replaced.json().whitelist, ["c/C.cfg"]);
});

test("GET /api/config/diff 返回键级 before/after", async () => {
  const { app, cookie, repo, inst } = await makeApi();
  fs.mkdirSync(path.join(inst, "GregTech"), { recursive: true });
  fs.writeFileSync(path.join(inst, "GregTech", "GregTech.cfg"), "general {\n  I:x=2\n}\n");
  fs.writeFileSync(path.join(repo, "config", "GregTech", "GregTech.cfg"), "general {\n  I:x=1\n}\n");
  const res = await app.inject({
    method: "GET",
    url: "/api/config/diff?path=config/GregTech/GregTech.cfg",
    cookies: { [COOKIE]: cookie },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.instanceExists, true);
  assert.equal(body.changes.length, 1);
  assert.equal(body.changes[0].before, "2");
  assert.equal(body.changes[0].after, "1");
});

test("GET /api/config/diff 拒绝 config 目录外的路径", async () => {
  const { app, cookie } = await makeApi();
  const res = await app.inject({
    method: "GET",
    url: "/api/config/diff?path=mods/a.jar",
    cookies: { [COOKIE]: cookie },
  });
  assert.equal(res.statusCode, 400);
});

test("GET /api/sync/preview 带出 configOutOfScope", async () => {
  const { app, cookie } = await makeApi();
  await app.inject({
    method: "PUT",
    url: "/api/config/whitelist",
    cookies: { [COOKIE]: cookie },
    payload: { whitelist: ["GregTech/*.cfg"] },
  });
  const res = await app.inject({ method: "GET", url: "/api/sync/preview", cookies: { [COOKIE]: cookie } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().configOutOfScope, 1);
});

test("白名单接口未登录一律 401", async () => {
  const { app } = await makeApi();
  for (const [method, url] of [
    ["GET", "/api/config/whitelist"],
    ["GET", "/api/config/diff?path=config/a.cfg"],
    ["POST", "/api/config/whitelist/seed"],
  ] as const) {
    const res = await app.inject({ method, url, payload: method === "POST" ? { entries: ["a.cfg"] } : undefined });
    assert.equal(res.statusCode, 401, `${method} ${url}`);
  }
});
