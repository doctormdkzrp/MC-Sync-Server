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
}

/** line-union 规则在仓库里的落点（各档案一份）。嵌套路径保留目录，例如
 *  config/a/b.cfg + 档案 Fgod -> profiles/Fgod/config/a/b.key.txt；options.txt 仍是 profiles/<档案>/options.key.txt。 */
export function lineUnionRepoPath(relPath: string, profile: string): string {
  const rel = normPosix(relPath);
  const dir = path.posix.dirname(rel);
  const stem = path.posix.basename(rel, path.posix.extname(rel));
  return dir === "." || dir === ""
    ? `${PROFILES_DIR}/${profile}/${stem}.key.txt`
    : `${PROFILES_DIR}/${profile}/${dir}/${stem}.key.txt`;
}

export interface ServerConfig {
  repo_root: string;
  dirs: DirRule[];
  state_file?: string;
  snapshot_dir?: string;
  snapshot_keep?: number;
  listen?: { host?: string; port?: number };
  submit_token?: string;
  submit_token_file?: string;
  log_file?: string;
  /** 管理台配置（v0.3） */
  admin?: {
    enabled?: boolean;
    token?: string;
    token_file?: string;
    recycle_keep_days?: number;
    recycle_keep_bytes?: number;
  };
}

export const PROTOCOL = 2;
export const DEFAULT_SNAPSHOT_KEEP = 20;
export const MAX_SUBMIT_BYTES = 1024 * 1024 * 1024; // 1 GiB
export const READ_CHUNK = 1024 * 1024;
export const DEFAULT_PROFILE = "default";
export const PROFILES_DIR = "profiles";
const PROFILE_RE = /^[A-Za-z0-9_-]{1,32}$/;

export function loadConfig(configPath: string): ServerConfig {
  const raw = fs.readFileSync(configPath, "utf-8");
  const cfg = JSON.parse(raw) as ServerConfig;
  if (cfg === null || typeof cfg !== "object" || Array.isArray(cfg)) {
    throw new Error("配置文件顶层必须是一个 JSON 对象");
  }
  return cfg;
}

export function resolveToken(cfg: ServerConfig): string {
  if (cfg.submit_token_file) {
    return fs.readFileSync(cfg.submit_token_file, "utf-8").split(/\r?\n/)[0].trim();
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

/** 把路径规整成 POSIX 形式、去掉首尾斜杠与单点段。 */
export function normPosix(value: string): string {
  return (value || "")
    .replace(/\\/g, "/")
    .split("/")
    .filter((p) => p !== "" && p !== ".")
    .join("/");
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

/** 把相对路径解析到 root 之内；越界返回 null。 */
export function resolveWithin(root: string, rel: string): string | null {
  const rootReal = realpathLenient(root);
  const candidate = realpathLenient(path.join(rootReal, rel));
  const relPath = path.relative(rootReal, candidate);
  if (relPath === "" || (relPath !== ".." && !relPath.startsWith(`..${path.sep}`) && !path.isAbsolute(relPath))) {
    return candidate;
  }
  return null;
}
