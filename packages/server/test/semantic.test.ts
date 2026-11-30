import { test } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTmp } from "./tmp.js";

import { ServerConfig, DirRule } from "../src/config.js";
import { AdminStore } from "../src/admin/store.js";
import { McInstance } from "../src/admin/mcinstance.js";
import { applyInbound, scanInbound } from "../src/admin/inbound.js";
import { compareContent, parseForgeCfg } from "../src/admin/semantic.js";

const DIRS: DirRule[] = [
  {
    path: "config",
    tier: "authoritative",
    owner: "both",
    mode: "mirror",
    exclude: [],
    syncAdds: false,
    syncRemoves: false,
  },
  { path: "mods", tier: "authoritative", owner: "both", mode: "mirror", exclude: [] },
];

function makeCtx() {
  const tmp = mkTmp("mc-sync-semantic-");
  const repo = path.join(tmp, "repo");
  const inst = path.join(tmp, "inst");
  fs.mkdirSync(path.join(repo, "config"), { recursive: true });
  fs.mkdirSync(path.join(repo, "mods"), { recursive: true });
  fs.mkdirSync(path.join(inst, "config"), { recursive: true });
  fs.mkdirSync(path.join(inst, "mods"), { recursive: true });
  const cfg = {
    repo_root: repo,
    dirs: DIRS,
    mcs: { instanceRoot: inst },
  } as unknown as ServerConfig;
  const store = new AdminStore(path.join(tmp, "admin"), repo);
  const instance = new McInstance(cfg, store, () => DIRS);
  return {
    tmp,
    repo,
    inst,
    store,
    instance,
    writeRepo(rel: string, data: string): void {
      const p = path.join(repo, ...rel.split("/"));
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, data);
    },
    writeInst(rel: string, data: string): void {
      const p = path.join(inst, ...rel.split("/"));
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, data);
    },
    readRepo(rel: string): string {
      return fs.readFileSync(path.join(repo, ...rel.split("/")), "utf-8");
    },
  };
}

// ---------------------------------------------------------------- 语义比较

test("cfg：只有换行和小数写法不同 → cosmetic", () => {
  const repo = Buffer.from('general {\n    I:magnetRange=5\n    D:ratio=0.03\n}\n');
  const inst = Buffer.from('general {\r\n    I:magnetRange=5\r\n    D:ratio=0.029999999999999999\r\n}\r\n');
  const r = compareContent(repo, inst, "okbackpack-common.cfg");
  assert.equal(r.kind, "cosmetic");
  assert.deepEqual(r.changes, []);
});

test("cfg：值真的不同 → diff，并给出键与两侧值", () => {
  const repo = Buffer.from("general {\n    I:magnetRange=16\n}\n");
  const inst = Buffer.from("general {\n    I:magnetRange=5\n}\n");
  const r = compareContent(repo, inst, "x.cfg");
  assert.equal(r.kind, "diff");
  assert.deepEqual(r.changes, [{ key: "general.magnetRange", before: "5", after: "16" }]);
});

test("cfg：多行列表能整体取出，值变了要能报出来", () => {
  const text = (items: string): string => `widgets {\n    S:list <\n${items}    >\n}\n`;
  const same = compareContent(Buffer.from(text("        a\n        b\n")), Buffer.from(text("        a\n        b\n")), "x.cfg");
  assert.equal(same.kind, "same");

  const changed = compareContent(
    Buffer.from(text("        a\n        b\n")),
    Buffer.from(text("        a\n        c\n")),
    "x.cfg"
  );
  assert.equal(changed.kind, "diff");
  assert.equal(changed.changes[0].key, "widgets.list");
});

test("cfg：注释与段顺序变化不算差异", () => {
  const repo = Buffer.from('# 一段说明\nb {\n    B:x=true\n}\na {\n    B:y=false\n}\n');
  const inst = Buffer.from('# 另一段说明\na {\n    B:y=false\n}\nb {\n    B:x=true\n}\n');
  assert.equal(compareContent(repo, inst, "x.cfg").kind, "cosmetic");
});

test("JSON：排版与数字写法不算差异，值变了算", () => {
  const a = Buffer.from('{"a":1,"b":{"c":2.5}}');
  const b = Buffer.from('{\n  "b": { "c": 2.50 },\n  "a": 1\n}\n');
  assert.equal(compareContent(a, b, "x.json").kind, "cosmetic");

  const c = Buffer.from('{"a":1,"b":{"c":3}}');
  const r = compareContent(a, c, "x.json");
  assert.equal(r.kind, "diff");
  // a 是库那份（2.5）、c 是实例那份（3）：before 取实例值，after 取库值
  assert.deepEqual(r.changes, [{ key: "b.c", before: "3", after: "2.5" }]);
});

test("二进制内容不同 → 一定算 diff，不做语义猜测", () => {
  const a = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]);
  const b = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x02]);
  assert.equal(compareContent(a, b, "x.jar").kind, "diff");
});

test("parseForgeCfg：嵌套段 + 列表 + 引号段名都能解析", () => {
  const p = parseForgeCfg('"outer section" {\n  inner {\n    B:k=true\n  }\n  S:l <\n    a\n  >\n}\n');
  assert.equal(p.hits, 2);
  assert.equal(p.map.get("outer section.inner.k"), "true");
  assert.equal(p.map.get("outer section.l"), "a");
});

// ---------------------------------------------------------------- plan 分类

test("plan：模组重写的 config 不进 updates，只记 cosmetic", () => {
  const ctx = makeCtx();
  ctx.writeRepo("config/a.cfg", "general {\n    I:x=1\n}\n");
  ctx.writeInst("config/a.cfg", "general {\r\n    I:x=1\r\n}\r\n");

  const plan = ctx.instance.plan();
  assert.equal(plan.updates.length, 0, "只有换行差异，不该进覆盖清单");
  assert.equal(plan.totals.cosmetic, 1);
  assert.equal(plan.cosmetic[0].path, "config/a.cfg");
});

test("plan：真改动仍进 updates，并带逐项明细", () => {
  const ctx = makeCtx();
  ctx.writeRepo("config/a.cfg", "general {\n    I:x=16\n}\n");
  ctx.writeInst("config/a.cfg", "general {\r\n    I:x=5\r\n}\r\n");

  const plan = ctx.instance.plan();
  assert.deepEqual(plan.updates, ["config/a.cfg"]);
  assert.equal(plan.updateDetails.length, 1);
  assert.deepEqual(plan.updateDetails[0].changes, [{ key: "general.x", before: "5", after: "16" }]);
  // Map 不该漏进 JSON
  assert.equal((plan.dirs[0] as any).updateChanges, undefined);
});

test("plan：mods 目录不走语义比较，差一个字节也要覆盖", () => {
  const ctx = makeCtx();
  ctx.writeRepo("mods/a.jar", "AAA");
  ctx.writeInst("mods/a.jar", "AAB");
  const plan = ctx.instance.plan();
  assert.deepEqual(plan.updates, ["mods/a.jar"]);
  assert.equal(plan.totals.cosmetic, 0);
});

// ---------------------------------------------------------------- 反向收进库

test("inbound：只把真差异列成候选，格式差异不出现", () => {
  const ctx = makeCtx();
  ctx.writeRepo("config/a.cfg", "general {\n    I:x=1\n}\n");
  ctx.writeInst("config/a.cfg", "general {\r\n    I:x=1\r\n}\r\n"); // 只是格式
  ctx.writeRepo("config/b.cfg", "general {\n    I:y=16\n}\n");
  ctx.writeInst("config/b.cfg", "general {\n    I:y=12\n}\n"); // 真改动

  const scan = scanInbound(ctx.instance, ctx.store, ctx.instance.plan());
  assert.deepEqual(
    scan.candidates.map((c) => c.path),
    ["config/b.cfg"]
  );
  // 方向必须是「库 → 实例」反过来：before 是库里的值
  assert.deepEqual(scan.candidates[0].changes, [{ key: "general.y", before: "16", after: "12" }]);
});

test("inbound：收进库后库里变成实例的值，plan 归零，且留了历史", () => {
  const ctx = makeCtx();
  ctx.writeRepo("config/b.cfg", "general {\n    I:y=16\n}\n");
  ctx.writeInst("config/b.cfg", "general {\n    I:y=12\n}\n");

  const plan = ctx.instance.plan();
  const r = applyInbound(ctx.instance, ctx.store, ["config/b.cfg"], plan);
  assert.equal(r.ok, true);
  assert.deepEqual(r.written, ["config/b.cfg"]);
  assert.ok(ctx.readRepo("config/b.cfg").includes("I:y=12"), "库里要变成实例上的值");
  assert.equal(ctx.instance.plan().updates.length, 0, "收完不该还有差异");
  assert.ok(ctx.store.historyList("config/b.cfg").length > 0, "覆盖前必须留历史");
});

test("inbound：不接受没有差异的路径（防误写）", () => {
  const ctx = makeCtx();
  ctx.writeRepo("config/a.cfg", "general {\n    I:x=1\n}\n");
  ctx.writeInst("config/a.cfg", "general {\n    I:x=1\n}\n");
  const r = applyInbound(ctx.instance, ctx.store, ["config/a.cfg"], ctx.instance.plan());
  assert.equal(r.ok, false);
  assert.equal(r.written.length, 0);
});

test("inbound：mods 不参与反向收（只收 config）", () => {
  const ctx = makeCtx();
  ctx.writeRepo("mods/a.jar", "AAA");
  ctx.writeInst("mods/a.jar", "BBB");
  const scan = scanInbound(ctx.instance, ctx.store, ctx.instance.plan());
  assert.deepEqual(scan.candidates, []);
});

test("inbound：实例新建的配置文件能作为候选收进库", () => {
  const ctx = makeCtx();
  ctx.writeInst("config/newmod.cfg", "general {\n    B:on=true\n}\n");
  const scan = scanInbound(ctx.instance, ctx.store, ctx.instance.plan());
  assert.equal(scan.candidates.length, 1);
  assert.equal(scan.candidates[0].inRepo, false);

  const r = applyInbound(ctx.instance, ctx.store, ["config/newmod.cfg"], ctx.instance.plan());
  assert.deepEqual(r.written, ["config/newmod.cfg"]);
  assert.ok(ctx.readRepo("config/newmod.cfg").includes("B:on=true"));
});

// ---------------------------------------------------------------- 单文件顺手推送

test("pushOne：只推指定那一份，同目录别的待改项一律不动", () => {
  const ctx = makeCtx();
  ctx.writeRepo("config/a.cfg", "general {\n    I:x=2\n}\n");
  ctx.writeInst("config/a.cfg", "general {\n    I:x=1\n}\n");
  ctx.writeRepo("config/b.cfg", "general {\n    I:y=9\n}\n");
  ctx.writeInst("config/b.cfg", "general {\n    I:y=8\n}\n");

  const r = ctx.instance.pushOne("config/a.cfg");
  assert.equal(r.ok, true);
  // a 被推下去了
  assert.equal(fs.readFileSync(path.join(ctx.inst, "config/a.cfg"), "utf-8"), "general {\n    I:x=2\n}\n");
  // b 一点没动
  assert.equal(fs.readFileSync(path.join(ctx.inst, "config/b.cfg"), "utf-8"), "general {\n    I:y=8\n}\n");
});

test("pushOne：覆盖前把服务端那份旧文件留档，能找回", () => {
  const ctx = makeCtx();
  ctx.writeRepo("config/a.cfg", "NEW");
  ctx.writeInst("config/a.cfg", "OLD");
  assert.equal(ctx.instance.pushOne("config/a.cfg").ok, true);

  const bkRoot = path.join(ctx.tmp, "admin", "mcs-backup");
  const dirs = fs.readdirSync(bkRoot).filter((d) => d.startsWith("push1-"));
  assert.equal(dirs.length, 1, "应该建了一个 push1-* 备份目录");
  const kept = fs.readFileSync(path.join(bkRoot, dirs[0], "a.cfg"), "utf-8");
  assert.equal(kept, "OLD", "留档必须是覆盖前的内容");
});

test("pushOne：已经一致就说没改动，不重复拷", () => {
  const ctx = makeCtx();
  ctx.writeRepo("config/a.cfg", "SAME");
  ctx.writeInst("config/a.cfg", "SAME");
  const r = ctx.instance.pushOne("config/a.cfg");
  assert.equal(r.ok, true);
  assert.match(r.message, /一致/);
});

test("pushOne：目标没有这个文件且规则是「只覆盖不新增」→ 不新建，并说明原因", () => {
  const ctx = makeCtx();
  ctx.writeRepo("config/only-in-repo.cfg", "x=1\n");
  const r = ctx.instance.pushOne("config/only-in-repo.cfg");
  assert.equal(r.ok, false);
  assert.match(r.message, /只覆盖不新增/);
  assert.ok(!fs.existsSync(path.join(ctx.inst, "config/only-in-repo.cfg")), "不许凭空造出来");
});

test("pushOne：不在任何同步规则里的路径 → 拒绝", () => {
  const ctx = makeCtx();
  ctx.writeRepo("config/a.cfg", "x");
  const r = ctx.instance.pushOne("saves/world/level.dat");
  assert.equal(r.ok, false);
  assert.match(r.message, /同步规则/);
});

test("parseForgeCfg：带引号的键名不能把引号里的空格截断", () => {
  // E3 上真碰到的写法：B:"Use fixed biome lists for new worlds"=true
  const p = parseForgeCfg('general {\n    B:"Use fixed biome lists for new worlds"=true\n    B:plain=false\n}\n');
  assert.equal(p.hits, 2);
  assert.equal(p.map.get("general.Use fixed biome lists for new worlds"), "true");
  assert.equal(p.map.get("general.plain"), "false");
});

test("parseForgeCfg：带引号的键值行不能被当成段开头", () => {
  const p = parseForgeCfg('outer {\n    B:"a b"=1\n    B:c=2\n}\n');
  // 若误判成段，stack 会多一层，后面的 B:c 就落错位置
  assert.equal(p.map.get("outer.c"), "2");
});

test("cfg：引号键名的值变了要报出正确键名", () => {
  const a = Buffer.from('general {\n    B:"Use fixed lists"=true\n}\n');
  const b = Buffer.from('general {\n    B:"Use fixed lists"=false\n}\n');
  const r = compareContent(a, b, "RWG.cfg");
  assert.equal(r.kind, "diff");
  assert.deepEqual(r.changes, [
    { key: "general.Use fixed lists", before: "false", after: "true" },
  ]);
});

test("parseForgeCfg：带引号的列表键名", () => {
  const p = parseForgeCfg('s {\n    S:"my list" <\n        a\n    >\n}\n');
  assert.equal(p.map.get("s.my list"), "a");
});
