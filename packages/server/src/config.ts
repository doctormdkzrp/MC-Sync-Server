import * as fs from "node:fs";
import * as path from "node:path";

/** 一条目录规则（与 config.json 的 dirs[] 一一对应）。 */
export interface DirRule {
  path: string;
  tier: "authoritative" | "union";
  owner: "both" | "client" | "server";
  mode: "mirror" | "union" | "line-union";
  perAccount?: boolean;
  linePrefix?: string;
  /** line-union 取键方式：prefix=行以 linePrefix 开头、取第一个 : 或 = 之前（现状，按键行）；
   *  option=行以 linePrefix 开头、取第一个 = 之前（没有 = 就取第一个 :）之前（Forge 的 B:名=值）。 */
  keyStyle?: "prefix" | "option";
  exclude?: string[];
  /** 管理台可见的额外元数据（可选，v0.3 起） */
  localPath?: string;
  /** v0.4：推到服务端实例时，允许新增服务端没有的文件（默认 true） */
  syncAdds?: boolean;
  /**
   * v0.4：允许删除服务端实例上多出来的文件（**仅对 mods 生效**）。
   * 其它目录一律走 skippedRemoves——那里的文件可能是模组运行时生成的，
   * 也可能是用户在游戏里改出来的数据，删掉不可逆。默认 true。
   */
  syncRemoves?: boolean;
  /** v0.4：只比较顶层文件，不进子目录（mods 这种平铺目录用，默认 false） */
  topLevelOnly?: boolean;
}

/** 整合包元信息（v0.4 起）：纯展示 + 随清单下发给 agent，不参与同步逻辑。 */
export interface PackInfo {
  name?: string;
  mcVersion?: string;
  loader?: "forge" | "fabric" | "neoforge" | "quilt" | "vanilla" | "other";
  loaderVersion?: string;
  notes?: string;
  /**
   * 纯客户端 mod 名单（小写 mod 名，不带版本号）。
   * 同步到服务端实例时按此过滤；不填 = 一个都不过滤。
   */
  clientOnlyMods?: string[];
}

/** 管理台配置。v0.4 起补齐了实现里本来就在读、但类型没声明的字段。 */
export interface AdminConfig {
  enabled?: boolean;
  token?: string;
  token_file?: string;
  data_dir?: string;
  config_dirs?: string[];
  /** 管理台前端构建产物目录。空串 / 缺省 = 自动推导（见 resolveWebDist）。 */
  web_dist?: string;
  /** 纯客户端 mod 名单（小写 basename），同步到服务端实例时会被跳过。 */
  client_only_mods?: string[];
  /** 登录失败限流：窗口内允许的失败次数（默认 10）。 */
  login_max_attempts?: number;
  /** 登录限流窗口秒数（默认 300）。 */
  login_window_seconds?: number;
  /** 登录 cookie 有效期（天，默认 30）。 */
  session_days?: number;
  /** 反代时从 X-Forwarded-For 取客户端 IP（默认 false）。 */
  trust_proxy?: boolean;
  /** 回收站保留天数（仅当 meta.json 里没有显式设置时作为初始值）。 */
  recycle_keep_days?: number;
  /** 回收站保留字节数（同上）。 */
  recycle_keep_bytes?: number;
}

/** MCSManager 面板联动（服务端实例同步 / 重启）。 */
export interface McsConfig {
  baseUrl?: string;
  apiKey?: string;
  daemonId?: string;
  instanceUuid?: string;
  /** v0.4：服务端实例的根目录（.minecraft 那种）。推荐只配这一项，其它目录靠规则推导。 */
  instanceRoot?: string;
  instanceModsDir?: string;
  instanceConfigDir?: string;
  keepFiles?: string[];
}

export interface ServerConfig {
  repo_root: string;
  dirs: DirRule[];
  /**
   * WO-09：config 同步白名单（相对 config 目录的路径，允许 `*` 通配一层文件名）。
   * 缺省（没有这个字段）= 老行为，config 整目录照旧；显式 `[]` = 不同步任何 config。
   * 管理台改过之后以 meta.json 里的值为准，见 AdminStore.configWhitelist()。
   */
  configWhitelist?: string[];
  state_file?: string;
  snapshot_dir?: string;
  snapshot_keep?: number;
  listen?: { host?: string; port?: number };
  submit_token?: string;
  submit_token_file?: string;
  log_file?: string;
  /** 整合包元信息（v0.4） */
  pack?: PackInfo;
  /** 管理台配置（v0.3 起） */
  admin?: AdminConfig;
  /** MCSManager 联动（v0.3 起，v0.4 补类型） */
  mcs?: McsConfig;
}

export const PROTOCOL = 2;
export const SERVER_VERSION = "0.4.0";
export const DEFAULT_SNAPSHOT_KEEP = 20;
export const MAX_SUBMIT_BYTES = 1024 * 1024 * 1024; // 1 GiB
/** 解压上限：防止 gzip 炸弹把内存打满（压缩比可达 1000:1）。 */
export const MAX_SUBMIT_UNCOMPRESSED = MAX_SUBMIT_BYTES * 4;
export const READ_CHUNK = 1024 * 1024;
export const DEFAULT_PROFILE = "default";
export const PROFILES_DIR = "profiles";
const PROFILE_RE = /^[A-Za-z0-9_-]{1,32}$/;

/** 去掉 UTF-8 BOM。Windows 记事本 / PowerShell 5.1 的 Set-Content 默认会写 BOM。 */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** line-union 规则在仓库里的落点：`profiles/<档案>/<目录>/<文件名>.key.txt`。 */
export function lineUnionRepoPath(relPath: string, profile: string): string {
  const rel = normPosix(relPath);
  const slash = rel.lastIndexOf("/");
  const dir = slash >= 0 ? rel.slice(0, slash) : "";
  const base = slash >= 0 ? rel.slice(slash + 1) : rel;
  const stem = base.replace(/\.[^.]*$/, "") || base;
  return [PROFILES_DIR, profile, dir, `${stem}.key.txt`].filter(Boolean).join("/");
}

export function loadConfig(configPath: string): ServerConfig {
  const raw = stripBom(fs.readFileSync(configPath, "utf-8"));
  if (!raw.trim()) throw new Error("配置文件是空的");
  let cfg: ServerConfig;
  try {
    cfg = JSON.parse(raw) as ServerConfig;
  } catch (e: any) {
    // 把常见的手写错误翻译成人话，别让用户对着 "Unexpected token" 发呆
    throw new Error(`JSON 解析失败：${e?.message ?? String(e)}`);
  }
  if (cfg === null || typeof cfg !== "object" || Array.isArray(cfg)) {
    throw new Error("配置文件顶层必须是一个 JSON 对象");
  }
  if (cfg.dirs !== undefined && !Array.isArray(cfg.dirs)) {
    throw new Error("配置项的 dirs 必须是数组");
  }
  return cfg;
}

export function resolveToken(cfg: ServerConfig): string {
  if (cfg.submit_token_file) {
    try {
      const raw = fs.readFileSync(cfg.submit_token_file, "utf-8");
      return stripBom(raw).split(/\r?\n/)[0].trim();
    } catch (e: any) {
      if (e?.code === "ENOENT") {
        throw new Error(`找不到 submit_token_file：${cfg.submit_token_file}`);
      }
      throw e;
    }
  }
  return cfg.submit_token ?? "";
}

export function normalizeProfile(raw: unknown): string {
  if (raw === undefined || raw === null) return DEFAULT_PROFILE;
  const value = String(raw).trim();
  if (value === "") return DEFAULT_PROFILE;
  if (!PROFILE_RE.test(value)) throw new Error("invalid profile name");
  return value;
}

/** 把路径规整成 POSIX 形式、去掉首尾斜杠与单点段。**不折叠 `..`**，安全判定请用 resolveWithin。 */
export function normPosix(value: string): string {
  return (value || "")
    .replace(/\\/g, "/")
    .split("/")
    .filter((p) => p !== "" && p !== ".")
    .join("/");
}

/**
 * 同 normPosix，但**折叠 `..`**：`config/../mods/a.jar` → `mods/a.jar`。
 * 往上越界（`../x`）时保留 `..` 段，交给 validateRel 拒绝，绝不静默放行。
 */
export function normalizeRel(value: string): string {
  const out: string[] = [];
  for (const seg of (value || "").replace(/\\/g, "/").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else out.push("..");
      continue;
    }
    out.push(seg);
  }
  return out.join("/");
}

/** 相对路径安全校验；返回拒绝原因或 null。 */
export function validateRel(rel: string): string | null {
  if (!rel || rel.includes("\0")) return "invalid-path";
  if (rel.startsWith("/") || rel.startsWith("\\")) return "absolute-path";
  if (/^[A-Za-z]:/.test(rel)) return "absolute-path";
  if (/^\/\//.test(rel)) return "absolute-path";
  const parts = rel.replace(/\\/g, "/").split("/");
  if (parts.some((p) => p === "..")) return "parent-traversal";
  return null;
}

/** 非严格 realpath：叶子不存在时逐级向上解析，容忍不存在的目标路径。 */
function realpathLenient(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch (e: any) {
    if (e && e.code === "ENOENT") {
      const parent = path.dirname(p);
      if (parent === p) return p;
      return path.join(realpathLenient(parent), path.basename(p));
    }
    throw e;
  }
}

/**
 * 把相对路径解析到 root 之内；越界返回 null。
 * 先折叠 `..` 再解析，两道关：折叠后仍含 `..` 直接拒。
 */
export function resolveWithin(root: string, rel: string): string | null {
  const norm = normalizeRel(rel);
  if (validateRel(norm) !== null) return null;
  const rootReal = realpathLenient(root);
  const candidate = realpathLenient(path.join(rootReal, ...(norm ? norm.split("/") : [])));
  const relPath = path.relative(rootReal, candidate);
  if (relPath === "" || (relPath !== ".." && !relPath.startsWith(`..${path.sep}`) && !path.isAbsolute(relPath))) {
    return candidate;
  }
  return null;
}

/** Windows junction / 符号链接判断：junction 在 NIO 里 isSymbolicLink 为 false，用属性兜底。 */
export function isLinkLike(p: string): boolean {
  try {
    if (fs.lstatSync(p).isSymbolicLink()) return true;
    return fs.realpathSync(p) !== path.resolve(p);
  } catch {
    return false;
  }
}

/**
 * 管理台前端产物目录。
 * 优先级：config 的 web_dist（非空字符串才算）→ 环境变量 MCSYNC_WEB_DIST → 自动推导。
 * 自动推导兼容两种布局：
 *  - 源码/裸机（dist 在 packages/server/dist）→ packages/web/dist
 *  - 容器（dist 在 /app/dist，web 在 /app/web）→ <app>/web
 */
export function resolveWebDist(cfg: ServerConfig, distDir: string): string {
  const fromCfg = typeof cfg.admin?.web_dist === "string" ? cfg.admin.web_dist.trim() : "";
  if (fromCfg) return path.resolve(fromCfg);
  const fromEnv = (process.env.MCSYNC_WEB_DIST ?? "").trim();
  if (fromEnv) return path.resolve(fromEnv);
  const candidates = [
    // 裸机：<repo>/packages/server/dist -> <repo>/packages/web/dist
    path.resolve(distDir, "..", "..", "web", "dist"),
    // 容器：/app/dist -> /app/web
    path.resolve(distDir, "..", "web"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "index.html"))) return c;
  }
  return candidates[0];
}

/** 环境变量覆盖（容器/服务化部署用，优先级高于配置文件里同名字段）。 */
export function applyEnvOverrides(cfg: ServerConfig): ServerConfig {
  const pick = (name: string): string | undefined => {
    const v = process.env[name];
    return v === undefined || v.trim() === "" ? undefined : v.trim();
  };
  const repoRoot = pick("MCSYNC_REPO_ROOT");
  if (repoRoot) cfg.repo_root = repoRoot;
  const dataDir = pick("MCSYNC_DATA_DIR");
  const submitToken = pick("MCSYNC_SUBMIT_TOKEN");
  const adminToken = pick("MCSYNC_ADMIN_TOKEN");
  const packName = pick("MCSYNC_PACK_NAME");
  const host = pick("MCSYNC_HOST");
  const port = pick("MCSYNC_PORT");
  if (dataDir || adminToken) {
    cfg.admin = cfg.admin ?? {};
    if (dataDir) cfg.admin.data_dir = dataDir;
    if (adminToken) cfg.admin.token = adminToken;
  }
  if (submitToken) cfg.submit_token = submitToken;
  if (packName) {
    cfg.pack = cfg.pack ?? {};
    cfg.pack.name = packName;
  }
  if (host || port) {
    cfg.listen = cfg.listen ?? {};
    if (host) cfg.listen.host = host;
    if (port && Number.isFinite(Number(port))) cfg.listen.port = Number(port);
  }
  return cfg;
}
