import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { AdminConfig, DirRule, PackInfo, resolveWithin, stripBom } from "../config.js";
import type { StrategyOverride } from "./strategy.js";

export type ModType = "both" | "server" | "client";

export interface ModMeta {
  name?: string;
  desc?: string;
  type?: ModType;
  uploadedAt?: string;
}

export interface AgentClient {
  machine: string;
  profile?: string;
  agentVersion: string;
  lastSeen: string;
  /** v0.4：agent 上报的平台（win32 / linux / darwin） */
  platform?: string;
  /** v0.4：agent 认到的整合包名 */
  packName?: string;
}

export interface AdminSettings {
  recycleKeepDays: number;
  recycleKeepBytes: number;
  /** v0.4：版本历史单独配额，避免改回收站设置连带清掉历史 */
  historyKeepDays: number;
  historyKeepBytes: number;
}

export interface RecycleItem {
  id: string;
  path: string;
  kind: "mod" | "file";
  size: number;
  deletedAt: string;
  deletedBy?: string;
  note?: string;
}

export interface HistoryItem {
  id: string;
  path: string;
  version: number;
  size: number;
  savedAt: string;
  savedBy?: string;
  note?: string;
}

const DEFAULT_SETTINGS: AdminSettings = {
  recycleKeepDays: 30,
  recycleKeepBytes: 2 * 1024 * 1024 * 1024,
  historyKeepDays: 30,
  historyKeepBytes: 1024 * 1024 * 1024,
};

/** 客户端上报最多留这么多台，防止未认证端点把 meta.json 写爆。 */
const MAX_CLIENTS = 500;

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * 去掉 mod 文件名里的版本号：`angelica-2.10.4` → `angelica`、`unilib-1.0.0-beta` → `unilib`。
 * 只砍「-数字」及其后所有内容，`journeymap-5.1` 这种靠连字符命名但后段是数字的也能处理。
 */
function stripVersion(name: string): string {
  const cut = name.replace(/[-_ ]\d.*$/, "");
  return cut === name ? name : cut;
}

function newId(): string {
  const t = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  return `${t}-${crypto.randomBytes(4).toString("hex")}`;
}

function atomicWrite(p: string, data: Buffer | string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, p);
}

/** 读 JSON。**剥 BOM**，并且区分「文件不存在」与「文件损坏」：损坏时留一份 .corrupt 备份，别静默清零。 */
function readJson<T>(p: string, fallback: T): T {
  let raw: string;
  try {
    raw = stripBom(fs.readFileSync(p, "utf-8"));
  } catch {
    return fallback;
  }
  if (!raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    const bak = `${p}.corrupt-${Date.now()}`;
    try {
      fs.copyFileSync(p, bak);
      console.warn(`[store] ${p} 解析失败，已备份到 ${bak} 并按默认值继续`);
    } catch {
      /* 备份失败也不拦 */
    }
    return fallback;
  }
}

/** 把文件内容存成 blob（大文件走流式复制，不进内存）。 */
function saveBlob(src: string, dest: string): number {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  fs.copyFileSync(src, tmp);
  fs.renameSync(tmp, dest);
  return fs.statSync(dest).size;
}

/**
 * 管理台的数据仓：mod 元数据 / 设置 / 客户端上报 / 目录规则覆盖 / 整合包信息，
 * 外加回收站与版本历史。全部落在 dataDir 下，不进客户端清单。
 */
export class AdminStore {
  readonly dataDir: string;
  readonly repoRoot: string;
  readonly clientOnlyMods: Set<string>;
  /** 首次启动自动生成的口令（只在这一进程里保留，供 main 打印一次）。 */
  readonly generatedToken: string | null;

  private adminToken: string;
  private lastClientSave = 0;
  private meta: {
    mods: Record<string, ModMeta>;
    clients: AgentClient[];
    settings: AdminSettings;
    strategies: StrategyOverride[];
    /** v0.4：管理台覆盖的整套目录规则；null / 缺省 = 用 config.json 的 dirs */
    dirRules?: DirRule[] | null;
    /** v0.4：整合包元信息 */
    pack?: PackInfo;
    /** WO-09：管理台设过的 config 同步白名单；缺省/null = 没设过 */
    configWhitelist?: string[];
  };

  constructor(
    dataDir: string,
    repoRoot: string,
    clientOnlyMods: string[] = [],
    adminCfg: AdminConfig = {}
  ) {
    this.dataDir = dataDir;
    this.repoRoot = path.resolve(repoRoot);
    this.clientOnlyMods = new Set(clientOnlyMods.map((s) => s.toLowerCase()));
    fs.mkdirSync(path.join(dataDir, "recycle"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "history"), { recursive: true });
    const raw = readJson<any>(path.join(dataDir, "meta.json"), {});
    this.meta = {
      mods: raw.mods ?? {},
      clients: Array.isArray(raw.clients) ? raw.clients.slice(0, MAX_CLIENTS) : [],
      settings: {
        ...DEFAULT_SETTINGS,
        ...(raw.settings ?? {}),
        // config.json 里给的初值只在 meta.json 没存过时生效
        ...(raw.settings?.recycleKeepDays === undefined && adminCfg.recycle_keep_days !== undefined
          ? { recycleKeepDays: adminCfg.recycle_keep_days }
          : {}),
        ...(raw.settings?.recycleKeepBytes === undefined && adminCfg.recycle_keep_bytes !== undefined
          ? { recycleKeepBytes: adminCfg.recycle_keep_bytes }
          : {}),
      },
      strategies: Array.isArray(raw.strategies) ? raw.strategies : [],
      dirRules: Array.isArray(raw.dirRules) ? raw.dirRules : null,
      pack: raw.pack && typeof raw.pack === "object" ? raw.pack : {},
      configWhitelist: Array.isArray(raw.configWhitelist)
        ? raw.configWhitelist.filter((s: unknown) => typeof s === "string")
        : undefined,
    };

    const { token, generated } = this.bootstrapAdminToken(adminCfg);
    this.adminToken = token;
    this.generatedToken = generated ? token : null;
  }

  /**
   * 管理台口令的三条来源，按优先级：
   *   1. 环境变量 MCSYNC_ADMIN_TOKEN（已被 applyEnvOverrides 填进 cfg.admin.token）
   *   2. config.json 的 admin.token
   *   3. admin.token_file（容器/裸机部署推荐）
   * 都没有就**随机生成**一个写进 dataDir/admin.token —— 不再是 "admin" 这种公共口令。
   */
  private bootstrapAdminToken(cfg: AdminConfig): { token: string; generated: boolean } {
    const inline = (cfg.token ?? "").trim();
    if (inline) return { token: inline, generated: false };
    if (cfg.token_file) {
      try {
        const raw = stripBom(fs.readFileSync(cfg.token_file, "utf-8"));
        const first = raw.split(/\r?\n/)[0].trim();
        if (first) return { token: first, generated: false };
      } catch (e: any) {
        if (e?.code !== "ENOENT") throw e;
      }
    }
    const tokenPath = this.adminTokenPath();
    const saved = readJson<{ token?: string }>(tokenPath, {});
    if (saved?.token && String(saved.token).length >= 8) {
      return { token: String(saved.token), generated: false };
    }
    const token = crypto.randomBytes(18).toString("base64url");
    atomicWrite(tokenPath, JSON.stringify({ token, createdAt: nowIso() }, null, 2));
    try {
      fs.chmodSync(tokenPath, 0o600);
    } catch {
      /* Windows 上不生效，无所谓 */
    }
    return { token, generated: true };
  }

  adminTokenPath(): string {
    return path.join(this.dataDir, "admin.token");
  }

  /** 当前口令（管理台改口令用）。 */
  token(): string {
    return this.adminToken;
  }

  setToken(next: string): void {
    this.adminToken = next;
    atomicWrite(this.adminTokenPath(), JSON.stringify({ token: next, createdAt: nowIso() }, null, 2));
  }

  private saveMeta(): void {
    atomicWrite(path.join(this.dataDir, "meta.json"), JSON.stringify(this.meta, null, 2));
  }

  // ---- mod 元数据 ----
  modsMeta(): Record<string, ModMeta> {
    return this.meta.mods;
  }

  modMeta(file: string): ModMeta | undefined {
    return this.meta.mods[file];
  }

  setModMeta(file: string, patch: Partial<ModMeta>): ModMeta {
    const cur = this.meta.mods[file] ?? {};
    const next: ModMeta = { ...cur, ...patch };
    if (next.uploadedAt === undefined && cur.uploadedAt === undefined) next.uploadedAt = nowIso();
    this.meta.mods[file] = next;
    this.saveMeta();
    return next;
  }

  deleteModMeta(file: string): void {
    delete this.meta.mods[file];
    this.saveMeta();
  }

  /** 类型的最终口径：显式设置 > 预置的纯客户端名单 > 默认两边都要。 */
  resolveType(file: string): ModType {
    const explicit = this.meta.mods[file]?.type;
    if (explicit) return explicit;
    // 名单里写的是 mod 名（`angelica`、`unilib`），实际文件名是 `Angelica-2.10.4.jar`，
    // 所以必须剥掉版本号再比，否则名单对真实 mod 一个都命中不了。
    const base = path.posix.basename(file).toLowerCase();
    const noExt = base.replace(/\.[^.]+$/, "");
    for (const cand of [base, noExt, stripVersion(noExt)]) {
      if (cand && this.clientOnlyMods.has(cand)) return "client";
    }
    return "both";
  }

  // ---- 目录规则覆盖（v0.4：可配置性核心）----
  /** 管理台覆盖的整套规则；null = 用 config.json 的 dirs。 */
  dirRules(): DirRule[] | null {
    return this.meta.dirRules ?? null;
  }

  setDirRules(rules: DirRule[] | null): DirRule[] | null {
    this.meta.dirRules = rules;
    this.saveMeta();
    return this.meta.dirRules;
  }

  // ---- config 同步白名单（WO-09）----
  /**
   * 管理台设过的白名单；`null` = 没设过（回落到 config.json / 老行为）。
   * 注意与「设过但是空数组」区分：空数组是显式的「不同步任何 config」。
   */
  configWhitelist(): string[] | null {
    return Array.isArray(this.meta.configWhitelist) ? this.meta.configWhitelist : null;
  }

  /** 传 null 清掉管理台覆盖（回到 config.json / 老行为）。 */
  setConfigWhitelist(list: string[] | null): string[] | null {
    if (list === null) delete this.meta.configWhitelist;
    else this.meta.configWhitelist = [...list];
    this.saveMeta();
    return this.configWhitelist();
  }

  /** 生效的白名单：管理台覆盖 > config.json > 缺省（undefined = 老行为）。 */
  effectiveConfigWhitelist(fromConfig: string[] | undefined): string[] | undefined {
    const own = this.configWhitelist();
    if (own !== null) return own;
    return Array.isArray(fromConfig) ? fromConfig : undefined;
  }

  // ---- 整合包元信息（v0.4）----
  packInfo(): PackInfo {
    return this.meta.pack ?? {};
  }

  setPackInfo(pack: PackInfo): PackInfo {
    this.meta.pack = { ...pack };
    this.saveMeta();
    return this.packInfo();
  }

  // ---- 客户端上报 ----
  clients(): AgentClient[] {
    return this.meta.clients;
  }

  deleteClient(machine: string): boolean {
    const before = this.meta.clients.length;
    this.meta.clients = this.meta.clients.filter((c) => c.machine !== machine);
    if (this.meta.clients.length !== before) {
      this.saveMeta();
      return true;
    }
    return false;
  }

  /**
   * 记录一台客户端。这是**未认证**端点触发的写盘，所以：
   *  - 台数上限 MAX_CLIENTS，满了就淘汰最久没见的；
   *  - 同一个 machine 60 秒内只落盘一次（内存里照常更新），避免被刷爆 meta.json。
   */
  recordClient(info: {
    machine: string;
    agentVersion?: string;
    profile?: string;
    platform?: string;
    packName?: string;
  }): void {
    const machine = String(info.machine ?? "").slice(0, 200).trim();
    if (!machine) return;
    const found = this.meta.clients.find((c) => c.machine === machine);
    if (found) {
      if (info.agentVersion) found.agentVersion = info.agentVersion;
      if (info.profile) found.profile = info.profile;
      if (info.platform) found.platform = info.platform;
      if (info.packName) found.packName = info.packName;
      found.lastSeen = nowIso();
    } else {
      this.meta.clients.push({
        machine,
        profile: info.profile,
        agentVersion: info.agentVersion || "?",
        lastSeen: nowIso(),
        platform: info.platform,
        packName: info.packName,
      });
      if (this.meta.clients.length > MAX_CLIENTS) {
        this.meta.clients.sort((a, b) => (a.lastSeen < b.lastSeen ? -1 : 1));
        this.meta.clients = this.meta.clients.slice(-MAX_CLIENTS);
      }
    }
    const now = Date.now();
    if (now - this.lastClientSave < 60_000 && found) return;
    this.lastClientSave = now;
    this.saveMeta();
  }

  // ---- 策略（哪些目录/文件全服统一、哪些每人一份/按项合并）----
  strategies(): StrategyOverride[] {
    return this.meta.strategies;
  }

  /** 设/改一条策略（按路径唯一）。 */
  setStrategy(override: StrategyOverride): StrategyOverride[] {
    const list = this.meta.strategies.filter((o) => o.path !== override.path);
    list.push(override);
    list.sort((a, b) => (a.path < b.path ? -1 : 1));
    this.meta.strategies = list;
    this.saveMeta();
    return list;
  }

  /** 取消一条策略（回到「全服统一」）。 */
  clearStrategy(relPath: string): { overrides: StrategyOverride[]; removed: StrategyOverride | null } {
    const removed = this.meta.strategies.find((o) => o.path === relPath) ?? null;
    this.meta.strategies = this.meta.strategies.filter((o) => o.path !== relPath);
    this.saveMeta();
    return { overrides: this.meta.strategies, removed };
  }

  // ---- 设置 ----
  settings(): AdminSettings {
    return this.meta.settings;
  }

  setSettings(patch: Partial<AdminSettings>): AdminSettings {
    const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
    if (num(patch.recycleKeepDays)) this.meta.settings.recycleKeepDays = Math.floor(patch.recycleKeepDays);
    if (num(patch.recycleKeepBytes)) this.meta.settings.recycleKeepBytes = Math.floor(patch.recycleKeepBytes);
    if (num(patch.historyKeepDays)) this.meta.settings.historyKeepDays = Math.floor(patch.historyKeepDays);
    if (num(patch.historyKeepBytes)) this.meta.settings.historyKeepBytes = Math.floor(patch.historyKeepBytes);
    this.saveMeta();
    return this.meta.settings;
  }

  // ---- agent 包（服务端也对外发，见公开端点 /agent/version、/agent/latest.jar）----
  agentDir(): string {
    return path.join(this.dataDir, "agent");
  }

  agentMeta(): { version: string; sha256: string; size: number; uploadedAt: string } | null {
    const p = path.join(this.agentDir(), "latest.json");
    if (!fs.existsSync(p)) return null;
    return readJson(p, null as any);
  }

  agentJarPath(): string {
    return path.join(this.agentDir(), "latest.jar");
  }

  setAgent(buf: Buffer, version: string): { version: string; sha256: string; size: number; uploadedAt: string } {
    fs.mkdirSync(this.agentDir(), { recursive: true });
    const meta = {
      version: version || "0.0.0",
      sha256: crypto.createHash("sha256").update(buf).digest("hex"),
      size: buf.length,
      uploadedAt: nowIso(),
    };
    atomicWrite(this.agentJarPath(), buf);
    atomicWrite(path.join(this.agentDir(), "latest.json"), JSON.stringify(meta, null, 2));
    return meta;
  }

  // ---- 回收站 ----
  recycleAdd(relPath: string, buf: Buffer, kind: "mod" | "file", note?: string, by?: string): RecycleItem {
    return this.recycleAddFrom(relPath, { buffer: buf }, kind, note, by);
  }

  /** 从文件直接进回收站（大文件不必先读进内存）。 */
  recycleAddFrom(
    relPath: string,
    src: { buffer?: Buffer; file?: string },
    kind: "mod" | "file",
    note?: string,
    by?: string
  ): RecycleItem {
    const id = newId();
    const blobPath = path.join(this.dataDir, "recycle", `${id}.blob`);
    let size = 0;
    if (src.buffer) {
      atomicWrite(blobPath, src.buffer);
      size = src.buffer.length;
    } else if (src.file) {
      size = saveBlob(src.file, blobPath);
    }
    const item: RecycleItem = {
      id,
      path: relPath,
      kind,
      size,
      deletedAt: nowIso(),
      deletedBy: by,
      note,
    };
    atomicWrite(path.join(this.dataDir, "recycle", `${id}.json`), JSON.stringify(item, null, 2));
    this.recycleEnforce();
    return item;
  }

  recycleList(): RecycleItem[] {
    const dir = path.join(this.dataDir, "recycle");
    return fs
      .readdirSync(dir)
      .filter((n) => n.endsWith(".json"))
      .map((n) => readJson<RecycleItem | null>(path.join(dir, n), null))
      .filter((x): x is RecycleItem => !!x)
      .sort((a, b) => (a.deletedAt < b.deletedAt ? 1 : -1));
  }

  recycleUsedBytes(): number {
    return this.recycleList().reduce((s, i) => s + i.size, 0);
  }

  recycleGet(id: string): { item: RecycleItem; buf: Buffer } | null {
    if (!/^[0-9A-Za-z-]+$/.test(id)) return null;
    const jp = path.join(this.dataDir, "recycle", `${id}.json`);
    const bp = path.join(this.dataDir, "recycle", `${id}.blob`);
    if (!fs.existsSync(jp) || !fs.existsSync(bp)) return null;
    return { item: readJson<RecycleItem>(jp, null as any), buf: fs.readFileSync(bp) };
  }

  recycleRestore(id: string): { path: string } | null {
    const got = this.recycleGet(id);
    if (!got) return null;
    const target = resolveWithin(this.repoRoot, got.item.path);
    if (target === null) return null;
    if (fs.existsSync(target)) {
      // 目标已存在：先把现有的存档，再覆盖（避免丢东西）
      this.historyAddFrom(got.item.path, target, "还原前留档");
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    atomicWrite(target, got.buf);
    this.recyclePurge(id);
    return { path: got.item.path };
  }

  recyclePurge(id: string): boolean {
    if (!/^[0-9A-Za-z-]+$/.test(id)) return false;
    let ok = false;
    for (const ext of [".json", ".blob"]) {
      const p = path.join(this.dataDir, "recycle", `${id}${ext}`);
      if (fs.existsSync(p)) {
        fs.rmSync(p, { force: true });
        ok = true;
      }
    }
    return ok;
  }

  recyclePurgeAll(): number {
    let n = 0;
    for (const item of this.recycleList()) if (this.recyclePurge(item.id)) n++;
    return n;
  }

  /**
   * 按时间 + 按大小清最老的。
   * 铁律：**至少留最新一条**。否则「单个文件比总额上限还大」时会把刚删的那条自己也清掉，
   * 用户点了删除、界面报成功、文件却彻底没了（审计里实测过的数据丢失）。
   */
  recycleEnforce(): number {
    const { recycleKeepDays, recycleKeepBytes } = this.meta.settings;
    const items = this.recycleList().sort((a, b) => (a.deletedAt < b.deletedAt ? -1 : 1));
    let removed = 0;
    const cutoff = recycleKeepDays > 0 ? Date.now() - recycleKeepDays * 86400_000 : null;
    let bytes = items.reduce((s, i) => s + i.size, 0);
    const newestId = items.length ? items[items.length - 1].id : null;
    for (const it of items) {
      if (it.id === newestId) continue; // 最新一条永不自动清理
      const tooOld = cutoff !== null && Date.parse(it.deletedAt) < cutoff;
      const tooBig = recycleKeepBytes > 0 && bytes > recycleKeepBytes;
      if (tooOld || tooBig) {
        if (this.recyclePurge(it.id)) {
          bytes -= it.size;
          removed++;
        }
      }
    }
    return removed;
  }

  // ---- 版本历史 ----
  historyAdd(relPath: string, buf: Buffer, note?: string, by?: string): HistoryItem {
    return this.historyAddFrom(relPath, { buffer: buf }, note, by);
  }

  historyAddFrom(
    relPath: string,
    src: { buffer?: Buffer; file?: string } | string,
    note?: string,
    by?: string
  ): HistoryItem {
    const version = this.historyList(relPath).length + 1;
    const id = newId();
    const blobPath = path.join(this.dataDir, "history", `${id}.blob`);
    let size = 0;
    if (typeof src === "string") size = saveBlob(src, blobPath);
    else if (src.buffer) {
      atomicWrite(blobPath, src.buffer);
      size = src.buffer.length;
    } else if (src.file) size = saveBlob(src.file, blobPath);
    const item: HistoryItem = { id, path: relPath, version, size, savedAt: nowIso(), savedBy: by, note };
    atomicWrite(path.join(this.dataDir, "history", `${id}.json`), JSON.stringify(item, null, 2));
    this.historyEnforce();
    return item;
  }

  private allHistory(): HistoryItem[] {
    const dir = path.join(this.dataDir, "history");
    return fs
      .readdirSync(dir)
      .filter((n) => n.endsWith(".json"))
      .map((n) => readJson<HistoryItem | null>(path.join(dir, n), null))
      .filter((x): x is HistoryItem => !!x);
  }

  historyList(relPath: string): HistoryItem[] {
    return this.allHistory()
      .filter((h) => h.path === relPath)
      .sort((a, b) => b.version - a.version);
  }

  /**
   * 最近几次改动：按分钟聚合，同一分钟内写入的多个文件算一次。
   * 给总览页用，取不到时返回空数组，不抛。
   */
  recentHistory(limit = 3): { at: string; summary: string; files: number }[] {
    let items: HistoryItem[] = [];
    try {
      items = this.allHistory().slice().sort((a, b) => (a.savedAt < b.savedAt ? 1 : -1));
    } catch {
      return [];
    }
    const buckets = new Map<string, { at: string; paths: Set<string> }>();
    for (const it of items) {
      const minute = String(it.savedAt).slice(0, 16);
      const b = buckets.get(minute);
      if (b) b.paths.add(it.path);
      else buckets.set(minute, { at: it.savedAt, paths: new Set([it.path]) });
    }
    return [...buckets.values()]
      .sort((a, b) => (a.at < b.at ? 1 : -1))
      .slice(0, limit)
      .map((b) => {
        const paths = [...b.paths];
        const head = paths
          .slice(0, 3)
          .map((p) => p.split("/").pop() ?? p)
          .join("、");
        return {
          at: b.at,
          summary: paths.length > 3 ? `${head} 等 ${paths.length} 个文件` : head,
          files: paths.length,
        };
      });
  }

  /** 一次扫描出「每个路径有几版历史」，给列表页用（别在循环里逐个查）。 */
  historyCountMap(): Map<string, number> {
    const m = new Map<string, number>();
    for (const h of this.allHistory()) m.set(h.path, (m.get(h.path) ?? 0) + 1);
    return m;
  }

  historyGet(id: string): { item: HistoryItem; buf: Buffer } | null {
    if (!/^[0-9A-Za-z-]+$/.test(id)) return null;
    const jp = path.join(this.dataDir, "history", `${id}.json`);
    const bp = path.join(this.dataDir, "history", `${id}.blob`);
    if (!fs.existsSync(jp) || !fs.existsSync(bp)) return null;
    return { item: readJson<HistoryItem>(jp, null as any), buf: fs.readFileSync(bp) };
  }

  historyRestore(id: string): { path: string } | null {
    const got = this.historyGet(id);
    if (!got) return null;
    const target = resolveWithin(this.repoRoot, got.item.path);
    if (target === null) return null;
    if (fs.existsSync(target)) this.historyAddFrom(got.item.path, target, "还原前留档");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    atomicWrite(target, got.buf);
    return { path: got.item.path };
  }

  /** 版本历史自己的配额（不再跟回收站共用），且至少留最新一条。 */
  historyEnforce(): number {
    const { historyKeepDays, historyKeepBytes } = this.meta.settings;
    const items = this.allHistory().sort((a, b) => (a.savedAt < b.savedAt ? -1 : 1));
    const cutoff = historyKeepDays > 0 ? Date.now() - historyKeepDays * 86400_000 : null;
    let bytes = items.reduce((s, i) => s + i.size, 0);
    let removed = 0;
    const newestId = items.length ? items[items.length - 1].id : null;
    for (const it of items) {
      if (it.id === newestId) continue;
      const tooOld = cutoff !== null && Date.parse(it.savedAt) < cutoff;
      const tooBig = historyKeepBytes > 0 && bytes > historyKeepBytes;
      if (tooOld || tooBig) {
        for (const ext of [".json", ".blob"]) {
          fs.rmSync(path.join(this.dataDir, "history", `${it.id}${ext}`), { force: true });
        }
        bytes -= it.size;
        removed++;
      }
    }
    return removed;
  }

  // ---- 仓库文件操作（改前留档）----
  /** 写仓库文件；若已存在则先把旧内容存进历史（走流式复制，大文件不进内存）。 */
  writeRepoFile(relPath: string, buf: Buffer, note?: string, by?: string): { history: HistoryItem | null } {
    const target = resolveWithin(this.repoRoot, relPath);
    if (target === null) throw new Error("unsafe-path");
    let history: HistoryItem | null = null;
    if (fs.existsSync(target) && fs.statSync(target).isFile()) {
      history = this.historyAddFrom(relPath, target, note ?? "覆盖前留档", by);
    }
    atomicWrite(target, buf);
    return { history };
  }

  /** 删仓库文件 → 进回收站。 */
  deleteRepoFile(
    relPath: string,
    kind: "mod" | "file",
    note?: string,
    by?: string
  ): RecycleItem | null {
    const target = resolveWithin(this.repoRoot, relPath);
    if (target === null) throw new Error("unsafe-path");
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return null;
    const item = this.recycleAddFrom(relPath, { file: target }, kind, note, by);
    fs.rmSync(target, { force: true });
    return item;
  }
}
