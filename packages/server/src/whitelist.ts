import { normPosix, validateRel } from "./config.js";

/**
 * config 同步白名单（WO-09）。
 *
 * 元素是**相对 config 目录**的路径，允许 `*` 通配同一层文件名：
 *   `GregTech/GregTech.cfg`、`IguanaTinkerTweaks/*.cfg`
 *
 * 三态语义，别混：
 *  - `undefined` / `null`：没配置过 → 老行为（config 整目录照旧，1.85 万文件全比对）。
 *  - `[]`：显式「不同步任何 config」。
 *  - 非空数组：只同步命中列表的文件，其余一律不读不写不删。
 *
 * 为什么不用「缺省 = 空数组」：老库没这个字段，按空数组解释会让所有 config
 * 立刻停止同步（2026-11-25 的 7294 文件事故刚补完，不能再来一次静默变更）。
 */
export type ConfigWhitelist = string[] | null | undefined;

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 单层通配：`*` 匹配该层内任意字符（不跨 `/`）。 */
export function segmentMatch(pattern: string, text: string): boolean {
  if (pattern === "*") return true;
  if (!pattern.includes("*")) return pattern.toLowerCase() === text.toLowerCase();
  const re = new RegExp("^" + pattern.split("*").map(escapeRe).join("[^/]*") + "$", "i");
  return re.test(text);
}

/**
 * 一条白名单是否命中某路径。两侧都先规整成 POSIX：
 * 白名单里写 `config/GregTech/x.cfg` 也认（会剥掉前导 config/）。
 */
export function whitelistMatch(pattern: string, relPath: string): boolean {
  let p = normPosix(pattern);
  if (p === "config") return false;
  if (p.startsWith("config/")) p = p.slice("config/".length);
  const rel = normPosix(relPath);
  if (!p || !rel) return false;
  if (rel === "config") return false;
  const r = rel.startsWith("config/") ? rel.slice("config/".length) : rel;
  const ps = p.split("/");
  const rs = r.split("/");
  if (ps.length !== rs.length) return false;
  for (let i = 0; i < ps.length; i++) {
    if (!segmentMatch(ps[i], rs[i])) return false;
  }
  return true;
}

/** 命中任意一条即算白名单内。 */
export function matchesAny(whitelist: ConfigWhitelist, relPath: string): boolean {
  if (!Array.isArray(whitelist) || whitelist.length === 0) return false;
  for (const pattern of whitelist) {
    if (typeof pattern === "string" && whitelistMatch(pattern, relPath)) return true;
  }
  return false;
}

export interface WhitelistValidation {
  /** 规整后的合法条目（保持原顺序、去重） */
  list: string[];
  /** 被拒的条目与原因 */
  errors: Array<{ entry: string; error: string }>;
}

/** 校验并规整 PUT 上来的白名单：绝对路径 / `..` / 空串一律拒。 */
export function normalizeWhitelist(input: unknown): WhitelistValidation {
  const errors: Array<{ entry: string; error: string }> = [];
  if (!Array.isArray(input)) {
    return { list: [], errors: [{ entry: String(input), error: "whitelist 必须是字符串数组" }] };
  }
  const seen = new Set<string>();
  const list: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") {
      errors.push({ entry: String(raw), error: "不是字符串" });
      continue;
    }
    let entry = raw.trim().replace(/\\/g, "/");
    if (entry.startsWith("/") || /^[A-Za-z]:/.test(entry) || entry.startsWith("//")) {
      errors.push({ entry: raw, error: "必须是相对 config 目录的路径" });
      continue;
    }
    while (entry.startsWith("./")) entry = entry.slice(2);
    if (entry === "" || entry === "config") {
      errors.push({ entry: raw, error: "不能为空，也不能指向 config 根目录" });
      continue;
    }
    const check = validateRel(entry.replace(/\*/g, "_"));
    if (check !== null) {
      errors.push({ entry: raw, error: check === "parent-traversal" ? "不允许 .." : "路径不合法" });
      continue;
    }
    const norm = normPosix(entry);
    if (!norm) {
      errors.push({ entry: raw, error: "路径不合法" });
      continue;
    }
    if (seen.has(norm)) continue;
    seen.add(norm);
    list.push(norm);
  }
  return { list: list.sort(), errors };
}

export interface WhitelistGroups {
  /** 顶层目录 → 该目录下的白名单条目（一级目录分组的展示用） */
  groups: Record<string, string[]>;
  /** 通配/深层条目单列，前端提示用 */
  wildcard: string[];
}

/** 按一级目录分组，供 GET /api/config/whitelist 与 seed 接口展示。 */
export function groupWhitelist(list: string[]): WhitelistGroups {
  const groups: Record<string, string[]> = {};
  const wildcard: string[] = [];
  for (const entry of list) {
    const parts = entry.split("/");
    if (parts.length === 1) {
      (groups["(config 根目录)"] ??= []).push(entry);
      continue;
    }
    (groups[parts[0]] ??= []).push(entry);
    if (entry.includes("*")) wildcard.push(entry);
  }
  return { groups, wildcard };
}
