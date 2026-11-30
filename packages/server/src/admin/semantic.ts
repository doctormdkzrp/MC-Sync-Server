/**
 * 配置文件的「语义比较」。
 *
 * 为什么需要这个：GTNH 的模组在每次启动时会把配置文件重写一遍——
 * 换行符统一成 LF、重排注释、把 `0.03` 写成 `0.029999999999999999`、
 * 把版本号写进注释里。这些文件与权威库逐字节不同，但**键和值完全一样**。
 *
 * 逐字节比较会把这类文件一律判成「要被覆盖」，于是面板上出现「覆盖 91 个文件」，
 * 而其中真正有人改过的可能只有 1 个。这个模块把它们分开：
 *
 *   same      字节也相同
 *   cosmetic  字节不同、语义相同（换行 / 注释 / 键序 / 数字写法）→ 不该推
 *   diff      键或值真的不同                                        → 该推
 *
 * 判定只看内容，不看扩展名：含 NUL 或不能按 UTF-8 往返解码的一律当二进制。
 */

/** 一个键从「实例上的值」变成「库里的值」。before/after 为 null 表示该侧没有这个键。 */
export interface ValueChange {
  key: string;
  /** 实例（将被覆盖的那一侧）里的值 */
  before: string | null;
  /** 库里（将推下去的那一侧）的值 */
  after: string | null;
}

export type CompareKind = "same" | "cosmetic" | "diff";

export interface CompareResult {
  kind: CompareKind;
  /** 人类可读的差异原因，最多三条 */
  reasons: string[];
  /** 变化的键（仅 cfg / kv / json 能给出；文本类为空） */
  changes: ValueChange[];
}

const MAX_CHANGES = 200;

/** 含 NUL，或按 UTF-8 解码再编回去对不上 → 二进制（GBK 编码的中文配置也走这条）。 */
export function isBinaryBuffer(buf: Buffer): boolean {
  if (buf.includes(0)) return true;
  const text = buf.toString("utf-8");
  return Buffer.from(text, "utf-8").compare(buf) !== 0;
}

/** 统一换行、去 BOM、去行尾空白、去末尾空行。 */
export function normalizeText(raw: string): string {
  const noBom = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  return noBom
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n+$/, "");
}

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i).toLowerCase() : "";
}

/**
 * 数字写法差异不该算差异：Java 把 float 打回文本时会给出
 * `0.029999999999999999` 这种，而人写的是 `0.03`。
 * 两边都能被 Number() 解析时按相对误差 1e-6 判等。
 */
function numEq(a: string, b: string): boolean {
  if (a === b) return true;
  const x = Number(a);
  const y = Number(b);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (x === y) return true;
  const scale = Math.max(Math.abs(x), Math.abs(y));
  return Math.abs(x - y) <= scale * 1e-6;
}

function valEq(a: string, b: string): boolean {
  const ta = a.trim();
  const tb = b.trim();
  if (ta === tb) return true;
  // 布尔与 0/1 是同义写法（Forge 里 false 有时被写成 0）。
  // 注意：只认 0↔false、1↔true；`2` 与 `true` 不等价——
  // TinkersConstruct 的 Connected Textures 就有 0/1/2 三档，把 2 当 true 会把真差异吃掉。
  if (boolNumEq(ta, tb)) return true;
  return numEq(ta, tb);
}

/** 只处理布尔与 0/1 的对应关系；其余交给 numEq。 */
function boolNumEq(a: string, b: string): boolean {
  const asBool = (s: string): boolean | null => {
    const t = s.toLowerCase();
    if (t === "true" || t === "yes" || t === "on") return true;
    if (t === "false" || t === "no" || t === "off") return false;
    return null;
  };
  const asBit = (s: string): boolean | null => {
    const t = s.trim();
    if (t === "1") return true;
    if (t === "0") return false;
    return null;
  };
  const ba = asBool(a);
  const bb = asBool(b);
  if (ba !== null && bb !== null) return ba === bb;
  if (ba !== null) {
    const n = asBit(b);
    return n !== null && n === ba;
  }
  if (bb !== null) {
    const n = asBit(a);
    return n !== null && n === bb;
  }
  return false;
}

// ---------------------------------------------------------------- Forge cfg

interface CfgParse {
  /** 有序键值表：`section.key` → 值（列表用 \n 连接） */
  map: Map<string, string>;
  /** 有多少行被识别成键 */
  hits: number;
}

/**
 * 解析 Forge 1.7.10 的 cfg：
 *
 *   ~ CONFIG_VERSION: 1.0
 *   general {
 *       # 注释
 *       B:enableFoo=true
 *       S:someList <
 *           a
 *           b
 *       >
 *   }
 *
 * 段可以带引号、可以嵌套。识别不出来的行（注释、空行、`~` 行）直接跳过。
 * `hits` 为 0 表示这压根不是 cfg，调用方应退回别的比较方式。
 */
export function parseForgeCfg(text: string): CfgParse {
  const map = new Map<string, string>();
  const stack: string[] = [];
  let hits = 0;
  const lines = normalizeText(text).split("\n");
  let inList: { key: string; items: string[] } | null = null;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (inList) {
      if (line === ">") {
        map.set(inList.key, inList.items.join("\n"));
        inList = null;
      } else {
        inList.items.push(line);
      }
      continue;
    }
    if (line.startsWith("#") || line.startsWith("~")) continue;

    // 段开始：`name {` / `"name" {`
    // 注意：不能把 `B:"Use fixed..."=true` 这种键值行当成段——它以 `B:` 开头。
    const sec = line.startsWith("[BISD]:")
      ? null
      : (/^"(.*)"\s*\{\s*$/.exec(line) ?? /^([^<>=\s][^<>]*?)\s*\{\s*$/.exec(line));
    if (sec) {
      stack.push(sec[1]);
      continue;
    }
    if (line === "}") {
      stack.pop();
      continue;
    }

    // 列表：`S:key <`
    // 列表：`S:key <`。键名可能带引号（`S:"some name" <`），引号是语法不是名字的一部分。
    const listOpen = /^([BISD]):(?:"(.*)"|(\S+?))\s*<\s*$/.exec(line);
    if (listOpen) {
      const name = listOpen[2] !== undefined ? listOpen[2] : listOpen[3];
      inList = { key: [...stack, name].join("."), items: [] };
      hits++;
      continue;
    }

    // 键值：`B:key=value`。键名带引号是 Forge 的合法写法
    // （`B:"Use fixed biome lists for new worlds"=true`），
    // 旧正则用 \S+? 会把引号里的空格截断，导致整行被当注释丢掉、
    // 两侧键名错位——面板上就显示成「A 的注释 → B 的值」这种鬼话。
    const kv = /^([BISD]):(?:"(.*)"|([^=\s][^=]*?))\s*=\s*(.*)$/.exec(line);
    if (kv) {
      const name = kv[2] !== undefined ? kv[2] : kv[3];
      map.set([...stack, name].join("."), kv[4]);
      hits++;
    }
  }

  // 收尾时还在列表里：把已读到的项落下，别整段丢掉
  if (inList) map.set(inList.key, inList.items.join("\n"));
  return { map, hits };
}

// ------------------------------------------------------------ 通用 key=value

/**
 * ini / properties / conf / toml 这类：`k=v` 或 `k: v`。
 * 只收有明确分隔符的行；`hits === 0` 表示不是这种格式。
 */
export function parseKeyValue(text: string): { map: Map<string, string>; hits: number } {
  const map = new Map<string, string>();
  let hits = 0;
  for (const raw of normalizeText(text).split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#") || line.startsWith(";") || line.startsWith("!") || line.startsWith("//")) continue;
    if (line.startsWith("[") && line.endsWith("]")) continue; // ini 段头不入表
    const m = /^([^=:]{1,200}?)\s*[=:]\s*(.*)$/.exec(line);
    if (!m) continue;
    map.set(m[1], m[2]);
    hits++;
  }
  return { map, hits };
}

// ------------------------------------------------------------------ JSON

/** JSON 深比较，收集变化路径。数字按相对误差 1e-6 判等。 */
function jsonDiff(
  a: unknown,
  b: unknown,
  at: string,
  out: ValueChange[]
): void {
  if (out.length >= MAX_CHANGES) return;
  if (a === b) return;

  const ta = a === null ? "null" : typeof a;
  const tb = b === null ? "null" : typeof b;
  if (ta !== tb) {
    out.push({ key: at || "$", before: short(a), after: short(b) });
    return;
  }
  if (ta === "number") {
    const x = a as number;
    const y = b as number;
    if (x === y) return;
    const scale = Math.max(Math.abs(x), Math.abs(y));
    if (scale > 0 && Math.abs(x - y) <= scale * 1e-6) return;
    out.push({ key: at || "$", before: String(x), after: String(y) });
    return;
  }
  if (ta !== "object") {
    out.push({ key: at || "$", before: short(a), after: short(b) });
    return;
  }

  if (Array.isArray(a) && Array.isArray(b)) {
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n && out.length < MAX_CHANGES; i++) {
      jsonDiff(a[i], b[i], `${at}[${i}]`, out);
    }
    return;
  }
  if (Array.isArray(a) !== Array.isArray(b)) {
    out.push({ key: at || "$", before: short(a), after: short(b) });
    return;
  }

  const oa = a as Record<string, unknown>;
  const ob = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(oa), ...Object.keys(ob)]);
  for (const k of keys) {
    if (out.length >= MAX_CHANGES) return;
    const p = at ? `${at}.${k}` : k;
    if (!(k in oa)) {
      out.push({ key: p, before: null, after: short(ob[k]) });
    } else if (!(k in ob)) {
      out.push({ key: p, before: short(oa[k]), after: null });
    } else {
      jsonDiff(oa[k], ob[k], p, out);
    }
  }
}

function short(v: unknown): string {
  if (typeof v === "string") return v.length > 120 ? `${v.slice(0, 120)}…` : v;
  try {
    const s = JSON.stringify(v);
    return s && s.length > 120 ? `${s.slice(0, 120)}…` : String(s);
  } catch {
    return String(v);
  }
}

function tryJson(text: string): { ok: true; value: unknown } | { ok: false } {
  const t = text.trim();
  if (!t || (t[0] !== "{" && t[0] !== "[")) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(t) };
  } catch {
    return { ok: false };
  }
}

// ------------------------------------------------------------------ 主入口

function mapDiff(a: Map<string, string>, b: Map<string, string>, out: ValueChange[]): void {
  for (const [k, va] of a) {
    if (out.length >= MAX_CHANGES) return;
    if (!b.has(k)) out.push({ key: k, before: va, after: null });
    else if (!valEq(va, b.get(k)!)) out.push({ key: k, before: va, after: b.get(k)! });
  }
  for (const [k, vb] of b) {
    if (out.length >= MAX_CHANGES) return;
    if (!a.has(k)) out.push({ key: k, before: null, after: vb });
  }
}

function looksLikeCrlfOnly(a: string, b: string): boolean {
  return a.replace(/\r\n?/g, "\n") === b.replace(/\r\n?/g, "\n");
}

/**
 * 比较两个文件内容。
 * `repoBuf` = 权威库那份（将推下去），`instBuf` = 实例那份（将被覆盖）。
 */
export function compareContent(repoBuf: Buffer, instBuf: Buffer, fileName: string): CompareResult {
  if (repoBuf.equals(instBuf)) return { kind: "same", reasons: [], changes: [] };

  // 二进制（jar / png / ogg / NBT）：只能逐字节
  if (isBinaryBuffer(repoBuf) || isBinaryBuffer(instBuf)) {
    return { kind: "diff", reasons: ["二进制内容不同"], changes: [] };
  }

  const repoText = repoBuf.toString("utf-8");
  const instText = instBuf.toString("utf-8");
  const ext = extOf(fileName);
  const changes: ValueChange[] = [];

  // ---- JSON：按结构比
  if (ext === ".json" || ext === ".mcmeta") {
    const a = tryJson(instText);
    const b = tryJson(repoText);
    if (a.ok && b.ok) {
      jsonDiff(a.value, b.value, "", changes);
      if (!changes.length) {
        return { kind: "cosmetic", reasons: ["JSON 结构相同，只是排版不同"], changes: [] };
      }
      return { kind: "diff", reasons: [`${changes.length} 个键不同`], changes };
    }
    // 解析不了就往下走文本比较
  }

  // ---- Forge cfg：按 段.键 比
  if (ext === ".cfg") {
    const inst = parseForgeCfg(instText);
    const repo = parseForgeCfg(repoText);
    if (inst.hits > 0 && repo.hits > 0) {
      mapDiff(inst.map, repo.map, changes);
      if (!changes.length) {
        return { kind: "cosmetic", reasons: ["键值相同，只有换行、注释或顺序不同"], changes: [] };
      }
      return { kind: "diff", reasons: [`${changes.length} 个配置项不同`], changes };
    }
  }

  // ---- ini / properties / conf / toml：按行键值比
  if (ext === ".ini" || ext === ".properties" || ext === ".conf" || ext === ".toml" || ext === ".cfg") {
    const inst = parseKeyValue(instText);
    const repo = parseKeyValue(repoText);
    if (inst.hits > 0 && repo.hits > 0) {
      mapDiff(inst.map, repo.map, changes);
      if (!changes.length) {
        return { kind: "cosmetic", reasons: ["键值相同，只有注释或顺序不同"], changes: [] };
      }
      return { kind: "diff", reasons: [`${changes.length} 个配置项不同`], changes };
    }
  }

  // ---- 其余文本：归一后逐行比
  const na = normalizeText(instText);
  const nb = normalizeText(repoText);
  if (na === nb) {
    const reason = looksLikeCrlfOnly(instText, repoText)
      ? "只有换行符不同（模组重写文件造成）"
      : "只有行尾空白或 BOM 不同";
    return { kind: "cosmetic", reasons: [reason], changes: [] };
  }

  // 找出第一处不同的行，给一句人话
  const la = na.split("\n");
  const lb = nb.split("\n");
  let firstDiff = 0;
  while (firstDiff < la.length && firstDiff < lb.length && la[firstDiff] === lb[firstDiff]) firstDiff++;
  return {
    kind: "diff",
    reasons: [`第 ${firstDiff + 1} 行起不同（实例 ${la.length} 行 / 库 ${lb.length} 行）`],
    changes: [],
  };
}
