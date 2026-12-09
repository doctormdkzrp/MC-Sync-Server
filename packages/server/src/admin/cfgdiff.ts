/**
 * Forge cfg 键级差异（WO-09）。
 *
 * 与 agent 的 `CfgDiff.java` **必须同一套口径**——两边算出来不一样，
 * 管理台预览与客户端日志就会互相打脸。口径：
 *
 *  - 支持嵌套段：`[a.b]` 形式的段头（Forge 1.12+）与 `名字 { ... }`（旧写法）。
 *  - 键名可以带引号：`"bucketName"=...`。
 *  - 值带类型前缀：`B:` 布尔、`I:` / `D:` 数字、`S:` 字符串；前缀不参与比较。
 *  - `S:` 多行列表：`S:foo <` 换行若干项 `>`，按行比较，行尾空白忽略。
 *  - 浮点按 1e-6 相对误差；布尔只与 0/1 互等（`2` 不等于 `true`）；其余逐字比较。
 *  - 输出按「新文件里的出现顺序」，新文件里没有的键按旧文件顺序排在后面。
 *  - 二进制 / 非 UTF-8 不做键级比较，调用方应报「整文件覆盖」。
 */

export interface CfgEntry {
  /** 段路径（`[a.b]` 形式保留点号，`{}` 嵌套同样用点号连接），根段为空串 */
  section: string;
  name: string;
  value: string;
  /** 文件内出现序号 */
  order: number;
}

export interface CfgChange {
  /** 展示用键名：同名键唯一时就是键名，重名时带段路径 */
  key: string;
  section: string;
  before: string;
  after: string;
}

export interface CfgDiffResult {
  /** false = 没法做键级比较（二进制 / 解码失败），调用方报整文件覆盖 */
  text: boolean;
  changes: CfgChange[];
  beforeEntries: number;
  afterEntries: number;
}

const TYPE_PREFIX = /^[BSID]:/;

/** 剥掉键上的类型前缀：`B:enabled` → `enabled`。没有前缀原样返回。 */
function stripTypePrefix(raw: string): string {
  return raw.replace(TYPE_PREFIX, "").trim();
}

function unquoteKey(raw: string): string {
  let key = raw.trim();
  const q = key.match(/^"(.*)"$/);
  if (q) key = q[1];
  return key;
}

function unquoteValue(raw: string): string {
  let v = raw.trim();
  const q = v.match(/^"(.*)"$/);
  if (q) v = q[1];
  return v;
}

function normalizeSectionHeader(name: string): string {
  return name
    .trim()
    .split(".")
    .map((p) => p.trim())
    .filter((p) => p !== "")
    .join(".");
}

/**
 * 解析成有序条目表；解析不了返回 null（当作二进制/坏文件）。
 *
 * Forge cfg 的类型前缀在**键**上（`B:enabled=true`、`I:size=4`），不在值上；
 * 多行列表写作 `S:items <` + 若干行 + `>`，连 `=` 都没有。两种都要认。
 */
export function parseCfg(text: string): CfgEntry[] | null {
  if (typeof text !== "string") return null;
  if (text.includes("\0")) return null;
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const out: CfgEntry[] = [];
  let order = 0;
  /** 段栈：`[a.b]` 是绝对路径（清空栈），`{}` 是相对嵌套（压栈/出栈）。 */
  let bracketPath: string[] = [];
  let braceStack: string[] = [];

  const currentSection = (): string => {
    if (bracketPath.length > 0) return bracketPath.join(".");
    return braceStack.filter((p) => p !== "").join(".");
  };

  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    if (t.startsWith("#") || t.startsWith("//")) continue;

    // 段头：`[a.b.c]`
    const header = t.match(/^\[(.+)\]$/);
    if (header) {
      bracketPath = normalizeSectionHeader(header[1]).split(".").filter((p) => p !== "");
      braceStack = [];
      continue;
    }
    if (t === "}") {
      braceStack.pop();
      continue;
    }
    // `名字 {`：旧式嵌套段
    if (t.endsWith("{")) {
      braceStack.push(t.slice(0, -1).trim());
      continue;
    }

    // 多行列表：`S:items <`（没有 `=`）
    const listStart = t.match(/^([^=]+?)\s*<$/);
    if (listStart) {
      const items: string[] = [];
      let closed = false;
      for (let j = i + 1; j < lines.length; j++) {
        const itemTrim = lines[j].trim();
        if (itemTrim === ">") {
          closed = true;
          i = j;
          break;
        }
        items.push(itemTrim);
        i = j;
      }
      if (!closed) continue;
      const key = stripTypePrefix(unquoteKey(listStart[1]));
      if (!key) continue;
      out.push({ section: currentSection(), name: key, value: `<${items.join("\n")}>`, order: order++ });
      continue;
    }

    if (!t.includes("=")) continue;
    const eq = t.indexOf("=");
    // 类型前缀挂在键上：`B:enabled` → `enabled`
    const key = stripTypePrefix(unquoteKey(t.slice(0, eq)));
    if (!key) continue;
    const value = t.slice(eq + 1);
    out.push({ section: currentSection(), name: key, value: value.trim(), order: order++ });
  }
  return out;
}

function fullKey(entry: CfgEntry): string {
  return entry.section ? `${entry.section}.${entry.name}` : entry.name;
}

function isNumeric(value: string): boolean {
  const v = value.trim();
  if (v === "") return false;
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(v)) return false;
  return Number.isFinite(Number(v));
}

function boolOf(value: string): boolean | null {
  const v = value.trim().toLowerCase();
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;
  return null;
}

/**
 * 两个值是否「等价」。布尔只与 0/1 互等——`2` 与 `true` 不相等，
 * 因为 Forge 里 `B:` 项写 `2` 是坏配置，不能当布尔抹平掉。
 */
export function valuesEqual(before: string, after: string): boolean {
  const beforeList = parseList(before);
  const afterList = parseList(after);
  if (beforeList && afterList) {
    if (beforeList.length !== afterList.length) return false;
    for (let i = 0; i < beforeList.length; i++) {
      if (beforeList[i] !== afterList[i]) return false;
    }
    return true;
  }
  if (beforeList || afterList) return false;

  const b = unquoteValue(before);
  const a = unquoteValue(after);
  if (b === a) return true;

  const bb = boolOf(b);
  const ab = boolOf(a);
  if (bb !== null || ab !== null) {
    // 一侧像布尔：只认「布尔 vs 0/1」互等，`2` 与 `true` 不等
    if (bb === null || ab === null) return false;
    return bb === ab;
  }

  if (isNumeric(b) && isNumeric(a)) {
    const x = Number(b);
    const y = Number(a);
    const scale = Math.max(Math.abs(x), Math.abs(y), 1);
    return Math.abs(x - y) <= 1e-6 * scale;
  }
  return false;
}

/** `<a\nb>` → ["a","b"]；不是列表返回 null。 */
function parseList(value: string): string[] | null {
  const v = value.trim();
  if (!v.startsWith("<") || !v.endsWith(">")) return null;
  return v
    .slice(1, -1)
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

function displayKey(entries: CfgEntry[]): (entry: CfgEntry) => string {
  const counts = new Map<string, number>();
  for (const e of entries) {
    counts.set(e.name, (counts.get(e.name) ?? 0) + 1);
  }
  return (e: CfgEntry) => (counts.get(e.name) === 1 ? e.name : fullKey(e));
}

/**
 * 比较两份 cfg 文本。`before` = 本地现状，`after` = 库里即将覆盖上去的。
 * 只报两边都有且值不同的键；新增/删除的键不进 changes（那是整文件差异，不是「改写」）。
 */
export function diffCfg(before: string, after: string): CfgDiffResult {
  const b = parseCfg(before);
  const a = parseCfg(after);
  if (b === null || a === null) {
    return { text: false, changes: [], beforeEntries: b?.length ?? 0, afterEntries: a?.length ?? 0 };
  }
  const beforeByKey = new Map<string, CfgEntry>();
  for (const entry of b) beforeByKey.set(fullKey(entry), entry);

  const nameOf = displayKey([...b, ...a]);
  const changes: CfgChange[] = [];
  for (const entry of a) {
    const old = beforeByKey.get(fullKey(entry));
    if (!old) continue;
    if (valuesEqual(old.value, entry.value)) continue;
    changes.push({ key: nameOf(entry), section: entry.section, before: old.value, after: entry.value });
  }
  return { text: true, changes, beforeEntries: b.length, afterEntries: a.length };
}

/** 按 UTF-8 严格解码；失败返回 null（调用方报整文件覆盖）。 */
export function decodeText(buf: Buffer): string | null {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return buf.length === 0 ? "" : null;
  if (buf.includes(0)) return null;
  const text = buf.toString("utf-8");
  if (!Buffer.from(text, "utf-8").equals(buf)) return null;
  return text;
}
