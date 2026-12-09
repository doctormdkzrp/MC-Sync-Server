import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { minimatch } from "minimatch";

import {
  DEFAULT_PROFILE,
  DEFAULT_SNAPSHOT_KEEP,
  MAX_SUBMIT_UNCOMPRESSED,
  PROFILES_DIR,
  PROTOCOL,
  SERVER_VERSION,
  ServerConfig,
  DirRule,
  PackInfo,
  lineUnionRepoPath,
  normPosix,
  normalizeRel,
  resolveToken,
  resolveWithin,
  stripBom,
  validateRel,
} from "./config.js";

export interface ManifestFile {
  path: string;
  dir: string;
  localPath: string;
  size: number;
  sha256: string;
  tier: string;
  owner: string;
  linePrefix?: string;
  keyStyle?: "prefix" | "option";
}

export interface Manifest {
  protocol: number;
  version: number;
  profile: string;
  generated: string;
  dirs: Array<Record<string, unknown>>;
  files: ManifestFile[];
  /** v0.4：整合包元信息，纯展示用，agent 忽略也不影响。 */
  pack?: PackInfo;
  /** v0.4：服务端版本，便于 agent 判断是否该自更新。 */
  serverVersion?: string;
  /**
   * WO-09：config 同步白名单（相对 config 目录）。**字段不存在 = 老行为**
   * （config 整目录照旧）；存在（含空数组）时客户端只处理命中的文件。
   */
  configWhitelist?: string[];
}

interface UnionRule {
  entry: DirRule;
  relDir: string;
  repoRel: string;
}

export interface SubmitResult {
  ok: boolean;
  version: number;
  profile: string;
  accepted: string[];
  rejected: Array<{ path: string; reason: string }>;
  keyLines: number;
}

function utcNowStr(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function fileSha256(p: string): string {
  const h = crypto.createHash("sha256");
  const fd = fs.openSync(p, "r");
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let n: number;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest("hex");
}

function isExcluded(relPosix: string, patterns: string[] | undefined): boolean {
  for (const p of patterns ?? []) {
    if (minimatch(relPosix, p)) return true;
  }
  return false;
}

/**
 * 取按键行的键名；不是按键行返回 null。
 * - style=prefix（Minecraft options.txt）：行以 prefix 开头，键名 = 第一个 `:` 或 `=` 之前那段。
 * - style=option（Forge 的 `B:名=值`）：行以 prefix 开头，键名 = 第一个 `=` 之前那段（没有 `=` 才退回 `:` 之前）。
 *   prefix 为空表示不限制行首。
 */
function keyOf(line: string, prefix: string, style: "prefix" | "option" = "prefix"): string | null {
  // Forge 的 cfg 里选项是缩进的（`    B:名=值`），取键前先去掉行首空白；两端规则必须一致。
  const t = line.replace(/^[\s\uFEFF\xA0]+/, "");
  if (prefix && !t.startsWith(prefix)) return null;
  const colon = t.indexOf(":");
  const equals = t.indexOf("=");
  let cut: number;
  if (style === "option") {
    cut = equals >= 0 ? equals : colon;
  } else {
    if (colon < 0) cut = equals;
    else if (equals < 0) cut = colon;
    else cut = Math.min(colon, equals);
  }
  if (cut <= 0 || cut <= prefix.length - 1) return null;
  return t.slice(0, cut);
}

/** 原子写文件：先写 tmp 再 rename，避免 `v5` 覆盖到一半被 `/f/` 读到半截。 */
export function atomicWriteFile(p: string, data: Buffer | string): void {
  const parent = path.dirname(path.resolve(p));
  if (parent) fs.mkdirSync(parent, { recursive: true });
  const tmp = `${p}.tmp-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, typeof data === "string" ? Buffer.from(data, "utf-8") : data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, p);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw e;
  }
}

function atomicWriteJson(p: string, obj: unknown): void {
  atomicWriteFile(p, JSON.stringify(obj, null, 2));
}

/** 启动时发现「库被外部改动」的记录，/api/system 会把它给前端弹提示。 */
export interface DriftWarning {
  /** 发现漂移的时间（ISO 8601） */
  detectedAt: string;
  /** 给人看的一句话 */
  note: string;
}

export class SyncCore {
  readonly cfg: ServerConfig;
  readonly repoRoot: string;
  /** 生效的目录规则（= config.json 的 dirs，或管理台覆盖后的整套规则）。 */
  dirs: DirRule[];
  readonly stateFile: string;
  readonly snapshotDir: string;
  readonly snapshotKeep: number;
  readonly token: string;

  version: number;
  /** 当前仓库内容指纹（启动时算一次，之后每次 bumpVersion 重算） */
  fingerprintHash = "";
  /** 上面那个指纹是什么时候算的 */
  fingerprintAt = "";
  /** 非空 = 本次启动发现库被外部改过、版本号已自动 +1 */
  driftWarning: DriftWarning | null = null;
  private manifests = new Map<string, Manifest>();
  private manifestPaths = new Map<string, Set<string>>();
  private allPaths = new Set<string>();
  private pack: PackInfo = {};
  /** WO-09：当前生效的 config 白名单（`undefined` = 没配置，老行为）。 */
  private whitelist: string[] | undefined;

  constructor(cfg: ServerConfig) {
    this.cfg = cfg;
    this.repoRoot = path.resolve(cfg.repo_root);
    this.dirs = cfg.dirs ?? [];
    this.stateFile = cfg.state_file ?? path.join(this.repoRoot, "state.json");
    this.snapshotDir = cfg.snapshot_dir ?? path.join(path.dirname(this.repoRoot), "snapshots");
    const keep = Number(cfg.snapshot_keep ?? DEFAULT_SNAPSHOT_KEEP);
    this.snapshotKeep = Number.isFinite(keep) ? Math.max(1, keep) : DEFAULT_SNAPSHOT_KEEP;
    this.token = resolveToken(cfg);
    this.pack = cfg.pack ?? {};
    // WO-09：配置文件里的白名单先打底，管理台（meta.json）的值由 buildApp 覆盖。
    this.whitelist = Array.isArray(cfg.configWhitelist) ? [...cfg.configWhitelist] : undefined;

    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    fs.mkdirSync(this.snapshotDir, { recursive: true });
    this.version = this.loadVersion();
    this.startupFingerprintCheck();
  }

  // ---- 状态 / 发号 ----
  /**
   * 读版本号。state.json 丢了 / 坏了不能直接回到 1——
   * 那会让 pruneSnapshots 把「刚写的新快照」当成最老的一份删掉（审计里实测过的数据丢失）。
   * 所以兜底顺序：state.json → 快照文件名里的最大版本号 → 1。
   */
  private loadVersion(): number {
    let fromState = 0;
    try {
      const raw = stripBom(fs.readFileSync(this.stateFile, "utf-8"));
      const state = JSON.parse(raw);
      const v = Number(state?.version ?? 0);
      if (Number.isFinite(v) && v >= 1) fromState = Math.floor(v);
    } catch {
      /* 落到快照兜底 */
    }
    let fromSnapshots = 0;
    try {
      for (const name of fs.readdirSync(this.snapshotDir)) {
        const m = name.match(/^v(\d+)-.*\.tar\.gz$/);
        if (!m) continue;
        const v = Number(m[1]);
        if (Number.isFinite(v) && v > fromSnapshots) fromSnapshots = Math.floor(v);
      }
    } catch {
      /* 快照目录都没有就只能是 1 */
    }
    const version = Math.max(1, fromState, fromSnapshots);
    if (fromState < fromSnapshots) {
      // state 落后于快照：直接把 state 抬到快照水位，避免下次再回落
      const warn = `[state] state.json 版本 ${fromState || "缺失"} 落后于快照 ${fromSnapshots}，已抬升`;
      console.warn(warn);
      atomicWriteJson(this.stateFile, { version, generated: utcNowStr(), repaired: true });
    }
    return version;
  }

  private writeState(): void {
    atomicWriteJson(this.stateFile, {
      version: this.version,
      generated: utcNowStr(),
      fingerprint: this.fingerprintHash,
      fingerprintAt: this.fingerprintAt,
    });
  }

  // ---- 内容指纹 / 版本号自动前进（WO-03）----
  /**
   * 算一份仓库内容指纹：遍历生效规则覆盖的仓库路径，按每条规则的
   * topLevelOnly / exclude 语义收集条目，条目串是「相对路径:size:mtimeMs」，
   * 排序后整体 sha256。
   *
   * 只算元数据（不读文件内容）：1.7 万文件要毫秒级完成，
   * 而 mtime+size 的组合已经足够灵敏——内容变了 size 或 mtime 必然变，
   * 真正要防的是「改了库但版本号没动」，不是防篡改。
   */
  private fingerprint(): string {
    const t0 = Date.now();
    const items: string[] = [];
    for (const entry of this.dirs) {
      const relDir = normPosix(entry.path);
      if (!relDir) continue;
      const excludes = entry.exclude ?? [];
      // 指纹按规则自身覆盖的仓库位置算（perAccount 规则只看服务端共享的那份路径，
      // profiles/ 下每人一份的内容不进指纹——那是客户端数据，不是「库」）。
      if (entry.perAccount || (entry.mode ?? "").toLowerCase() === "line-union") continue;
      const absPath = this.absRepoPath(relDir);
      if (!fs.existsSync(absPath)) continue;
      let st: fs.Stats;
      try {
        st = fs.statSync(absPath);
      } catch {
        continue;
      }
      if (st.isFile()) {
        items.push(`${relDir}:${st.size}:${Math.floor(st.mtimeMs)}`);
        continue;
      }
      if (entry.topLevelOnly === true) {
        // 只比顶层：不递归，只记顶层文件
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(absPath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const de of entries) {
          if (!de.isFile()) continue;
          if (de.name.startsWith(".")) continue;
          const full = path.join(absPath, de.name);
          try {
            const fst = fs.statSync(full);
            items.push(`${relDir}/${de.name}:${fst.size}:${Math.floor(fst.mtimeMs)}`);
          } catch {}
        }
        continue;
      }
      for (const rel of walkFiles(absPath)) {
        const relPosix = `${relDir}/${rel}`;
        if (isExcluded(relPosix, excludes)) continue;
        try {
          const fst = fs.statSync(path.join(absPath, ...rel.split("/")));
          items.push(`${relPosix}:${fst.size}:${Math.floor(fst.mtimeMs)}`);
        } catch {}
      }
    }
    items.sort();
    const hash = crypto.createHash("sha256").update(items.join("\n"), "utf-8").digest("hex");
    const cost = Date.now() - t0;
    this.fingerprintHash = hash;
    this.fingerprintAt = utcNowStr();
    console.log(`[fingerprint] cost ${cost}ms / ${items.length} files`);
    return hash;
  }

  /**
   * 版本号 +1 的唯一出口。所有改库的地方都必须走这里，
   * 否则「版本号没变」会让客户端以为没更新（2026-11-25 靠手工改 state.json 才救回来）。
   *
   * 发完号必须把清单缓存一起清掉：清单是按档案缓存的，只发号不失效，
   * 客户端拿到的还是旧清单 —— 管理台显示「成功（版本 6）」而 /manifest 还停在 5，
   * 新文件永远下发不出去（WO-05 实测：收进库之后立刻取清单，版本号还是旧的、
   * files 里也没有刚收的文件）。
   */
  bumpVersion(reason: string): void {
    this.version += 1;
    console.log(`[version] -> ${this.version} (${reason})`);
    this.fingerprint();
    this.writeState();
    this.invalidateManifest();
  }

  /**
   * 启动自检：库里内容指纹和 state.json 记的对不上，说明有人在服务停止时改过库
   * （直接拷文件、git checkout、手工编辑都算）。
   * 这时候必须自动 +1，否则客户端只看版本号会一直拿到旧清单。
   *  - state 里没有 fingerprint（老文件）→ 只写基线，不发号；
   *  - 指纹一致 → 什么都不做。
   */
  private startupFingerprintCheck(): void {
    let stored = "";
    let storedAt = "";
    try {
      const raw = stripBom(fs.readFileSync(this.stateFile, "utf-8"));
      const state = JSON.parse(raw);
      if (typeof state?.fingerprint === "string") stored = state.fingerprint;
      if (typeof state?.fingerprintAt === "string") storedAt = state.fingerprintAt;
    } catch {
      /* 没有 state 就当没有基线 */
    }

    if (!stored) {
      this.fingerprint();
      this.writeState();
      return;
    }

    const now = this.fingerprint();
    if (now === stored) return;

    this.bumpVersion("drift");
    this.driftWarning = {
      detectedAt: this.fingerprintAt,
      note: `库被外部改动，版本已自动 +1（上次基线 ${storedAt || "未知"}）`,
    };
    console.warn(`[drift] 库内容与 state.json 记录不一致，版本已自动抬到 ${this.version}`);
  }

  // ---- 整合包元信息（v0.4）----
  packInfo(): PackInfo {
    return { ...this.pack };
  }

  setPackInfo(pack: PackInfo): PackInfo {
    this.pack = { ...pack };
    this.invalidateManifest();
    return this.packInfo();
  }

  // ---- config 同步白名单（WO-09）----
  /**
   * 当前生效的白名单：`undefined` = 没配置（老行为，config 整目录照旧）。
   * 每次取都读一遍 cfg，管理台 PUT 之后改 `cfg.configWhitelist` 即可立刻生效。
   */
  configWhitelist(): string[] | undefined {
    return this.whitelist;
  }
  /** 管理台改了白名单：只清清单缓存（白名单随清单下发，不需要发版本号）。 */
  setConfigWhitelist(list: string[] | undefined): string[] | undefined {
    this.whitelist = Array.isArray(list) ? [...list] : undefined;
    this.invalidateManifest();
    return this.configWhitelist();
  }

  // ---- 规则 -> 仓库路径 ----
  private ruleRepoPath(entry: DirRule, profile: string): string {
    const relDir = normPosix(entry.path);
    if (!entry.perAccount) return relDir;
    if (entry.mode === "line-union") return lineUnionRepoPath(relDir, profile);
    return `${PROFILES_DIR}/${profile}/${relDir}`;
  }

  /** 管理台改了同步规则后换一套规则：清单缓存作废，下次请求重建。 */
  setDirs(dirs: DirRule[]): void {
    this.dirs = dirs ?? [];
    this.invalidateManifest();
  }

  private absRepoPath(repoRel: string): string {
    return repoRel ? path.join(this.repoRoot, ...repoRel.split("/")) : this.repoRoot;
  }

  private unionRules(profile: string): UnionRule[] {
    const out: UnionRule[] = [];
    for (const entry of this.dirs) {
      const relDir = normPosix(entry.path);
      if (!relDir) continue;
      if ((entry.tier ?? "").toLowerCase() !== "union") continue;
      if ((entry.owner ?? "").toLowerCase() === "server") continue;
      out.push({ entry, relDir, repoRel: this.ruleRepoPath(entry, profile) });
    }
    return out;
  }

  // ---- 清单 ----
  getManifest(profile: string = DEFAULT_PROFILE, force = false): Manifest {
    if (force || !this.manifests.has(profile)) {
      const manifest = this.buildManifest(profile);
      this.manifests.set(profile, manifest);
      const paths = new Set(manifest.files.map((f) => f.path));
      this.manifestPaths.set(profile, paths);
      for (const p of paths) this.allPaths.add(p);
    }
    return this.manifests.get(profile)!;
  }

  manifestPathSet(profile: string = DEFAULT_PROFILE): Set<string> {
    if (!this.manifests.has(profile)) this.getManifest(profile);
    return this.manifestPaths.get(profile) ?? new Set();
  }

  /** 所有档案的并集：`/f/` 的兜底白名单。指定 profile 时请用 manifestPathSet。 */
  anyManifestPaths(): Set<string> {
    if (this.manifests.size === 0) this.getManifest(DEFAULT_PROFILE);
    return new Set(this.allPaths);
  }

  invalidateManifest(): void {
    this.manifests.clear();
    this.manifestPaths.clear();
    this.allPaths.clear();
  }

  private buildManifest(profile: string): Manifest {
    const dirsOut: Array<Record<string, unknown>> = [];
    const filesOut: ManifestFile[] = [];

    for (const entry of this.dirs) {
      const relDir = normPosix(entry.path);
      if (!relDir) continue;
      const mode = (entry.mode ?? "mirror").toLowerCase();
      const repoRel = this.ruleRepoPath(entry, profile);
      const absPath = this.absRepoPath(repoRel);

      const dirOut: Record<string, unknown> = {
        path: relDir,
        repoPath: repoRel,
        localPath: relDir,
        tier: entry.tier ?? "authoritative",
        owner: entry.owner ?? "both",
        mode: entry.mode ?? "mirror",
      };
      if (entry.perAccount) dirOut.perAccount = true;
      if (entry.linePrefix !== undefined) dirOut.linePrefix = entry.linePrefix;
      if (entry.keyStyle !== undefined) dirOut.keyStyle = entry.keyStyle;

      if (mode === "line-union") {
        dirsOut.push(dirOut);
        if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
          filesOut.push(
            this.fileEntry(
              repoRel,
              relDir,
              absPath,
              entry,
              relDir,
              entry.linePrefix ?? "",
              entry.keyStyle
            )
          );
        }
        continue;
      }

      const isUnion = (entry.tier ?? "").toLowerCase() === "union";
      if (!fs.existsSync(absPath)) {
        if (!isUnion) continue;
        dirsOut.push(dirOut);
        continue;
      }

      dirsOut.push(dirOut);

      // 单文件级别的 union（把某个配置文件设成「每人一份」）：规则路径就是文件本身。
      if (fs.statSync(absPath).isFile()) {
        if (isUnion) filesOut.push(this.fileEntry(repoRel, relDir, absPath, entry, relDir));
        continue;
      }

      const excludes = entry.exclude ?? [];
      for (const rel of walkFiles(absPath)) {
        const full = path.join(absPath, rel);
        const repoAbs = path.join(this.repoRoot, ...repoRel.split("/"), ...rel.split("/"));
        const relPosix = path.relative(this.repoRoot, repoAbs).split(path.sep).join("/");
        if (isExcluded(relPosix, excludes)) continue;
        let local = relPosix;
        if (repoRel !== relDir && relPosix.startsWith(repoRel)) {
          local = relDir + relPosix.slice(repoRel.length);
        }
        filesOut.push(this.fileEntry(relPosix, relDir, full, entry, local));
      }
    }

    filesOut.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const manifest: Manifest = {
      protocol: PROTOCOL,
      version: this.version,
      profile,
      generated: utcNowStr(),
      dirs: dirsOut,
      files: filesOut,
      serverVersion: SERVER_VERSION,
    };
    if (this.pack && Object.keys(this.pack).length) manifest.pack = { ...this.pack };
    // 白名单只在配置过时下发：字段缺失 = 老客户端/老服务端都按「整目录照旧」处理。
    const whitelist = this.configWhitelist();
    if (whitelist !== undefined) manifest.configWhitelist = [...whitelist];
    return manifest;
  }

  private fileEntry(
    rel: string,
    relDir: string,
    full: string,
    entry: DirRule,
    localPath: string,
    linePrefix?: string,
    keyStyle?: "prefix" | "option"
  ): ManifestFile {
    const out: ManifestFile = {
      path: rel,
      dir: relDir,
      localPath: localPath || rel,
      size: fs.statSync(full).size,
      sha256: fileSha256(full),
      tier: entry.tier ?? "authoritative",
      owner: entry.owner ?? "both",
    };
    if (linePrefix) out.linePrefix = linePrefix;
    if (keyStyle) out.keyStyle = keyStyle;
    return out;
  }

  // ---- 上交 ----
  private mapSubmitMember(
    rel: string,
    profile: string
  ): { kind: string; dest: string | null; entry: DirRule | null } {
    const norm = normalizeRel(rel);
    for (const { entry, relDir, repoRel } of this.unionRules(profile)) {
      if ((entry.mode ?? "").toLowerCase() === "line-union") {
        if (norm === relDir) return { kind: "keyline", dest: repoRel, entry };
        continue;
      }
      if (norm === relDir || norm.startsWith(relDir + "/")) {
        const tail = norm.slice(relDir.length).replace(/^\//, "");
        const dest = tail ? repoRel + "/" + tail : repoRel;
        return { kind: "file", dest, entry };
      }
    }
    return { kind: "not-union-tier", dest: null, entry: null };
  }

  /**
   * 把上交的键行合并进服务端那份。
   * 返回 changed=false 表示合并后内容与原来完全一样（那就不该消耗版本号）。
   */
  private static mergeKeyLines(
    existingPath: string,
    payload: Buffer,
    prefix: string,
    style: "prefix" | "option" = "prefix"
  ): { lines: number; changed: boolean } {
    const order: string[] = [];
    const current = new Map<string, string>();
    let before = "";
    if (fs.existsSync(existingPath)) {
      try {
        before = stripBom(fs.readFileSync(existingPath, "utf-8"));
        for (const raw of before.split(/\r?\n/)) {
          const line = raw.replace(/\r$/, "");
          const key = keyOf(line, prefix, style);
          if (key === null) continue;
          if (!current.has(key)) order.push(key);
          current.set(key, line);
        }
      } catch {
        return { lines: 0, changed: false };
      }
    }
    for (const raw of payload.toString("utf-8").split(/\r?\n/)) {
      const line = raw.replace(/\r$/, "").trim();
      const key = keyOf(line, prefix, style);
      if (key === null) continue;
      if (!current.has(key)) order.push(key);
      current.set(key, line);
    }
    if (order.length === 0) return { lines: 0, changed: false };
    const text = order.map((k) => current.get(k)!).join("\n") + "\n";
    if (text === before) return { lines: order.length, changed: false };
    atomicWriteFile(existingPath, text);
    return { lines: order.length, changed: true };
  }

  submit(body: Buffer, profile: string = DEFAULT_PROFILE): SubmitResult {
    const accepted: string[] = [];
    const rejected: Array<{ path: string; reason: string }> = [];
    let keyLines = 0;

    const members = readTarGzSync(body);
    for (const m of members) {
      if (m.isDir) continue;
      const rel = m.name.replace(/\\/g, "/");
      const reason = validateRel(normalizeRel(rel));
      if (reason !== null) {
        rejected.push({ path: m.name, reason });
        continue;
      }
      if (!m.isFile) {
        rejected.push({ path: m.name, reason: "not-a-file" });
        continue;
      }
      const { kind, dest, entry } = this.mapSubmitMember(rel, profile);
      if (kind !== "file" && kind !== "keyline") {
        rejected.push({ path: m.name, reason: kind });
        continue;
      }
      const target = resolveWithin(this.repoRoot, dest!);
      if (target === null) {
        rejected.push({ path: m.name, reason: "unsafe-path" });
        continue;
      }
      if (kind === "keyline") {
        const { lines, changed } = SyncCore.mergeKeyLines(
          target,
          m.buffer,
          entry!.linePrefix ?? "key_",
          entry!.keyStyle ?? "prefix"
        );
        keyLines += lines;
        if (!changed) rejected.push({ path: m.name, reason: "no-key-lines" });
        else accepted.push(rel);
        continue;
      }
      atomicWriteFile(target, m.buffer);
      accepted.push(rel);
    }

    // 一条都没收下就不发号、不写快照：空提交不该消耗版本号与磁盘。
    if (accepted.length === 0) {
      return {
        ok: true,
        version: this.version,
        profile,
        accepted,
        rejected,
        keyLines,
      };
    }

    this.bumpVersion("submit");
    const stamp = new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15) + "Z";
    const base = `v${this.version}-${stamp}`;
    const snapshotPath = path.join(this.snapshotDir, `${base}.tar.gz`);

    // 清单缓存已由 bumpVersion 清掉，这里直接重建。
    const newManifest = this.getManifest(profile);

    atomicWriteFile(snapshotPath, body);
    atomicWriteJson(path.join(this.snapshotDir, `${base}.manifest.json`), newManifest);
    this.pruneSnapshots();

    return {
      ok: true,
      version: this.version,
      profile,
      accepted,
      rejected,
      keyLines,
    };
  }

  /**
   * 清快照。两条铁律：
   *  - 永远保留最新的一份（哪怕 keep=1），否则刚写的快照会被自己删掉；
   *  - 按版本号降序保留，文件名里的版本号可能因为 state.json 重建而重复。
   */
  private pruneSnapshots(): void {
    const keep = Math.max(1, this.snapshotKeep);
    const snapshots = fs
      .readdirSync(this.snapshotDir)
      .filter((n) => /^v\d+-.*\.tar\.gz$/.test(n))
      .map((n) => {
        const m = n.match(/^v(\d+)-/);
        return { name: n, version: m ? Number(m[1]) : 0 };
      })
      // 新的在前
      .sort((a, b) => b.version - a.version || (a.name < b.name ? 1 : -1));
    for (const s of snapshots.slice(keep)) {
      const p = path.join(this.snapshotDir, s.name);
      try {
        fs.rmSync(p);
      } catch {}
      const manifestPath = p.slice(0, -".tar.gz".length) + ".manifest.json";
      if (fs.existsSync(manifestPath)) {
        try {
          fs.rmSync(manifestPath);
        } catch {}
      }
    }
  }
}

/** 递归列出目录下所有文件的相对路径（POSIX，跳过隐藏目录与隐藏文件）。 */
function walkFiles(absDir: string): string[] {
  const out: string[] = [];
  const stack: string[] = [""];
  while (stack.length) {
    const rel = stack.pop()!;
    const dir = rel ? path.join(absDir, rel) : absDir;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const de of entries) {
      if (de.name.startsWith(".")) continue;
      const childRel = rel ? `${rel}/${de.name}` : de.name;
      if (de.isDirectory()) stack.push(childRel);
      else if (de.isFile()) out.push(childRel);
    }
  }
  return out;
}

interface TarMember {
  name: string;
  isDir: boolean;
  isFile: boolean;
  buffer: Buffer;
}

/**
 * 同步解析 tar.gz（body 已在内存里），只依赖 zlib + 手工 ustar 头解析。
 * 兼容 Java 端 TarGzWriter 的输出（ustar、typeflag '0'、长名走 prefix+name 拆分）。
 *
 * 安全要点：
 *  - gunzipSync 必须带 maxOutputLength，否则 200 MB 全零压成 200 KB，一个请求就能把内存打满；
 *  - 头部 size 字段解析失败或越界一律当损坏处理，不能让后续块错位；
 *  - 不校验 checksum 也无所谓（我们只读 data 段，不当可执行内容），但越界必须拒。
 */
function readTarGzSync(body: Buffer, limit: number = MAX_SUBMIT_UNCOMPRESSED): TarMember[] {
  let tarBytes: Buffer;
  try {
    tarBytes = zlib.gunzipSync(body, { maxOutputLength: limit });
  } catch (e: any) {
    if (e?.code === "ERR_BUFFER_TOO_LARGE" || e?.code === "ERR_OUT_OF_RANGE") {
      throw Object.assign(new Error("submit 解压后过大，已拒绝"), {
        code: "payload-too-large",
      });
    }
    throw Object.assign(new Error("无法解析 tar.gz：" + (e?.message ?? String(e))), {
      code: "bad-archive",
    });
  }
  const members: TarMember[] = [];
  const cstr = (b: Buffer): string => {
    const i = b.indexOf(0);
    return b.toString("utf-8", 0, i < 0 ? b.length : i);
  };
  const BLOCK = 512;
  for (let offset = 0; offset + BLOCK <= tarBytes.length; ) {
    const header = tarBytes.subarray(offset, offset + BLOCK);
    if (header.every((b) => b === 0)) break; // 结束块
    const name = cstr(header.subarray(0, 100));
    const prefix = cstr(header.subarray(345, 500));
    const fullName = prefix ? `${prefix}/${name}` : name;
    const sizeRaw = cstr(header.subarray(124, 136)).trim();
    const size = sizeRaw ? parseInt(sizeRaw, 8) : 0;
    if (!Number.isFinite(size) || size < 0) {
      throw Object.assign(new Error(`tar 头 size 字段非法：${sizeRaw}`), { code: "bad-archive" });
    }
    const type = header[156];
    const dataStart = offset + BLOCK;
    if (dataStart + size > tarBytes.length) {
      throw Object.assign(new Error(`tar 成员越界：${fullName}`), { code: "bad-archive" });
    }
    const dataLen = Math.ceil(size / BLOCK) * BLOCK;

    const metaOnly = type === 0x4c || type === 0x78 || type === 0x67; // 'L' / 'x' / 'g'
    if (!metaOnly) {
      if (type === 0x35) {
        members.push({ name: fullName, isDir: true, isFile: false, buffer: Buffer.alloc(0) });
      } else {
        const isFile = type === 0x00 || type === 0x30;
        members.push({
          name: fullName,
          isDir: false,
          isFile,
          buffer: isFile ? Buffer.from(tarBytes.subarray(dataStart, dataStart + size)) : Buffer.alloc(0),
        });
      }
    }
    offset = dataStart + dataLen;
  }
  return members;
}

export { keyOf, atomicWriteJson };
