import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { DirRule, McsConfig, ServerConfig, normPosix, resolveWithin } from "../config.js";
import { matchesAny } from "../whitelist.js";
import { AdminStore } from "./store.js";
import { CompareResult, compareContent } from "./semantic.js";

export type { McsConfig };

/** 一条目录规则在服务端实例上的差异。 */
export interface DirDiff {
  /** 仓库里的目录（或单文件）相对路径 */
  path: string;
  /** 实例上的目标绝对路径 */
  target: string;
  /** 是否真的会同步（false = 只报告不动作） */
  synced: boolean;
  adds: string[];
  updates: string[];
  removes: string[];
  unchanged: number;
  /** 不推的：实例上没有对应位置（`syncAdds:false` 时生效） */
  skippedAdds: string[];
  /** 不删的：实例上独有的文件 */
  skippedRemoves: string[];
  /**
   * 该规则原本会删、但被目录层面的硬规则拦下来了（目前只有「非 mods 目录不许删」）。
   * 有值时说明 skippedRemoves 不是配置选择的结果，而是被兜底保护住的，
   * 前端据此提示「这些是服务端自有的，不同步也不删」。
   */
  removesBlocked?: string;
  /**
   * WO-09：被 config 白名单挡在外面的文件数（这条规则内）。
   * 有值说明 config 白名单生效；这些文件不进 adds / updates / removes。
   */
  configOutOfScope?: number;
  /** 为什么不同步 */
  note?: string;
  /**
   * 「字节不同、意思一样」的文件：模组重写造成的换行/注释/浮点写法差异。
   * 这些不该出现在 updates 里——旧版本会把它们全算成「要覆盖 N 个文件」。
   */
  cosmetic: CosmeticItem[];
  /** cosmetic 的条数（= cosmetic.length，拍平后前端直接用） */
  cosmeticCount: number;
  /**
   * 内部用：真差异的逐项明细，key 是目录内的相对路径。
   * 不进 JSON（Map 序列化会变空对象），plan() 里拍成 updateDetails 后就删掉。
   */
  updateChanges?: Map<string, UpdateDetail>;
}

/** 一份「看着不一样、其实一样」的文件，附带一句原因。 */
export interface CosmeticItem {
  path: string;
  reason: string;
}

/** 一条真正的配置项差异（前端展开「覆盖 3 个文件」时能看到到底改了什么）。 */
export interface UpdateDetail {
  path: string;
  changes: Array<{ key: string; before: string | null; after: string | null }>;
  reasons: string[];
  /**
   * 推下去会发生什么，按「键」算而不是按文件算。
   *
   * 这三个数字是用户真正需要看的东西：整份文件覆盖时，库里缺的键会从实例上消失。
   * 旧版本只报「覆盖 N 个文件」，用户根本不知道一次推送会在服务端配置里抹掉 673 个键。
   */
  impact: {
    /** 实例有、库里没有的键数：推下去会从实例上删掉 */
    removedKeys: number;
    /** 库里有、实例没有的键数：推下去会往实例上加 */
    addedKeys: number;
    /** 两侧都有但值不同的键数：推下去会改写 */
    changedKeys: number;
  };
}

export interface SyncPlan {
  configured: boolean;
  /** 服务端实例根目录（.minecraft 那种），未配置时为空 */
  instanceRoot: string;
  dirs: DirDiff[];
  /** 汇总，前端直接显示 */
  totals: {
    adds: number;
    updates: number;
    removes: number;
    unchanged: number;
    cosmetic: number;
    /** 键级影响合计：这次推送会从服务端抹掉 / 补上 / 改写多少配置项 */
    removedKeys: number;
    addedKeys: number;
    changedKeys: number;
  };
  /** 拍平后的路径清单，方便直接列出「到底动哪些文件」 */
  adds: string[];
  updates: string[];
  removes: string[];
  /** 真的会改内容的那些文件，逐条带上「哪个配置项从什么变成什么」 */
  updateDetails: UpdateDetail[];
  /** 只会覆盖、不会新增/删除的项（config 那类规则会进这里） */
  skippedAdds: string[];
  skippedRemoves: string[];
  /** 字节不同但语义相同的文件（不会推）。前端默认折叠成一行。 */
  cosmetic: CosmeticItem[];
  /**
   * WO-09：所有 config 规则被白名单挡在外面的文件数合计。
   * 没配置白名单（老行为）时恒为 0。
   */
  configOutOfScope: number;
}

export interface ApplyResult {
  ok: boolean;
  added: number;
  updated: number;
  removed: number;
  /** 失败项（相对路径 + 原因），ok=false 时前端要列出来 */
  failed: Array<{ path: string; error: string }>;
  /** 回滚是否成功 */
  rolledBack?: boolean;
  message?: string;
}

/**
 * 「收进库」的结果（WO-02）。
 * 只收 plan() 里出现在 skippedRemoves 的路径——也就是服务端实例自有、
 * 既不会同步下去也不会被删掉的那些文件。收进库之后它们才成为权威内容。
 */
export interface AdoptResult {
  ok: boolean;
  /** 真正写进仓库的路径 */
  adopted: string[];
  /** 仓库里已有同名文件且内容不同，需要 confirm:true 才覆盖 */
  needsConfirm: string[];
  /** 仓库里已有同名文件且内容一致，什么都没做 */
  unchanged: string[];
  /** 单条失败（路径 + 原因），不影响其它条目 */
  failed: Array<{ path: string; error: string }>;
}

function sha256File(p: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

/** 临时文件 / 半成品不该被当成正经 mod 列出来（否则 atomicWrite 的 tmp 会被同步出去）。 */
function isJunkName(name: string): boolean {
  if (name.startsWith(".")) return true;
  return /\.(part|tmp|crdownload|download)$/i.test(name) || /\.tmp-\d+-[0-9a-f]+$/i.test(name);
}

function listFiles(absDir: string, topLevelOnly = false): string[] {
  if (!fs.existsSync(absDir)) return [];
  if (!fs.statSync(absDir).isDirectory()) return [];
  const out: string[] = [];
  const walk = (rel: string) => {
    const dir = rel ? path.join(absDir, rel) : absDir;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const de of entries) {
      if (isJunkName(de.name)) continue;
      const childRel = rel ? `${rel}/${de.name}` : de.name;
      if (de.isDirectory()) {
        if (!topLevelOnly) walk(childRel);
      } else if (de.isFile()) {
        out.push(childRel);
      }
    }
  };
  walk("");
  return out;
}

const hashCache = new Map<string, string>();

function cachedSha(p: string): string {
  const st = fs.statSync(p);
  const key = `${p}|${st.size}|${Math.floor(st.mtimeMs)}`;
  const hit = hashCache.get(key);
  if (hit) return hit;
  const h = sha256File(p);
  if (hashCache.size > 20000) hashCache.clear();
  hashCache.set(key, h);
  return h;
}

/**
 * 目标是否与来源一致：先比大小，再比内容哈希。
 * 不做「时间戳相近就认了」的捷径——同一毫秒写下的两个不同文件会把捷径骗过去。
 */
function sameFile(src: string, dst: string): boolean {
  const ss = fs.statSync(src);
  if (!fs.existsSync(dst)) return false;
  const ds = fs.statSync(dst);
  if (ss.size !== ds.size) return false;
  if (ss.size === 0) return true;
  return cachedSha(src) === cachedSha(dst);
}

function copyKeepTime(src: string, dst: string): void {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  const st = fs.statSync(src);
  try {
    fs.utimesSync(dst, st.atime, st.mtime);
  } catch {
    /* 时间戳设不上不拦事 */
  }
}

function backupDirOf(dataDir: string): string {
  const d = path.join(dataDir, "mcs-backup");
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/**
 * config 类目录的判定器：眼睛看见一样、字节不一样的文件不该出现在「覆盖」清单里。
 *
 * GTNH 的模组每次启动都会重写自己的 cfg/json：换 LF、重排注释、
 * 把 0.03 打成 0.029999999999999999。旧逻辑逐字节比，于是点一次「同步」
 * 就报「覆盖 91 个文件」，其中真被谁改过的可能一个没有。
 *
 * 只有 config 系列的目录走语义比较。mods / resourcepacks 是二进制资产，
 * 必须逐字节一致——同一个 mod 的两个版本差一个字节也是两个 mod。
 */
function semanticFor(relDir: string): boolean {
  const top = relDir.split("/")[0]?.toLowerCase() ?? "";
  return top === "config";
}

/** 语义比较的结果缓存：同一份内容问两遍不用再解析一次。 */
const semanticCache = new Map<string, CompareResult>();

function compareWithCache(src: string, dst: string): CompareResult {
  const ks = fileSig(src);
  const kd = fileSig(dst);
  const key = `${ks}>${kd}`;
  const hit = semanticCache.get(key);
  if (hit) return hit;
  const r = compareContent(fs.readFileSync(src), fs.readFileSync(dst), path.basename(src));
  if (semanticCache.size > 4000) semanticCache.clear();
  semanticCache.set(key, r);
  return r;
}

function fileSig(p: string): string {
  const st = fs.statSync(p);
  return `${path.resolve(p)}|${st.size}|${Math.floor(st.mtimeMs)}`;
}

export class McInstance {
  constructor(
    private cfg: ServerConfig,
    private store: AdminStore,
    /** 生效的目录规则（来自 core.dirs，会随管理台改动变化） */
    private rulesProvider: () => DirRule[] = () => cfg.dirs ?? []
  ) {}

  private get mcs(): McsConfig {
    const m = (this.cfg.mcs ?? {}) as McsConfig;
    // 兼容旧字段名（0.3.x 写在 admin 下面）
    const legacy = ((this.cfg.admin as any) ?? {}) as Record<string, unknown>;
    return {
      ...m,
      instanceModsDir: m.instanceModsDir || (legacy.mc_instance_mods as string) || undefined,
      instanceConfigDir: m.instanceConfigDir || (legacy.mc_instance_config as string) || undefined,
    };
  }

  /** 实例根目录：优先 mcs.instanceRoot（.minecraft 那种），否则从 mods/config 目录反推。 */
  instanceRoot(): string {
    const m = this.mcs;
    if (m.instanceRoot) return path.resolve(m.instanceRoot);
    if (m.instanceModsDir) return path.resolve(m.instanceModsDir, "..");
    if (m.instanceConfigDir) return path.resolve(m.instanceConfigDir, "..");
    return "";
  }

  get configured(): boolean {
    const m = this.mcs;
    return !!(m.instanceRoot || m.instanceModsDir || m.instanceConfigDir);
  }

  /** 规则路径 → 实例上的绝对目录。 */
  private targetFor(relDir: string): string | null {
    const m = this.mcs;
    const norm = normPosix(relDir);
    if (!norm) return null;
    // 兼容显式指定：mods / config 优先用专门字段
    if (norm === "mods" && m.instanceModsDir) return path.resolve(m.instanceModsDir);
    if (norm === "config" && m.instanceConfigDir) return path.resolve(m.instanceConfigDir);
    const root = this.instanceRoot();
    if (!root) return null;
    return path.join(root, ...norm.split("/"));
  }

  /**
   * 哪些规则要推到服务端实例：
   *  - tier=authoritative 且 mode=mirror（union 层是每人一份的客户端数据，不该进服）
   *  - owner 是 both 或 server（owner=client 的是纯客户端东西）
   *  - 不分档案（perAccount 的规则落在 profiles/ 下，不是服务端实例的东西）
   */
  private syncableRules(): DirRule[] {
    return this.rulesProvider().filter((r) => {
      const tier = (r.tier ?? "authoritative").toLowerCase();
      const mode = (r.mode ?? "mirror").toLowerCase();
      const owner = (r.owner ?? "both").toLowerCase();
      if (tier !== "authoritative" || mode !== "mirror") return false;
      if (owner === "client") return false;
      if (r.perAccount) return false;
      return true;
    });
  }

  /**
   * 规则下的相对路径 → 实例上的绝对路径（管理台「config 键级差异」用）。
   * 规则或实例没配置时返回 null。
   */
  instancePathOf(rulePath: string, rel: string): string | null {
    const target = this.targetFor(normPosix(rulePath));
    if (!target) return null;
    const clean = normPosix(rel);
    return clean ? path.join(target, ...clean.split("/")) : target;
  }

  /**
   * 这条规则该用哪份 config 白名单。
   * 只有 config 类规则（config 目录本身或其子目录）才受白名单约束，mods 等其它目录一律 null。
   * 返回值：`undefined` = 白名单没配置 → 老行为（整目录）；数组 = 只处理命中项。
   */
  private effectiveConfigWhitelist(relDir: string): string[] | undefined {
    const norm = normPosix(relDir);
    const isConfigRule = norm === "config" || norm.startsWith("config/");
    if (!isConfigRule) return undefined;
    return this.store.effectiveConfigWhitelist(this.cfg.configWhitelist);
  }

  /** 单条规则的差异。 */
  private diffRule(rule: DirRule): DirDiff {    const relDir = normPosix(rule.path);
    const target = this.targetFor(relDir);
    const topLevelOnly = rule.topLevelOnly === true;
    const out: DirDiff = {
      path: relDir,
      target: target ?? "",
      synced: !!target,
      adds: [],
      updates: [],
      removes: [],
      unchanged: 0,
      skippedAdds: [],
      skippedRemoves: [],
      cosmetic: [],
      cosmeticCount: 0,
      updateChanges: new Map(),
    };
    if (!target) {
      out.note = "没有配置服务端实例路径";
      return out;
    }

    // 这个目录要不要用「看意思」的方式比：只有 config 系列要。
    // mods / resourcepacks 是二进制资产，差一个字节就是两个不同的文件。
    const smart = semanticFor(relDir);

    /**
     * 两份内容不一致时，判断该记成「覆盖」还是「只是写法不同」。
     *
     * 返回 true = 语义不同，调用方把它推进 updates；
     * 返回 false = 语义相同，已经记进 cosmetic。
     */
    const isRealChange = (rel: string, src: string, dst: string): boolean => {
      if (!smart) return true;
      const c = compareWithCache(src, dst);
      if (c.kind === "diff") {
        const bag = (out.updateChanges ??= new Map());
        // 键级影响：按「实例那份会被整份覆盖」来算
        const removedKeys = c.changes.filter((x) => x.after === null).length;
        const addedKeys = c.changes.filter((x) => x.before === null).length;
        const changedKeys = c.changes.filter((x) => x.before !== null && x.after !== null).length;
        bag.set(rel, {
          path: rel,
          reasons: c.reasons,
          changes: c.changes,
          impact: { removedKeys, addedKeys, changedKeys },
        });
        return true;
      }
      out.cosmetic.push({ path: rel, reason: c.reasons[0] ?? "内容相同，只是写法不同" });
      return false;
    };

    const srcAbs = resolveWithin(this.store.repoRoot, relDir);
    if (srcAbs === null) {
      out.synced = false;
      out.note = "规则路径不合法";
      return out;
    }
    // 单文件规则（例如 options.txt 被设成 authoritative）
    if (fs.existsSync(srcAbs) && fs.statSync(srcAbs).isFile()) {
      const whitelist = this.effectiveConfigWhitelist(relDir);
      if (whitelist !== undefined && !matchesAny(whitelist, relDir)) {
        out.configOutOfScope = 1;
        out.note = "不在 config 白名单里";
        return out;
      }
      const dst = path.join(target);
      if (!fs.existsSync(dst)) {
        if (rule.syncAdds === false) out.skippedAdds.push(relDir);
        else out.adds.push(relDir);
      } else if (!sameFile(srcAbs, dst)) {
        if (isRealChange(relDir, srcAbs, dst)) out.updates.push(relDir);
      } else out.unchanged++;
      out.target = dst;
      return out;
    }

    const srcFiles = listFiles(srcAbs, topLevelOnly);
    const srcSet = new Set(srcFiles);
    const syncAdds = rule.syncAdds !== false;
    // WO-09：config 白名单。undefined = 没配置，保持老行为（整目录）；
    // 数组（含空）时只处理命中项，其余既不下发也不删除。
    const whitelist = this.effectiveConfigWhitelist(relDir);
    const outOfScope = new Set<string>();
    for (const rel of srcFiles) {
      if (relDir === "mods") {
        // mods 目录要按类型过滤：纯客户端 mod 不进服务端
        if (this.store.resolveType(rel) === "client") continue;
      }
      if (rule.exclude && rule.exclude.length) {
        // exclude 交给服务端组装清单时处理过；这里再兜一层，避免把 .disabled 推上去
        if (rule.exclude.some((p) => simpleGlob(p, rel))) continue;
      }
      if (whitelist !== undefined && !matchesAny(whitelist, rel)) {
        // 白名单外：不比对、不下发（也不计入 skippedAdds——它根本不在同步范围里）
        outOfScope.add(rel);
        continue;
      }
      const src = path.join(srcAbs, ...rel.split("/"));
      const dst = path.join(target, ...rel.split("/"));
      const exists = fs.existsSync(dst);
      if (!exists && !syncAdds) {
        // 只覆盖、不新增：实例上没这个文件就跳过（config 常用这个口径）
        out.skippedAdds.push(rel);
        continue;
      }
      if (!exists) out.adds.push(rel);
      else if (!sameFile(src, dst)) {
        if (isRealChange(rel, src, dst)) out.updates.push(rel);
      } else out.unchanged++;
    }

    if (fs.existsSync(target)) {
      // 删除权只给 mods：镜像同步在其它目录「删掉实例独有文件」是不可逆的数据丢失
      // （2026-11-25 事故：config/ 下 172 个模组自生成文件与用户游戏内配的交易页被一并删掉）。
      // 这里不是靠 rule.syncRemoves 兜，而是目录层面的硬规则——模板写错、旧配置没更新都拦得住。
      const mayRemove = relDir === "mods";
      if (!mayRemove) out.removesBlocked = "非 mods 目录不允许删除";
      const keep = new Set(((this.mcs.keepFiles as string[]) ?? []).map((s) => s.toLowerCase()));
      for (const rel of listFiles(target, topLevelOnly)) {
        if (relDir === "mods" && rel.includes("/") && topLevelOnly) continue;
        if (keep.has(path.basename(rel).toLowerCase())) continue;
        if (whitelist !== undefined && !matchesAny(whitelist, rel)) {
          outOfScope.add(rel);
          continue;
        }
        if (!srcSet.has(rel)) {
          if (!mayRemove || rule.syncRemoves === false) out.skippedRemoves.push(rel);
          else out.removes.push(rel);
        }
      }
    }
    // 仓库侧与实例侧都算一遍，同一个文件只计一次（白名单外 = 不在同步范围）
    if (whitelist !== undefined) out.configOutOfScope = outOfScope.size;
    out.adds.sort();
    out.updates.sort();
    out.removes.sort();
    out.cosmetic.sort((a, b) => (a.path < b.path ? -1 : 1));
    out.cosmeticCount = out.cosmetic.length;
    return out;
  }

  plan(): SyncPlan {
    const dirs = this.configured ? this.syncableRules().map((r) => this.diffRule(r)) : [];
    const totals = {
      adds: 0,
      updates: 0,
      removes: 0,
      unchanged: 0,
      cosmetic: 0,
      removedKeys: 0,
      addedKeys: 0,
      changedKeys: 0,
    };
    const adds: string[] = [];
    const updates: string[] = [];
    const removes: string[] = [];
    const skippedAdds: string[] = [];
    const skippedRemoves: string[] = [];
    const cosmetic: CosmeticItem[] = [];
    const updateDetails: UpdateDetail[] = [];
    const tag = (d: DirDiff, rel: string): string => (rel ? `${d.path}/${rel}` : d.path);
    let configOutOfScope = 0;
    for (const d of dirs) {
      totals.adds += d.adds.length;
      totals.updates += d.updates.length;
      totals.removes += d.removes.length;
      totals.unchanged += d.unchanged;
      totals.cosmetic += d.cosmeticCount;
      configOutOfScope += d.configOutOfScope ?? 0;
      adds.push(...d.adds.map((r) => tag(d, r)));
      updates.push(...d.updates.map((r) => tag(d, r)));
      removes.push(...d.removes.map((r) => tag(d, r)));
      skippedAdds.push(...d.skippedAdds.map((r) => tag(d, r)));
      skippedRemoves.push(...d.skippedRemoves.map((r) => tag(d, r)));
      for (const c of d.cosmetic) cosmetic.push({ path: tag(d, c.path), reason: c.reason });
      // updateChanges 存的是条内相对路径，这里补上目录前缀
      for (const rel of d.updates) {
        const det = d.updateChanges?.get(rel);
        if (!det) continue;
        updateDetails.push({ ...det, path: tag(d, rel) });
        totals.removedKeys += det.impact.removedKeys;
        totals.addedKeys += det.impact.addedKeys;
        totals.changedKeys += det.impact.changedKeys;
      }
      // Map 序列化成 {} 会把前端带沟里，别让它出现在响应里
      delete d.updateChanges;
    }
    return {
      configured: this.configured,
      instanceRoot: this.instanceRoot(),
      dirs,
      totals,
      adds,
      updates,
      removes,
      updateDetails,
      skippedAdds,
      skippedRemoves,
      cosmetic,
      configOutOfScope,
    };
  }

  /**
   * 执行同步。
   * 顺序：先全部备份（覆盖/删除前的旧内容），备份不过就整体不动；
   * 中途任何一条失败立即停止，把已经改过的按备份回滚。
   */
  apply(): ApplyResult {
    const plan = this.plan();
    if (!plan.configured) {
      return { ok: false, added: 0, updated: 0, removed: 0, failed: [], message: "没配置服务端实例路径" };
    }
    const backupDir = backupDirOf(this.store.dataDir);
    const sessionDir = path.join(
      backupDir,
      `apply-${new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14)}-${crypto.randomBytes(3).toString("hex")}`
    );
    const failed: Array<{ path: string; error: string }> = [];
    const done: Array<{ dst: string; backup: string | null }> = [];
    let added = 0;
    let updated = 0;
    let removed = 0;

    const backupOne = (dst: string): string | null => {
      if (!fs.existsSync(dst)) return null;
      const rel = crypto.createHash("sha1").update(dst).digest("hex").slice(0, 16);
      const dest = path.join(sessionDir, rel + ".blob");
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.copyFileSync(dst, dest);
      // 留一份元信息，人肉恢复时能对上「这是哪个原文件」
      fs.writeFileSync(
        path.join(sessionDir, rel + ".json"),
        JSON.stringify({ original: dst, size: fs.statSync(dst).size, at: new Date().toISOString() }, null, 2)
      );
      return dest;
    };

    // 阶段一：把要动的东西全部备份，失败就不动任何文件
    const work: Array<{ kind: "add" | "update" | "remove"; src: string; dst: string; rel: string }> = [];
    for (const d of plan.dirs) {
      if (!d.synced) continue;
      const srcAbs = resolveWithin(this.store.repoRoot, d.path);
      if (srcAbs === null) continue;
      const isSingleFile = fs.existsSync(srcAbs) && fs.statSync(srcAbs).isFile();
      const join = (base: string, rel: string) =>
        isSingleFile || !rel ? base : path.join(base, ...rel.split("/"));
      for (const rel of d.adds) work.push({ kind: "add", src: join(srcAbs, rel), dst: join(d.target, rel), rel: `${d.path}/${rel}` });
      for (const rel of d.updates) work.push({ kind: "update", src: join(srcAbs, rel), dst: join(d.target, rel), rel: `${d.path}/${rel}` });
      for (const rel of d.removes) work.push({ kind: "remove", src: join(srcAbs, rel), dst: join(d.target, rel), rel: `${d.path}/${rel}` });
    }
    // 备份只做一次：dst → 备份文件。阶段二直接查这张表，不重复拷。
    const backups = new Map<string, string>();
    try {
      for (const w of work) {
        if (w.kind === "add") continue;
        const bk = backupOne(w.dst);
        if (bk) backups.set(w.dst, bk);
      }
    } catch (e: any) {
      return {
        ok: false,
        added: 0,
        updated: 0,
        removed: 0,
        failed: [{ path: "(备份)", error: String(e?.message ?? e) }],
        message: "备份失败，未做任何改动",
      };
    }

    // 阶段二：动手，出错就回滚
    for (const w of work) {
      try {
        if (w.kind === "remove") {
          if (fs.existsSync(w.dst)) {
            fs.rmSync(w.dst, { force: true });
            removed++;
          }
          done.push({ dst: w.dst, backup: backups.get(w.dst) ?? null });
        } else {
          copyKeepTime(w.src, w.dst);
          if (w.kind === "add") added++;
          else updated++;
          done.push({ dst: w.dst, backup: backups.get(w.dst) ?? null });
        }
      } catch (e: any) {
        failed.push({ path: w.rel, error: String(e?.message ?? e) });
        break; // 一失败就不再往下改，先回滚
      }
    }

    let rolledBack: boolean | undefined;
    if (failed.length) {
      rolledBack = true;
      for (const d of done.reverse()) {
        try {
          if (d.backup) {
            fs.mkdirSync(path.dirname(d.dst), { recursive: true });
            fs.copyFileSync(d.backup, d.dst);
          } else {
            fs.rmSync(d.dst, { force: true });
          }
        } catch {
          rolledBack = false;
        }
      }
      return {
        ok: false,
        added: 0,
        updated: 0,
        removed: 0,
        failed,
        rolledBack,
        message: rolledBack ? "同步失败，已回滚到同步前状态" : "同步失败，且部分文件回滚失败，请检查 mcs-backup",
      };
    }

    // 备份没用到就清掉，别在磁盘上堆垃圾
    try {
      if (fs.existsSync(sessionDir) && done.every((d) => !d.backup)) fs.rmSync(sessionDir, { recursive: true, force: true });
    } catch {}

    return { ok: true, added, updated, removed, failed };
  }

  /**
   * 把服务端实例自有的文件「收进库」（WO-02）。
   *
   * 只接受 plan() 里出现在 skippedRemoves 的路径。这个约束不是形式化的——
   * 它保证「收进库」永远只发生在那些服务端本来就有、且同步流程明确不会碰的文件上，
   * 不会有第二条路径能让实例里的任意文件反向污染权威库。
   *
   * 覆盖已有内容需要 confirm:true：仓库里那份可能是人工维护的，
   * 被实例里的运行时文件悄悄顶掉是不可逆的。
   *
   * @param planOverride 调用方手上那份 plan（管理台预览弹窗算的那份）。
   *   不传就用当前实时 plan。传进来的意义是「用户看到的就是他确认的」：
   *   从看到预览到点按钮之间库可能变过，按实时 plan 判会让用户对不上号。
   */
  adopt(relPaths: string[], confirm: boolean, planOverride?: SyncPlan): AdoptResult {
    const out: AdoptResult = { ok: true, adopted: [], needsConfirm: [], unchanged: [], failed: [] };
    if (!this.configured) {
      out.ok = false;
      out.failed.push({ path: "(实例)", error: "没配置服务端实例路径" });
      return out;
    }
    if (!Array.isArray(relPaths) || relPaths.length === 0) {
      out.ok = false;
      out.failed.push({ path: "(请求)", error: "paths 不能为空" });
      return out;
    }

    // 只信 plan() 算出来的那份清单：用户看得到什么，就能收什么。
    // 源路径也照 plan() 的算法还原（按规则的 target 拼），不要拿 instanceRoot 硬拼——
    // mods/config 可能被单独指到别的目录。
    const plan = planOverride ?? this.plan();
    const adoptable = new Map<string, string>();
    for (const d of plan.dirs) {
      if (!d.synced) continue;
      for (const rel of d.skippedRemoves) {
        adoptable.set(rel ? `${d.path}/${rel}` : d.path, path.join(d.target, ...rel.split("/")));
      }
    }

    for (const raw of relPaths) {
      const rel = normPosix(String(raw ?? ""));
      if (!rel) {
        out.failed.push({ path: String(raw ?? ""), error: "路径非法" });
        continue;
      }
      const srcRaw = adoptable.get(rel);
      if (!srcRaw) {
        out.failed.push({ path: rel, error: "path not adoptable" });
        continue;
      }
      // 两头都卡住：源在实例侧规则目录内、目标在仓库根内
      const src = resolveWithin(path.dirname(srcRaw), path.basename(srcRaw));
      const dst = resolveWithin(this.store.repoRoot, rel);
      if (src === null || dst === null) {
        out.failed.push({ path: rel, error: "路径越界" });
        continue;
      }
      try {
        if (!fs.existsSync(src) || !fs.statSync(src).isFile()) {
          out.failed.push({ path: rel, error: "实例上找不到这个文件" });
          continue;
        }
        if (fs.existsSync(dst)) {
          if (sameFile(src, dst)) {
            out.unchanged.push(rel);
            continue;
          }
          if (!confirm) {
            out.needsConfirm.push(rel);
            continue;
          }
        }
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        copyKeepTime(src, dst);
        out.adopted.push(rel);
      } catch (e: any) {
        out.failed.push({ path: rel, error: String(e?.message ?? e) });
      }
    }
    return out;
  }

  /**
   * 只推一个文件（在线编辑后的「顺手推送」用）。
   *
   * 走整条 plan() 会把别的待改项一起推下去——用户只改了这一个文件，却让别的东西变了，
   * 那是另一类事故。这里只按规则找到这条路径对应的目标位置，单文件比一次、拷一次。
   *
   * 找不到对应规则、或者目标目录没配置，就老实说「没推进去」，不要假装成功。
   */
  pushOne(relPath: string): { ok: boolean; message: string } {
    if (!this.configured) return { ok: false, message: "没配置服务端实例路径，文件只存进了库" };
    const rel = normPosix(relPath);
    if (!rel) return { ok: false, message: "路径非法" };

    // 找覆盖这条路径的规则（最长的那个前缀赢，避免 config 和 config/xxx 同时命中）
    const rule = this.syncableRules()
      .filter((r) => rel === normPosix(r.path) || rel.startsWith(`${normPosix(r.path)}/`))
      .sort((a, b) => normPosix(b.path).length - normPosix(a.path).length)[0];
    if (!rule) return { ok: false, message: "这条路径不在任何一条同步规则里，没有目标位置" };

    const ruleRoot = normPosix(rule.path);
    const inner = rel === ruleRoot ? "" : rel.slice(ruleRoot.length + 1);
    const srcAbs = resolveWithin(this.store.repoRoot, rel);
    const target = this.targetFor(ruleRoot);
    if (srcAbs === null || !fs.existsSync(srcAbs) || !fs.statSync(srcAbs).isFile()) {
      return { ok: false, message: "库里找不到这个文件" };
    }
    if (!target) return { ok: false, message: "这条规则没有对应的实例目录" };

    // 单文件规则（rule.path 本身就是文件）与目录规则分开算目标
    const isSingleFileRule = !inner;
    const dst = isSingleFileRule ? target : path.join(target, ...inner.split("/"));
    if (!fs.existsSync(dst)) {
      // 目标没有这个文件：按「只覆盖、不新增」的口径不该凭空造出来
      if (rule.syncAdds === false) {
        return { ok: false, message: "服务端实例上没有这个文件，按「只覆盖不新增」的口径不会新建" };
      }
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      copyKeepTime(srcAbs, dst);
      return { ok: true, message: "服务端原来没这个文件，已新增一份" };
    }

    if (sameFile(srcAbs, dst)) return { ok: true, message: "服务端那份已经和库里一致，没有改动" };
    // 覆盖前留一份，和服务端同步用同一套备份目录
    const bk = backupDirOf(this.store.dataDir);
    const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
    const dstBk = path.join(bk, `push1-${stamp}`, ...inner.split("/"));
    try {
      fs.mkdirSync(path.dirname(dstBk), { recursive: true });
      fs.copyFileSync(dst, dstBk);
    } catch {
      /* 备份失败就不推：宁可不动，也不要覆盖掉没法恢复的东西 */
      return { ok: false, message: "备份服务端那份旧文件失败，这次没有覆盖" };
    }
    copyKeepTime(srcAbs, dst);
    return {
      ok: true,
      message: rel.toLowerCase().endsWith(".cfg") || rel.toLowerCase().endsWith(".json") ? "已推到服务端，重启实例后生效" : "已推到服务端",
    };
  }

  // ---- MCSManager ----
  private async mcsGet(apiPath: string, timeoutMs = 10000): Promise<any> {
    const m = this.mcs;
    if (!m.baseUrl || !m.apiKey) throw new Error("未配置 MCSManager（mcs.baseUrl / mcs.apiKey）");
    const url = new URL(apiPath, m.baseUrl);
    url.searchParams.set("apikey", m.apiKey); // MCSManager 要求：apikey 必须走 URL 参数
    if (m.daemonId) url.searchParams.set("daemonId", m.daemonId);
    if (m.instanceUuid) url.searchParams.set("uuid", m.instanceUuid);
    const res = await fetch(url, {
      headers: {
        "X-Requested-With": "XMLHttpRequest",
        "Content-Type": "application/json; charset=utf-8",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return { raw: text, status: res.status };
    }
  }

  get panelConfigured(): boolean {
    const m = this.mcs;
    return !!(m.baseUrl && m.apiKey);
  }

  async status(): Promise<{ running: boolean; raw?: any }> {
    if (!this.panelConfigured) return { running: false, raw: { error: "未配置 MCSManager" } };
    try {
      const data = await this.mcsGet("/api/instance");
      // MCSManager 实例状态：0=停止 1=启动中 2=停止中 3=运行中
      const st = data?.data?.status;
      return { running: st === 3 || st === 1, raw: data?.data ?? data };
    } catch (e: any) {
      return { running: false, raw: { error: e.message } };
    }
  }

  /**
   * 下发重启。MCSManager 的 restart 接口只代表「任务入队」，
   * 所以这里再轮询一小会儿确认实例真的回来了，但**不阻塞太久**（最多 ~45 秒）。
   */
  async restart(): Promise<{ ok: boolean; message: string; confirmed?: boolean }> {
    if (!this.panelConfigured) {
      return {
        ok: false,
        message: "未配置 MCSManager 面板（mcs.baseUrl / mcs.apiKey），改了 mod/config 需要手动重启实例",
      };
    }
    try {
      const data = await this.mcsGet("/api/protected_instance/restart", 20000);
      // 成功返回 {status:200,data:true}；失败 data 是个非空中文串，所以只认 status===200
      if (data?.status !== 200) {
        const detail = typeof data?.data === "string" ? data.data : JSON.stringify(data).slice(0, 200);
        return { ok: false, message: `重启失败：${detail}` };
      }
      for (let i = 0; i < 15; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        const st = await this.status();
        if (st.running) return { ok: true, message: "实例已重启并回到运行状态", confirmed: true };
      }
      return { ok: true, message: "已下发重启指令，但 45 秒内没等到实例恢复运行，请到面板确认", confirmed: false };
    } catch (e: any) {
      return { ok: false, message: `重启失败：${e.message}` };
    }
  }
}

/** 极简 glob：只支持 `*`（不跨 `/`）、`**`（跨层级）与结尾后缀，够校验 exclude 用。 */
function simpleGlob(pattern: string, rel: string): boolean {
  const p = pattern.replace(/\\/g, "/");
  let re = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "*") {
      if (p[i + 1] === "*") {
        re += ".*";
        i++;
        if (p[i + 1] === "/") i++;
      } else {
        re += "[^/]*";
      }
    } else if ("\\^$.|?+()[]{}".includes(c)) {
      re += "\\" + c;
    } else {
      re += c;
    }
  }
  try {
    return new RegExp(`^${re}$`).test(rel);
  } catch {
    return false;
  }
}
