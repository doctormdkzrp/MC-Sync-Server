import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import {
  DirRule,
  PackInfo,
  SERVER_VERSION,
  ServerConfig,
  PROTOCOL,
  PROTOCOL as PROTOCOL_VERSION,
  normalizeRel,
  normPosix,
  resolveWithin,
  validateRel,
} from "../config.js";
import { SyncCore, keyOf } from "../core.js";
import { setupCmd, setupPs1 } from "../agentSetup.js";
import { AdminStore, ModType } from "./store.js";
import {
  KeyStyle,
  StrategyContext,
  StrategyMode,
  StrategyOverride,
  buildEffectiveDirs,
  effectiveStrategy,
  isOverridablePath,
  seedProfiles,
  validateOverride,
} from "./strategy.js";
import { PACK_PRESETS, findPreset } from "./presets.js";
import { readJarMeta, nameFromFile } from "./jarmeta.js";
import { McInstance } from "./mcinstance.js";
import { applyInbound, scanInbound } from "./inbound.js";
import { diffCfg, decodeText } from "./cfgdiff.js";
import { groupWhitelist, matchesAny, normalizeWhitelist } from "../whitelist.js";
import { installScript, prelaunchScript } from "../templates.js";
import { posixInstallScript, prelaunchWrapperCmd, windowsInstallScript } from "./agentSetup.js";
import { clientIpOf, requestPathname, safeEqual } from "../netutil.js";

const COOKIE = "mcsync_admin";
const MAX_UPLOAD = 512 * 1024 * 1024;
const TEXT_EDIT_MAX = 2 * 1024 * 1024;
/** 「收进库」一次最多多少个文件：够用（实例自有的通常几十个），又不至于让人一次性确认几千条。 */
const ADOPT_LIMIT = 200;

/**
 * 免认证白名单：**精确匹配**。
 * 用前缀匹配的话 `/api/loginXYZ` 之类也会免认证（v0.3 就是这么漏的）。
 */
const PUBLIC_PATHS = new Set([
  "/api/login",
  "/api/logout",
  "/api/session",
  "/api/agent/version",
  "/api/agent/latest.jar",
  "/api/agent/prelaunch",
  "/api/agent/install",
  "/api/agent/setup.ps1",
]);

function cookieValueFor(token: string): string {
  return crypto.createHmac("sha256", token).update("mcsync-admin-v1").digest("hex");
}

function sha256(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function listFiles(absDir: string): string[] {
  if (!fs.existsSync(absDir)) return [];
  const out: string[] = [];
  const walk = (rel: string) => {
    const dir = rel ? path.join(absDir, rel) : absDir;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const de of entries) {
      if (de.name.startsWith(".")) continue;
      const child = rel ? `${rel}/${de.name}` : de.name;
      if (de.isDirectory()) walk(child);
      else if (de.isFile()) out.push(child);
    }
  };
  walk("");
  return out;
}

/** 登录失败限流：按 IP 记窗口内失败次数，超了就 429。 */
class LoginLimiter {
  private hits = new Map<string, { count: number; resetAt: number }>();
  constructor(private max: number, private windowMs: number) {}
  blocked(key: string): boolean {
    const e = this.hits.get(key);
    if (!e) return false;
    if (Date.now() > e.resetAt) {
      this.hits.delete(key);
      return false;
    }
    return e.count >= this.max;
  }
  fail(key: string): void {
    const now = Date.now();
    const e = this.hits.get(key);
    if (!e || now > e.resetAt) this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
    else e.count++;
    if (this.hits.size > 10000) this.hits.clear();
  }
  reset(key: string): void {
    this.hits.delete(key);
  }
}

export interface AdminDeps {
  cfg: ServerConfig;
  core: SyncCore;
  store: AdminStore;
  instance: McInstance;
  webDist?: string;
}

export function registerAdmin(app: FastifyInstance, deps: AdminDeps): void {
  const { cfg, core, store, instance } = deps;
  // 口令能在运行期改，所以不能像以前那样把 token 拷成一个 const：
  // 改完口令后旧口令必须立刻失效，登录校验要读最新值。
  let adminToken = store.token();
  let expectedCookie = cookieValueFor(adminToken);
  const configDirs = (cfg.admin?.config_dirs ?? ["config"]).map((d) => normPosix(d)).filter(Boolean);
  const sessionDays = Math.max(1, Number(cfg.admin?.session_days ?? 30));
  const limiter = new LoginLimiter(
    Math.max(1, Number(cfg.admin?.login_max_attempts ?? 10)),
    Math.max(1, Number(cfg.admin?.login_window_seconds ?? 300)) * 1000
  );

  /** 生效的目录规则（管理台覆盖优先，其次 config.json）。 */
  const baseRules = (): DirRule[] => store.dirRules() ?? cfg.dirs ?? [];
  const effectiveRules = (): DirRule[] => core.dirs;

  const clientIp = (request: FastifyRequest): string =>
    clientIpOf(cfg.admin?.trust_proxy === true, request.headers["x-forwarded-for"], request.ip || "unknown");

  const authed = (request: FastifyRequest): boolean => {
    const c = (request as any).cookies?.[COOKIE];
    return !!c && safeEqual(String(c), expectedCookie);
  };

  app.register(async (scope) => {
    // ---- 认证 ----
    scope.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
      const pathname = requestPathname(request.raw.url);
      if (!pathname.startsWith("/api/")) return;
      if (PUBLIC_PATHS.has(pathname)) return;
      if (!authed(request)) {
        reply.code(401).send({ error: "未登录" });
        return reply;
      }
      return;
    });

    scope.post("/api/login", async (request, reply) => {
      const ip = clientIp(request);
      if (limiter.blocked(ip)) {
        return reply.code(429).send({ error: "失败次数过多，请稍后再试" });
      }
      const body = (request.body ?? {}) as { token?: string };
      if (!body.token || !safeEqual(String(body.token), adminToken)) {
        limiter.fail(ip);
        return reply.code(401).send({ error: "口令不对" });
      }
      limiter.reset(ip);
      reply.setCookie(COOKIE, expectedCookie, {
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        maxAge: 60 * 60 * 24 * sessionDays,
      });
      return { ok: true };
    });

    scope.post("/api/logout", async (_request, reply) => {
      reply.clearCookie(COOKIE, { path: "/" });
      return { ok: true };
    });

    scope.get("/api/session", async (request) => ({ authed: authed(request) }));

    // ---- 系统信息 / 整合包 ----
    scope.get("/api/system", async () => ({
      serverVersion: SERVER_VERSION,
      protocol: PROTOCOL_VERSION,
      node: process.version,
      platform: process.platform,
      repoRoot: core.repoRoot,
      dataDir: store.dataDir,
      pack: core.packInfo(),
      dirsCount: effectiveRules().length,
      adminEnabled: cfg.admin?.enabled !== false,
      instanceConfigured: instance.configured,
      panelConfigured: instance.panelConfigured,
      version: core.version,
      fingerprint: core.fingerprintHash,
      fingerprintAt: core.fingerprintAt,
      driftWarning: core.driftWarning,
    }));

    scope.get("/api/pack", async () => ({ pack: core.packInfo(), presets: PACK_PRESETS }));

    scope.put("/api/pack", async (request, reply) => {
      const body = (request.body ?? {}) as PackInfo;
      if (typeof body !== "object" || Array.isArray(body)) {
        return reply.code(400).send({ error: "pack 必须是对象" });
      }
      const clean: PackInfo = {};
      if (typeof body.name === "string") clean.name = body.name.slice(0, 120);
      if (typeof body.mcVersion === "string") clean.mcVersion = body.mcVersion.slice(0, 40);
      if (typeof body.loaderVersion === "string") clean.loaderVersion = body.loaderVersion.slice(0, 60);
      if (typeof body.notes === "string") clean.notes = body.notes.slice(0, 2000);
      if (body.loader !== undefined) {
        const allowed = ["forge", "fabric", "neoforge", "quilt", "vanilla", "other"];
        if (!allowed.includes(String(body.loader))) return reply.code(400).send({ error: "loader 取值不合法" });
        clean.loader = body.loader;
      }
      const saved = store.setPackInfo(clean);
      core.setPackInfo(saved);
      return { ok: true, pack: saved };
    });

    // ---- 目录规则（可配置性核心）----
    interface RuleCheck {
      errors: string[];
      warnings: string[];
    }

    const checkRules = (rules: unknown): RuleCheck & { rules: DirRule[] } => {
      const errors: string[] = [];
      const warnings: string[] = [];
      if (!Array.isArray(rules)) {
        return { errors: ["rules 必须是数组"], warnings, rules: [] };
      }
      const out: DirRule[] = [];
      const seen = new Set<string>();
      rules.forEach((raw, i) => {
        const at = `第 ${i + 1} 条：`;
        if (!raw || typeof raw !== "object") {
          errors.push(`${at}必须是对象`);
          return;
        }
        const r = raw as DirRule;
        const rel = normalizeRel(String(r.path ?? ""));
        const reason = validateRel(rel);
        if (!rel) errors.push(`${at}缺 path`);
        else if (reason !== null) errors.push(`${at}path 不合法（${reason}）`);
        if (rel && seen.has(rel)) errors.push(`${at}「${rel}」重复了`);
        if (rel) seen.add(rel);

        const tier = String(r.tier ?? "authoritative").toLowerCase();
        if (!["authoritative", "union"].includes(tier)) errors.push(`${at}tier 只能是 authoritative 或 union`);
        const owner = String(r.owner ?? "both").toLowerCase();
        if (!["both", "client", "server"].includes(owner)) errors.push(`${at}owner 只能是 both / client / server`);
        const mode = String(r.mode ?? "mirror").toLowerCase();
        if (!["mirror", "union", "line-union"].includes(mode)) errors.push(`${at}mode 只能是 mirror / union / line-union`);
        if (mode === "line-union") {
          const style = String(r.keyStyle ?? "option");
          if (!["prefix", "option"].includes(style)) errors.push(`${at}keyStyle 只能是 prefix 或 option`);
          if (style === "prefix" && !String(r.linePrefix ?? "")) {
            errors.push(`${at}mode=line-union 且 keyStyle=prefix 时必须填 linePrefix（例如 key_）`);
          }
        }
        if (r.exclude !== undefined && !Array.isArray(r.exclude)) errors.push(`${at}exclude 必须是字符串数组`);
        if ((tier === "union" && owner === "server")) warnings.push(`${at}owner=server 的规则放在 union 层没有意义`);
        if (tier === "authoritative" && mode !== "mirror") {
          warnings.push(`${at}authoritative 层通常配 mode=mirror`);
        }
        if (rel && !fs.existsSync(path.join(core.repoRoot, ...rel.split("/")))) {
          warnings.push(`${at}仓库里还没有「${rel}」这个目录（同步时会自动跳过）`);
        }
        out.push({
          path: rel,
          tier: tier as DirRule["tier"],
          owner: owner as DirRule["owner"],
          mode: mode as DirRule["mode"],
          ...(r.perAccount ? { perAccount: true } : {}),
          ...(r.linePrefix !== undefined ? { linePrefix: String(r.linePrefix) } : {}),
          ...(r.keyStyle !== undefined ? { keyStyle: r.keyStyle as KeyStyle } : {}),
          ...(Array.isArray(r.exclude) ? { exclude: r.exclude.map(String) } : {}),
          ...(r.syncAdds === false ? { syncAdds: false } : {}),
          ...(r.syncRemoves === false ? { syncRemoves: false } : {}),
          ...(r.topLevelOnly === true ? { topLevelOnly: true } : {}),
        });
      });
      // 重叠检查：a 是 b 的祖先（且不是 perAccount 差异）时提示
      for (let i = 0; i < out.length; i++) {
        for (let j = 0; j < out.length; j++) {
          if (i === j) continue;
          const a = out[i].path;
          const b = out[j].path;
          if (b.startsWith(`${a}/`)) {
            warnings.push(`「${b}」在「${a}」里面，两条规则会同时命中同一批文件`);
          }
        }
      }
      return { errors, warnings, rules: out };
    };

    const applyRules = (rules: DirRule[] | null): DirRule[] => {
      core.setDirs(
        buildEffectiveDirs({
          base: rules ?? cfg.dirs ?? [],
          overrides: store.strategies(),
          repoRoot: core.repoRoot,
        })
      );
      return core.dirs;
    };

    scope.get("/api/dirs/rules", async () => ({
      rules: effectiveRules(),
      fromConfig: cfg.dirs ?? [],
      overridden: store.dirRules() !== null,
      presets: PACK_PRESETS.map((p) => ({ id: p.id, name: p.name, description: p.description })),
    }));

    scope.post("/api/dirs/rules/validate", async (request) => {
      const body = (request.body ?? {}) as { rules?: unknown };
      const r = checkRules(body.rules);
      return { ok: r.errors.length === 0, errors: r.errors, warnings: r.warnings, rules: r.rules };
    });

    scope.put("/api/dirs/rules", async (request, reply) => {
      const body = (request.body ?? {}) as { rules?: unknown };
      if (body.rules === null) {
        store.setDirRules(null);
        const applied = applyRules(null);
        core.bumpVersion("dirs-rules-reset");
        return { ok: true, rules: applied, warnings: [], overridden: false };
      }
      const checked = checkRules(body.rules);
      if (checked.errors.length) {
        return reply.code(400).send({ error: "规则有问题", errors: checked.errors, warnings: checked.warnings });
      }
      store.setDirRules(checked.rules);
      const applied = applyRules(checked.rules);
      core.bumpVersion("dirs-rules");
      return { ok: true, rules: applied, warnings: checked.warnings, overridden: true };
    });

    scope.post("/api/dirs/rules/reset", async () => {
      store.setDirRules(null);
      const applied = applyRules(null);
      core.bumpVersion("dirs-rules-reset");
      return { ok: true, rules: applied, overridden: false };
    });

    scope.post("/api/dirs/rules/preset", async (request, reply) => {
      const body = (request.body ?? {}) as { id?: string; apply?: boolean };
      const preset = findPreset(String(body.id ?? ""));
      if (!preset) return reply.code(404).send({ error: "没有这个模板" });
      store.setPackInfo(preset.pack);
      core.setPackInfo(preset.pack);
      if (body.apply !== false) {
        store.setDirRules(preset.dirs);
        applyRules(preset.dirs);
        core.bumpVersion("dirs-preset");
      }
      return { ok: true, preset: { id: preset.id, name: preset.name }, rules: effectiveRules(), pack: preset.pack };
    });

    // ---- 总览 ----
    scope.get("/api/overview", async () => {
      const repoRoot = core.repoRoot;
      const rules = effectiveRules();
      let totalFiles = 0;
      let totalBytes = 0;
      for (const r of rules) {
        const rel = normPosix(r.path);
        const abs = path.join(repoRoot, ...rel.split("/"));
        if (rel === "mods" || rel === "config") {
          try {
            const files = listFiles(abs);
            totalFiles += files.length;
            for (const f of files) {
              try {
                totalBytes += fs.statSync(path.join(abs, ...f.split("/"))).size;
              } catch {
                /* 竞态忽略 */
              }
            }
          } catch {
            /* 目录不存在 */
          }
        }
      }
      let running = false;
      try {
        running = (await instance.status()).running;
      } catch {
        running = false;
      }
      const lastManifest = core.getManifest("default");
      const settings = store.settings();
      const modCount = fs.existsSync(path.join(repoRoot, "mods"))
        ? fs.readdirSync(path.join(repoRoot, "mods"), { withFileTypes: true }).filter((d) => d.isFile()).length
        : 0;
      const clientOnly = (cfg.admin?.client_only_mods ?? []).length;
      const whitelist = store.effectiveConfigWhitelist(cfg.configWhitelist);
      const clientsArr = store.clients();
      return {
        version: core.version,
        updatedAt: lastManifest.generated ?? null,
        pack: core.packInfo(),
        /** 兼容旧前端：数字。新前端用下面的扁平字段。 */
        mods: modCount,
        modsTotal: modCount,
        modsServer: Math.max(0, modCount - clientOnly),
        modsClientOnly: clientOnly,
        configFiles: listFiles(path.join(repoRoot, "config")).length,
        configWhitelist: whitelist ? whitelist.length : 0,
        repoBytes: totalBytes,
        repoFiles: totalFiles,
        lastSubmit: { at: lastManifest.generated, profile: lastManifest.profile },
        recycle: { count: store.recycleList().length, bytes: store.recycleUsedBytes() },
        settings,
        instance: { running, configured: instance.configured },
        clients: clientsArr.length,
        clientCount: clientsArr.length,
        clientList: clientsArr,
        recentChanges: store.recentHistory(3),
        agent: store.agentMeta(),
      };
    });

    // ---- Mods ----
    const modsDirAbs = () => path.join(core.repoRoot, "mods");

    /** mod 文件名只认 basename：`..%2f..%2fx` 之类的必须被挡在门外。 */
    const modFileName = (raw: string): string | null => {
      const name = path.basename(String(raw ?? "").replace(/\\/g, "/"));
      if (!name || name === "." || name === "..") return null;
      if (validateRel(name) !== null) return null;
      return name;
    };

    const buildModItem = (file: string, histCounts: Map<string, number>) => {
      const abs = path.join(modsDirAbs(), file);
      const st = fs.statSync(abs);
      const meta = store.modMeta(file) ?? {};
      return {
        file,
        dir: "mods",
        name: meta.name ?? nameFromFile(file),
        desc: meta.desc ?? "",
        type: store.resolveType(file),
        size: st.size,
        sha256: st.size <= 32 * 1024 * 1024 ? sha256(fs.readFileSync(abs)) : "",
        mtime: st.mtime.toISOString(),
        uploadedAt: meta.uploadedAt ?? st.mtime.toISOString(),
        hasHistory: (histCounts.get(`mods/${file}`) ?? 0) > 0,
      };
    };

    scope.get("/api/mods", async (request) => {
      const q = (request.query ?? {}) as { q?: string; type?: string };
      const histCounts = store.historyCountMap();
      let items = fs.existsSync(modsDirAbs())
        ? fs
            .readdirSync(modsDirAbs(), { withFileTypes: true })
            .filter((d) => d.isFile() && !d.name.startsWith(".") && !/\.tmp-\d+-[0-9a-f]+$/i.test(d.name))
            .map((d) => buildModItem(d.name, histCounts))
        : [];
      if (q.q) {
        const needle = q.q.toLowerCase();
        items = items.filter((i) => i.file.toLowerCase().includes(needle) || i.name.toLowerCase().includes(needle));
      }
      if (q.type) items = items.filter((i) => i.type === q.type);
      items.sort((a, b) => (a.file.toLowerCase() < b.file.toLowerCase() ? -1 : 1));
      return { items };
    });

    scope.patch("/api/mods/:file", async (request, reply) => {
      const file = modFileName((request.params as any).file);
      if (!file) return reply.code(400).send({ error: "文件名不合法" });
      if (!fs.existsSync(path.join(modsDirAbs(), file))) return reply.code(404).send({ error: "没有这个 mod" });
      const body = (request.body ?? {}) as { name?: string; desc?: string; type?: ModType };
      const patch: any = {};
      if (typeof body.name === "string") patch.name = body.name.slice(0, 200);
      if (typeof body.desc === "string") patch.desc = body.desc.slice(0, 1000);
      if (body.type && ["both", "server", "client"].includes(body.type)) patch.type = body.type;
      store.setModMeta(file, patch);
      return { item: buildModItem(file, store.historyCountMap()) };
    });

    scope.delete("/api/mods/:file", async (request, reply) => {
      const file = modFileName((request.params as any).file);
      if (!file) return reply.code(400).send({ error: "文件名不合法" });
      const item = store.deleteRepoFile(`mods/${file}`, "mod", "管理台删除", "admin");
      if (!item) return reply.code(404).send({ error: "没有这个 mod" });
      store.deleteModMeta(file);
      core.bumpVersion("delete-mod");
      return { ok: true, recycleId: item.id };
    });

    scope.post("/api/mods/upload", async (request, reply) => {
      const parts = (request as any).parts();
      let fileBuf: Buffer | null = null;
      let fileName = "";
      const fields: Record<string, string> = {};
      for await (const part of parts) {
        if (part.type === "file") {
          fileName = part.filename ?? "";
          fileBuf = await part.toBuffer();
        } else {
          fields[part.fieldname] = String(part.value ?? "");
        }
      }
      if (!fileBuf || !fileName) return reply.code(400).send({ error: "没收到文件" });
      const safeName = path.basename(fileName.replace(/\\/g, "/"));
      if (!safeName || validateRel(safeName) !== null) return reply.code(400).send({ error: "文件名不合法" });
      if (!safeName.toLowerCase().endsWith(".jar")) return reply.code(400).send({ error: "mods 只收 .jar" });

      const detected = readJarMeta(fileBuf);
      store.writeRepoFile(`mods/${safeName}`, fileBuf, "上传覆盖前留档", "admin");
      const type = (fields.type as ModType) || store.resolveType(safeName);
      store.setModMeta(safeName, {
        name: fields.name || detected.name || nameFromFile(safeName),
        desc: fields.desc ?? detected.desc ?? "",
        type,
        uploadedAt: new Date().toISOString(),
      });
      core.bumpVersion("upload-mod");
      return {
        item: buildModItem(safeName, store.historyCountMap()),
        detected: { name: detected.name ?? null, desc: detected.desc ?? null, source: detected.source ?? null },
      };
    });

    // ---- 其它目录 ----
    /** 允许通过管理台增删文件的目录（来自生效规则，不是 config 死值）。 */
    const managedDirs = (): string[] => effectiveRules().map((r) => normPosix(r.path)).filter(Boolean);

    const inManagedDir = (rel: string): boolean => {
      const norm = normalizeRel(rel);
      if (!norm) return false;
      return managedDirs().some((d) => norm === d || norm.startsWith(`${d}/`));
    };

    scope.get("/api/dirs", async () => {
      const dirs = effectiveRules().map((d) => {
        const rel = normPosix(d.path);
        const abs = path.join(core.repoRoot, ...rel.split("/"));
        const files = listFiles(abs);
        let bytes = 0;
        for (const r of files) {
          try {
            bytes += fs.statSync(path.join(abs, ...r.split("/"))).size;
          } catch {
            /* 竞态 */
          }
        }
        return {
          path: rel,
          tier: d.tier ?? "authoritative",
          owner: d.owner ?? "both",
          mode: d.mode ?? "mirror",
          perAccount: !!d.perAccount,
          linePrefix: d.linePrefix,
          keyStyle: d.keyStyle,
          fileCount: files.length,
          bytes,
        };
      });
      return { dirs };
    });

    scope.get("/api/tree", async (request, reply) => {
      const q = (request.query ?? {}) as { dir?: string };
      const dir = normalizeRel(q.dir ?? "");
      if (!dir) return reply.code(400).send({ error: "缺 dir" });
      if (!inManagedDir(dir)) return reply.code(400).send({ error: "不在同步目录里" });
      const abs = resolveWithin(core.repoRoot, dir);
      if (abs === null) return reply.code(400).send({ error: "非法目录" });
      const entries = listFiles(abs).map((rel) => {
        const full = path.join(abs, ...rel.split("/"));
        const st = fs.statSync(full);
        return {
          path: `${dir}/${rel}`,
          name: rel,
          size: st.size,
          mtime: st.mtime.toISOString(),
          sha256: st.size <= 8 * 1024 * 1024 ? sha256(fs.readFileSync(full)) : "",
        };
      });
      entries.sort((a, b) => (a.name < b.name ? -1 : 1));
      return { dir, entries };
    });

    scope.post("/api/dirs/upload", async (request, reply) => {
      const parts = (request as any).parts();
      let fileBuf: Buffer | null = null;
      let fileName = "";
      const fields: Record<string, string> = {};
      for await (const part of parts) {
        if (part.type === "file") {
          fileName = part.filename ?? "";
          fileBuf = await part.toBuffer();
        } else {
          fields[part.fieldname] = String(part.value ?? "");
        }
      }
      if (!fileBuf || !fileName) return reply.code(400).send({ error: "没收到文件" });
      const dir = normalizeRel(fields.dir ?? "");
      if (!dir) return reply.code(400).send({ error: "缺 dir" });
      if (!inManagedDir(dir)) return reply.code(400).send({ error: "不在同步目录里" });
      const sub = normalizeRel(fields.subdir ?? "");
      const base = path.basename(fileName.replace(/\\/g, "/"));
      if (!base || validateRel(base) !== null) return reply.code(400).send({ error: "文件名不合法" });
      const rel = [dir, sub, base].filter(Boolean).join("/");
      const reason = validateRel(rel);
      if (reason !== null) return reply.code(400).send({ error: "路径不合法" });
      if (!inManagedDir(rel)) return reply.code(400).send({ error: "不在同步目录里" });
      store.writeRepoFile(rel, fileBuf, "上传覆盖前留档", "admin");
      core.bumpVersion("upload-file");
      return { ok: true, path: rel };
    });

    scope.delete("/api/dirs/file", async (request, reply) => {
      const q = (request.query ?? {}) as { path?: string };
      const rel = normalizeRel(q.path ?? "");
      if (!rel) return reply.code(400).send({ error: "缺 path" });
      if (!inManagedDir(rel)) return reply.code(400).send({ error: "不在同步目录里" });
      const item = store.deleteRepoFile(rel, "file", "管理台删除", "admin");
      if (!item) return reply.code(404).send({ error: "没有这个文件" });
      core.bumpVersion("delete-file");
      return { ok: true, recycleId: item.id };
    });

    // ---- config 在线编辑 ----
    /** 规整后落在 config_dirs 之内才算数：`config/../mods/a.jar` 必须被拒。 */
    const inConfigDirs = (rel: string): boolean => {
      const norm = normalizeRel(rel);
      if (!norm) return false;
      return configDirs.some((d) => norm === d || norm.startsWith(`${d}/`));
    };

    const byDirThenName = (a: any, b: any): number => {
      if (!!a.isDir !== !!b.isDir) return a.isDir ? -1 : 1;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    };

    const listOneLevel = (absDir: string, prefix: string): any[] => {
      let items: fs.Dirent[] = [];
      try {
        items = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        return [];
      }
      const out: any[] = [];
      for (const de of items) {
        if (de.name.startsWith(".")) continue;
        const rel = prefix ? `${prefix}/${de.name}` : de.name;
        if (de.isDirectory()) {
          out.push({ path: rel, name: de.name, isDir: true, size: 0, mtime: null });
          continue;
        }
        if (!de.isFile()) continue;
        let st: fs.Stats;
        try {
          st = fs.statSync(path.join(absDir, de.name));
        } catch {
          continue;
        }
        out.push({ path: rel, name: de.name, isDir: false, size: st.size, mtime: st.mtime.toISOString() });
      }
      out.sort(byDirThenName);
      return out;
    };

    const strategyCtx = (): StrategyContext => ({
      base: baseRules(),
      overrides: store.strategies(),
      repoRoot: core.repoRoot,
    });

    scope.get("/api/config/tree", async (request, reply) => {
      const q = (request.query ?? {}) as { path?: string };
      const rel = normalizeRel(q.path ?? "");
      const withStrategy = (entries: any[]): any[] =>
        entries.map((e) => {
          const ctx = strategyCtx();
          const s = effectiveStrategy(ctx, e.path);
          return {
            ...e,
            strategy: s.mode,
            strategyInherited: !s.own && s.mode !== "shared",
            linePrefix: s.linePrefix,
            keyStyle: s.keyStyle,
            // 与 POST /api/config/strategy 的校验同口径：可设 = 在全服统一目录的下层；
            // 目录能设「每人一份」，单文件还能额外选「按项合并」。
            canSetStrategy: isOverridablePath(ctx, e.path),
            canSetLineUnion: isOverridablePath(ctx, e.path) && !e.isDir,
          };
        });
      if (!rel) {
        const entries: any[] = [];
        for (const d of configDirs) {
          entries.push(...listOneLevel(path.join(core.repoRoot, ...d.split("/")), d));
        }
        entries.sort(byDirThenName);
        return { path: "", entries: withStrategy(entries) };
      }
      if (!inConfigDirs(rel)) return reply.code(400).send({ error: "只允许看 config 目录" });
      const abs = resolveWithin(core.repoRoot, rel);
      if (abs === null) return reply.code(400).send({ error: "非法路径" });
      if (!fs.existsSync(abs)) return reply.code(404).send({ error: "没有这个目录" });
      if (!fs.statSync(abs).isDirectory()) return reply.code(400).send({ error: "不是目录" });
      return { path: rel, entries: withStrategy(listOneLevel(abs, rel)) };
    });

    // ---- 「全服统一 / 每人一份 / 按项合并」策略 ----
    scope.get("/api/config/strategy", async () => ({
      overrides: store.strategies(),
      dirs: effectiveRules(),
      overridableDirs: baseRules()
        .filter(
          (d) =>
            (d.tier ?? "").toLowerCase() === "authoritative" &&
            (d.mode ?? "").toLowerCase() === "mirror" &&
            !d.perAccount
        )
        .map((d) => normPosix(d.path)),
    }));

    scope.put("/api/config/strategy", async (request, reply) => {
      const body = (request.body ?? {}) as {
        path?: string;
        mode?: StrategyMode;
        linePrefix?: string;
        keyStyle?: KeyStyle;
      };
      const rel = normalizeRel(body.path ?? "");
      const mode = (body.mode ?? "shared") as StrategyMode;
      if (!["shared", "union", "line-union"].includes(mode)) {
        return reply.code(400).send({ error: "mode 只能是 shared / union / line-union" });
      }
      const err = mode === "shared" ? null : validateOverride(strategyCtx(), rel, mode);
      if (err) return reply.code(400).send({ error: err });
      if (mode === "line-union" && (body.keyStyle ?? "option") === "prefix" && !(body.linePrefix ?? "")) {
        return reply.code(400).send({ error: "「按键行」取键方式必须填行前缀（例如 key_）" });
      }

      let seeded = { profiles: [] as string[], files: 0 };
      let removed: StrategyOverride | null = null;
      if (mode === "shared") {
        removed = store.clearStrategy(rel).removed;
        if (!removed && !fs.existsSync(path.join(core.repoRoot, ...rel.split("/")))) {
          return reply.code(404).send({ error: `仓库里没有「${rel}」` });
        }
      } else {
        const override: StrategyOverride = {
          path: rel,
          mode,
          ...(mode === "line-union"
            ? { linePrefix: body.linePrefix ?? "", keyStyle: (body.keyStyle ?? "option") as KeyStyle }
            : {}),
        };
        seeded = seedProfiles(strategyCtx(), rel, override);
        store.setStrategy(override);
      }
      core.setDirs(
        buildEffectiveDirs({ base: baseRules(), overrides: store.strategies(), repoRoot: core.repoRoot })
      );
      // 策略切换会改写仓库布局（shared ↔ profiles/），客户端必须看到新版本
      if (mode !== "shared" || removed) core.bumpVersion("strategy");
      return { ok: true, overrides: store.strategies(), dirs: effectiveRules(), seeded, removed };
    });

    scope.get("/api/config/file", async (request, reply) => {
      const q = (request.query ?? {}) as { path?: string };
      const rel = normalizeRel(q.path ?? "");
      if (!rel || !inConfigDirs(rel)) return reply.code(400).send({ error: "只允许改 config 目录" });
      const abs = resolveWithin(core.repoRoot, rel);
      if (abs === null || !fs.existsSync(abs)) return reply.code(404).send({ error: "没有这个文件" });
      const st = fs.statSync(abs);
      if (st.isDirectory()) return reply.code(400).send({ error: "这是目录" });
      if (st.size > TEXT_EDIT_MAX) {
        return { path: rel, content: "", size: st.size, mtime: st.mtime.toISOString(), binary: true, tooLarge: true };
      }
      const buf = fs.readFileSync(abs);
      // 二进制判定：NUL 一定算；再要求「能按 UTF-8 解码回来」才当文本，
      // 否则 GBK 文件会被解成 U+FFFD 再写回去，原字节永久丢失。
      const hasNul = buf.includes(0);
      let text = "";
      let isBinary = hasNul;
      if (!hasNul) {
        text = buf.toString("utf-8");
        if (Buffer.from(text, "utf-8").compare(buf) !== 0) isBinary = true;
      }
      return {
        path: rel,
        content: isBinary ? "" : text,
        contentBase64: isBinary ? buf.toString("base64") : undefined,
        size: st.size,
        mtime: st.mtime.toISOString(),
        binary: isBinary,
      };
    });

    scope.put("/api/config/file", async (request, reply) => {
      const body = (request.body ?? {}) as {
        path?: string;
        content?: string;
        contentBase64?: string;
        note?: string;
        /** 保存后顺手推到服务端实例（一步到位，省得再去找「同步到服务端」） */
        push?: boolean;
      };
      const rel = normalizeRel(body.path ?? "");
      if (!rel || !inConfigDirs(rel)) return reply.code(400).send({ error: "只允许改 config 目录" });
      // 二进制文件（GBK 配置、NBT 之类）不能走 UTF-8 字符串：前端读到时 content 是空串，
      // 必须用 contentBase64 原样送回来，否则一存就把原字节毁成替换字符。
      let buf: Buffer;
      if (typeof body.contentBase64 === "string") {
        buf = Buffer.from(body.contentBase64, "base64");
      } else if (typeof body.content === "string") {
        buf = Buffer.from(body.content, "utf-8");
      } else {
        return reply.code(400).send({ error: "缺 content 或 contentBase64" });
      }
      if (buf.length > TEXT_EDIT_MAX) return reply.code(413).send({ error: "内容太大（上限 2 MB）" });
      const { history } = store.writeRepoFile(rel, buf, body.note ?? "在线编辑前留档", "admin");
      core.bumpVersion("config-edit");

      // 顺手推送：只在这一份文件上做，不跑整个目录的 plan——那会把别的待改项一起推了。
      // 推失败不算保存失败：库已经改好了，只是还没落到服务端，把原因原样带回去让人决定。
      let pushed: { ok: boolean; message: string } | undefined;
      if (body.push === true) {
        try {
          pushed = instance.pushOne(rel);
        } catch (e: any) {
          pushed = { ok: false, message: String(e?.message ?? e) };
        }
      }
      return { ok: true, historyId: history?.id ?? null, pushed };
    });

    // ---- config 同步白名单（WO-09） ----
    /**
     * 白名单元素是相对 config/ 的路径，允许 `*` 通配一层文件名。
     * 三态：管理台没设过（null）→ 用配置文件里的值；两处都没有 → 老行为（整目录）。
     */
    const whitelistPayload = () => {
      const fromAdmin = store.configWhitelist();
      const effective = store.effectiveConfigWhitelist(cfg.configWhitelist);
      const source = fromAdmin !== null ? "admin" : cfg.configWhitelist !== undefined ? "config" : "default";
      const list = effective ?? [];
      return {
        whitelist: list,
        effective: list,
        source,
        configured: effective !== undefined,
        groups: groupWhitelist(list),
      };
    };

    scope.get("/api/config/whitelist", async () => whitelistPayload());

    scope.put("/api/config/whitelist", async (request, reply) => {
      const body = (request.body ?? {}) as { whitelist?: unknown };
      // 显式传 null = 恢复「跟随配置文件」；传数组（含空）才落到管理台。
      if (body.whitelist === null) {
        store.setConfigWhitelist(null);
        core.setConfigWhitelist(cfg.configWhitelist);
        core.bumpVersion("config-whitelist");
        return { ok: true, ...whitelistPayload() };
      }
      const checked = normalizeWhitelist(body.whitelist);
      if (checked.errors.length) {
        return reply.code(400).send({ error: "白名单里有不合法条目", errors: checked.errors });
      }
      store.setConfigWhitelist(checked.list);
      core.setConfigWhitelist(checked.list);
      // 白名单变了，清单内容跟着变，客户端必须看到新版本
      core.bumpVersion("config-whitelist");
      return { ok: true, ...whitelistPayload() };
    });

    /**
     * 批量灌白名单：`seed-whitelist.mjs` 从 apply_config.py 提出文件清单后打到这里。
     * 缺省合并进现有白名单（反复灌不会丢东西）；replace:true 才整份替换。
     */
    scope.post("/api/config/whitelist/seed", async (request, reply) => {
      const body = (request.body ?? {}) as { entries?: unknown; replace?: boolean };
      const raw = Array.isArray(body.entries) ? body.entries : [];
      if (!raw.length) return reply.code(400).send({ error: "entries 不能为空" });
      const checked = normalizeWhitelist(raw);
      if (checked.errors.length) {
        return reply.code(400).send({ error: "白名单里有不合法条目", errors: checked.errors });
      }
      const merged = body.replace ? checked.list : [...new Set([...(store.effectiveConfigWhitelist(cfg.configWhitelist) ?? []), ...checked.list])].sort();
      const finalChecked = normalizeWhitelist(merged);
      store.setConfigWhitelist(finalChecked.list);
      core.setConfigWhitelist(finalChecked.list);
      core.bumpVersion("config-whitelist");
      return { ok: true, added: checked.list.length, ...whitelistPayload() };
    });

    /**
     * 单个 config 文件的键级差异：仓库版（会下发的那份）→ 实例上的当前值。
     * 只认白名单内、且两边都是 UTF-8 文本的文件；二进制只报「整文件覆盖」。
     */
    scope.get("/api/config/diff", async (request, reply) => {
      const q = (request.query ?? {}) as { path?: string };
      const rel = normalizeRel(q.path ?? "");
      if (!rel || !inConfigDirs(rel)) return reply.code(400).send({ error: "只允许看 config 目录" });
      const slash = rel.indexOf("/");
      const rulePath = slash < 0 ? rel : rel.slice(0, slash);
      const subRel = slash < 0 ? "" : rel.slice(slash + 1);
      const repoAbs = resolveWithin(core.repoRoot, rel);
      if (repoAbs === null) return reply.code(400).send({ error: "非法路径" });
      const instAbs = instance.instancePathOf(rulePath, subRel);
      const whitelist = store.effectiveConfigWhitelist(cfg.configWhitelist);
      if (!fs.existsSync(repoAbs) || fs.statSync(repoAbs).isDirectory()) {
        return reply.code(404).send({ error: "仓库里没有这个文件" });
      }
      const repoBuf = fs.readFileSync(repoAbs);
      const before = decodeText(repoBuf);
      const base = {
        path: rel,
        inWhitelist: whitelist === undefined ? true : matchesAny(whitelist, subRel),
        whitelistConfigured: whitelist !== undefined,
        instancePath: instAbs ?? null,
        repoSize: repoBuf.length,
        repoMtime: fs.statSync(repoAbs).mtime.toISOString(),
      };
      if (before === null) {
        return { ...base, binary: true, instanceExists: !!(instAbs && fs.existsSync(instAbs)), changes: [], note: "二进制或非 UTF-8，按整文件覆盖" };
      }
      if (!instAbs || !fs.existsSync(instAbs)) {
        return { ...base, binary: false, instanceExists: false, changes: [], note: "实例上没有这个文件，将整文件写入" };
      }
      const instBuf = fs.readFileSync(instAbs);
      const after = decodeText(instBuf);
      if (after === null) {
        return { ...base, binary: true, instanceExists: true, changes: [], note: "实例侧是二进制或非 UTF-8，按整文件覆盖" };
      }
      const diff = diffCfg(after, before);
      return {
        ...base,
        binary: false,
        instanceExists: true,
        instanceSize: instBuf.length,
        instanceMtime: fs.statSync(instAbs).mtime.toISOString(),
        changes: diff.changes,
        beforeEntries: diff.beforeEntries,
        afterEntries: diff.afterEntries,
      };
    });


    // ---- 回收站 ----
    const recyclePayload = () => ({
      items: store.recycleList(),
      settings: { ...store.settings(), usedBytes: store.recycleUsedBytes() },
    });

    scope.get("/api/recycle", async () => recyclePayload());

    scope.post("/api/recycle/:id/restore", async (request, reply) => {
      const id = (request.params as any).id;
      const r = store.recycleRestore(id);
      if (!r) return reply.code(404).send({ error: "找不到或已失效" });
      core.bumpVersion("recycle-restore");
      return { ok: true, path: r.path };
    });

    scope.delete("/api/recycle/:id", async (request, reply) => {
      const id = (request.params as any).id;
      if (!store.recyclePurge(id)) return reply.code(404).send({ error: "找不到" });
      return recyclePayload();
    });

    scope.post("/api/recycle/purge", async () => ({ ok: true, removed: store.recyclePurgeAll(), ...recyclePayload() }));

    scope.put("/api/recycle/settings", async (request) => {
      const body = (request.body ?? {}) as {
        keepDays?: number;
        keepBytes?: number;
        recycleKeepDays?: number;
        recycleKeepBytes?: number;
        historyKeepDays?: number;
        historyKeepBytes?: number;
      };
      const pick = (...vals: Array<number | undefined>): number | undefined =>
        vals.find((v) => typeof v === "number" && Number.isFinite(v) && v >= 0);
      store.setSettings({
        recycleKeepDays: pick(body.recycleKeepDays, body.keepDays),
        recycleKeepBytes: pick(body.recycleKeepBytes, body.keepBytes),
        historyKeepDays: pick(body.historyKeepDays),
        historyKeepBytes: pick(body.historyKeepBytes),
      } as any);
      store.recycleEnforce();
      store.historyEnforce();
      return recyclePayload();
    });

    // ---- 版本历史 ----
    scope.get("/api/history", async (request) => {
      const q = (request.query ?? {}) as { path?: string };
      const rel = normalizeRel(q.path ?? "");
      return { items: store.historyList(rel) };
    });

    scope.get("/api/history/:id/content", async (request, reply) => {
      const got = store.historyGet((request.params as any).id);
      if (!got) return reply.code(404).send({ error: "找不到" });
      const name = path.basename(got.item.path);
      reply.header("Content-Type", "application/octet-stream");
      reply.header("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
      return reply.send(got.buf);
    });

    scope.post("/api/history/:id/restore", async (request, reply) => {
      const r = store.historyRestore((request.params as any).id);
      if (!r) return reply.code(404).send({ error: "找不到" });
      core.bumpVersion("history-restore");
      return { ok: true, path: r.path };
    });

    // ---- 清单 / 同步到服务端 / 实例 ----
    scope.post("/api/manifest/refresh", async () => {
      core.invalidateManifest();
      const m = core.getManifest("default", true);
      return { ok: true, version: m.version };
    });

    scope.get("/api/sync/preview", async () => instance.plan());

    // 「实例上有、库里没有 / 不一样」的配置：用户在游戏里改过的东西从这里收进库。
    // 旧版本没有任何反方向的入口，用户在游戏里调完参数只能记住、再去面板手工改一遍。
    scope.get("/api/sync/inbound", async () => {
      const plan = instance.plan();
      return scanInbound(instance, store, plan);
    });

    scope.post("/api/sync/inbound/apply", async (request, reply) => {
      const body = (request.body ?? {}) as { paths?: unknown };
      const paths = body.paths;
      if (!Array.isArray(paths) || paths.length === 0) {
        return reply.code(400).send({ error: "paths 必须是非空数组" });
      }
      if (paths.some((p) => typeof p !== "string")) {
        return reply.code(400).send({ error: "paths 里必须都是字符串" });
      }
      const plan = instance.plan();
      const r = applyInbound(instance, store, paths as string[], plan);
      if (r.written.length > 0) core.bumpVersion("inbound");
      if (!r.ok) return reply.code(400).send(r);
      return { ...r, version: core.version };
    });

    // WO-02：把服务端实例自有的文件收进权威库。
    // 只接受当前 plan() 里出现在 skippedRemoves 的路径，别的一律 400——
    // 这条约束保证「收进库」只能作用在同步流程明确不碰的那些文件上。
    scope.post("/api/instance/adopt", async (request, reply) => {
      const body = (request.body ?? {}) as { paths?: unknown; confirm?: unknown };
      const paths = body.paths;
      if (!Array.isArray(paths) || paths.length === 0) {
        return reply.code(400).send({ error: "paths 必须是非空数组" });
      }
      if (paths.length > ADOPT_LIMIT) {
        return reply.code(400).send({ error: `一次最多收 ${ADOPT_LIMIT} 个文件` });
      }
      if (paths.some((p) => typeof p !== "string")) {
        return reply.code(400).send({ error: "paths 里必须都是字符串" });
      }
      const confirm = body.confirm === true;
      const r = instance.adopt(paths as string[], confirm);
      // 一个都没成功、且全是因为「不在可收列表里」——那是请求写错了，不是完成了
      if (r.adopted.length === 0 && r.needsConfirm.length === 0 && r.unchanged.length === 0 && r.failed.length > 0) {
        return reply.code(400).send({ ...r, ok: false });
      }
      if (r.adopted.length > 0) core.bumpVersion("adopt");
      return { ...r, version: core.version };
    });

    scope.post("/api/sync/apply", async (_request, reply) => {
      const r = instance.apply();
      if (!r.ok) return reply.code(r.failed.length ? 500 : 400).send(r);
      return { ...r, version: core.version };
    });

    scope.get("/api/instance/status", async () => {
      const st = await instance.status();
      return {
        running: st.running,
        configured: instance.configured,
        panelConfigured: instance.panelConfigured,
        instanceRoot: instance.instanceRoot(),
        raw: st.raw,
      };
    });

    scope.post("/api/instance/restart", async () => instance.restart());

    // ---- agent 包与分发 ----
    const agentVersionPayload = () => {
      const meta = store.agentMeta();
      if (!meta) return null;
      return { ...meta, url: "/agent/latest.jar", prelaunch: "/api/agent/prelaunch" };
    };

    // 这两个是给 bootstrap / 安装脚本用的公开端点
    // 一键接入的 PowerShell 主体：不含令牌，.cmd 通过参数把令牌传进来
    scope.get("/api/agent/setup.ps1", async (_request, reply) => {
      reply.header("Content-Type", "text/plain; charset=utf-8");
      reply.header("Content-Disposition", 'inline; filename="mcsync-setup.ps1"');
      return reply.send(setupPs1());
    });

    scope.get("/api/agent/version", async (_request, reply) => {
      const p = agentVersionPayload();
      if (!p) return reply.code(404).send({ error: "还没有发布 agent 包" });
      return p;
    });

    scope.get("/api/agent/latest.jar", async (_request, reply) => {
      const p = store.agentJarPath();
      if (!fs.existsSync(p)) return reply.code(404).send({ error: "还没有发布 agent 包" });
      reply.header("Content-Type", "application/java-archive");
      return reply.send(fs.createReadStream(p));
    });

    scope.get("/api/agent", async () => {
      const latest = store.agentMeta();
      const clients = store.clients().map((c) => ({
        ...c,
        outdated: latest ? c.agentVersion !== latest.version : false,
      }));
      return { latest, clients };
    });

    // 一键接入器（.cmd）：内含提交令牌，所以只给已登录的管理台下载
    scope.get("/api/agent/setup.cmd", async (request: FastifyRequest, reply: FastifyReply) => {
      const proto = (request.headers["x-forwarded-proto"] as string) || "http";
      const host = (request.headers["x-forwarded-host"] as string) || request.headers.host || "127.0.0.1:38081";
      const body = setupCmd({ serverUrl: `${proto}://${host}`, submitToken: core.token });
      reply.header("Content-Type", "application/octet-stream");
      reply.header("Content-Disposition", 'attachment; filename="mcsync-setup.cmd"');
      return reply.send(body);
    });

    scope.get("/api/agent/clients", async () => {
      const latest = store.agentMeta();
      return {
        clients: store.clients().map((c) => ({
          ...c,
          outdated: latest ? c.agentVersion !== latest.version : false,
        })),
      };
    });

    scope.delete("/api/agent/clients/:machine", async (request, reply) => {
      const machine = decodeURIComponent(String((request.params as any).machine ?? ""));
      if (!store.deleteClient(machine)) return reply.code(404).send({ error: "没有这台机器的记录" });
      return { ok: true };
    });

    scope.post("/api/agent/upload", async (request, reply) => {
      const parts = (request as any).parts();
      let buf: Buffer | null = null;
      const fields: Record<string, string> = {};
      for await (const part of parts) {
        if (part.type === "file") buf = await part.toBuffer();
        else fields[part.fieldname] = String(part.value ?? "");
      }
      if (!buf) return reply.code(400).send({ error: "没收到 jar" });
      // 版本号优先用手填的；没填就从 jar 的 MANIFEST 里读（build.gradle 会写 Implementation-Version），
      // 都没有才退成 0.0.0，避免管理台上出现一堆「0.0.0」让 outdated 判断失效。
      let version = (fields.version ?? "").trim();
      if (!version) {
        const meta = readJarMeta(buf);
        version = (meta.version ?? "").trim();
      }
      return { ok: true, latest: store.setAgent(buf, version || "0.0.0") };
    });

    scope.get("/api/agent/download", async (_request, reply) => {
      const p = store.agentJarPath();
      if (!fs.existsSync(p)) return reply.code(404).send({ error: "还没有 agent 包" });
      const st = fs.statSync(p);
      reply.header("Content-Type", "application/java-archive");
      reply.header("Content-Length", String(st.size));
      reply.header("Content-Disposition", 'attachment; filename="gtnh-sync-agent.jar"');
      return reply.send(fs.createReadStream(p));
    });

    // 预启动脚本 / 安装脚本：免认证（里面只有服务端地址，没有口令）。
    // WO-12 起：Windows 的预启动脚本换成「启动前命令」包装器，安装脚本默认写 PreLaunchCommand；
    // -javaagent 接法降级为安装脚本里的 -Mode javaagent 选项。
    const serverUrlOf = (request: FastifyRequest): string => {
      const proto = (request.headers["x-forwarded-proto"] as string) || "http";
      const host = (request.headers["x-forwarded-host"] as string) || request.headers.host || "127.0.0.1:38080";
      return `${proto}://${host}`;
    };

    const agentScriptCtx = (request: FastifyRequest, q: { os?: string; serverUrl?: string }) => ({
      serverUrl: q.serverUrl || serverUrlOf(request),
      packName: core.packInfo().name ?? "",
    });

    scope.get("/api/agent/prelaunch", async (request, reply) => {
      const q = (request.query ?? {}) as { os?: string; serverUrl?: string };
      const ctx = agentScriptCtx(request, q);
      const os = (q.os ?? "").toLowerCase();
      const body = os === "windows" || os === "win" ? prelaunchWrapperCmd(ctx) : prelaunchScript(q.os ?? "", ctx);
      reply.header("Content-Type", "text/plain; charset=utf-8");
      reply.header("Content-Disposition", 'inline; filename="prelaunch.txt"');
      return reply.send(body);
    });

    scope.get("/api/agent/install", async (request, reply) => {
      const q = (request.query ?? {}) as { os?: string; serverUrl?: string };
      const ctx = agentScriptCtx(request, q);
      const os = (q.os ?? "").toLowerCase();
      const body = os === "windows" || os === "win" || os === "ps1" ? windowsInstallScript(ctx) : posixInstallScript(ctx);
      reply.header("Content-Type", "text/plain; charset=utf-8");
      reply.header("Content-Disposition", 'inline; filename="install-agent.txt"');
      return reply.send(body);
    });

    // ---- 修改管理台口令 ----
    scope.post("/api/admin/token", async (request, reply) => {
      const body = (request.body ?? {}) as { current?: string; next?: string };
      if (!body.current || !safeEqual(String(body.current), adminToken)) {
        return reply.code(401).send({ error: "当前口令不对" });
      }
      const next = String(body.next ?? "").trim();
      if (next.length < 8) return reply.code(400).send({ error: "新口令至少 8 位" });
      store.setToken(next);
      adminToken = next;
      expectedCookie = cookieValueFor(next);
      reply.setCookie(COOKIE, expectedCookie, {
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        maxAge: 60 * 60 * 24 * sessionDays,
      });
      return { ok: true, tokenPath: store.adminTokenPath() };
    });

    // ---- 预置的纯客户端 mod 名单提示 ----
    scope.get("/api/mods/client-only", async () => ({
      list: Array.from(store.clientOnlyMods).sort(),
      count: store.clientOnlyMods.size,
    }));
  });
}

export { MAX_UPLOAD, TEXT_EDIT_MAX, PROTOCOL, keyOf };
