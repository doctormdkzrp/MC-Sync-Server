/**
 * 「实例 → 权威库」的候选归集。
 *
 * ## 为什么要有这个
 *
 * 现在的同步只有一个方向：库 → 实例。用户在游戏里改了配置（比如把磁铁吸附范围
 * 从 5 调到 16），这个改动只落在本地实例上，下一次「同步到 MC 服务端」会被
 * 库里的旧值原样盖回去。用户能做的只有：记住自己改了什么，再去面板上手工改一遍。
 *
 * 这个模块干的事：把实例上「与库不同、且是真差异」的文件列出来，逐项给出改动，
 * 让用户在面板上勾一下就写回库。写回之后才是新的权威值，客户端下次启动才能拿到。
 *
 * ## 只收 config
 *
 * 原因和 plan() 一样：mods 是二进制资产，`journeymap` / `schematic` 是每人一份，
 * 这几类都不该反向覆盖库。config 里混着服务端行为定义和客户端界面偏好，
 * 但它至少是文本、能逐项说清改了什么——这恰好是「让用户自己判断要不要收」的前提。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";

import { DirRule, normPosix, resolveWithin } from "../config.js";
import { AdminStore } from "./store.js";
import { McInstance, SyncPlan } from "./mcinstance.js";
import { CompareResult, compareContent } from "./semantic.js";

/** 一条「实例上有、与库里不同」的候选，可以整份收进库。 */
export interface InboundCandidate {
  /** 仓库相对路径（例如 config/okbackpack/okbackpack-common.cfg） */
  path: string
  /** 真差异：逐项改动 */
  changes: Array<{ key: string; before: string | null; after: string | null }>
  /** 一句话说明差异性质（给不方便逐项解析的格式用） */
  reasons: string[]
  /** 实例侧文件大小与修改时间 */
  size: number
  mtime: string
  /** 库里那份是否已存在（false = 这是个实例新增、库里没有的文件） */
  inRepo: boolean
}

export interface InboundScan {
  candidates: InboundCandidate[]
  /** 扫了多少个文件、用了多少毫秒，面板上显示一句「扫了 N 个」 */
  scanned: number
  elapsedMs: number
  /** 哪些目录被扫了 */
  dirs: string[]
}

export interface InboundApplyResult {
  ok: boolean
  written: string[]
  failed: Array<{ path: string; error: string }>
}

function sha256(p: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

/** 只要 config 系列（和 semanticFor 一个口径）。 */
function inboundDir(relDir: string): boolean {
  return (relDir.split("/")[0] ?? "").toLowerCase() === "config";
}

function listFiles(absDir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    const dir = rel ? path.join(absDir, rel) : absDir;
    let entries: fs.Dirent[];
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

/**
 * 扫一遍实例，找出与库不同的真差异。
 *
 * 这里复用 plan() 的判定口径（哪些规则该推到服务端），但方向反过来：
 * plan() 看「库里有什么要推下去」，这里看「实例上有什么要收上来」。
 */
export function scanInbound(instance: McInstance, store: AdminStore, plan: SyncPlan): InboundScan {
  const t0 = Date.now();
  const candidates: InboundCandidate[] = [];
  const dirs: string[] = [];
  let scanned = 0;

  for (const rule of plan.dirs) {
    if (!rule.synced) continue;
    if (!inboundDir(rule.path)) continue;
    dirs.push(rule.path);

    const repoAbs = resolveWithin(store.repoRoot, rule.path);
    if (repoAbs === null || !fs.existsSync(repoAbs)) continue;
    const instAbs = rule.target;
    if (!instAbs || !fs.existsSync(instAbs)) continue;

    for (const rel of listFiles(instAbs)) {
      scanned++;
      const src = path.join(instAbs, ...rel.split("/"));
      const dst = path.join(repoAbs, ...rel.split("/"));
      const relFull = `${rule.path}/${rel}`;
      const inRepo = fs.existsSync(dst);

      let cmp: CompareResult;
      let size: number;
      let mtime: string;
      try {
        const st = fs.statSync(src);
        size = st.size;
        mtime = st.mtime.toISOString();
        if (!inRepo) {
          // 实例上有、库里没有：这就是「新增」，整份都是候选
          candidates.push({
            path: relFull,
            changes: [],
            reasons: ["库里没有这个文件，实例上多出来的"],
            size,
            mtime,
            inRepo: false,
          });
          continue;
        }
        const a = fs.readFileSync(dst);
        const b = fs.readFileSync(src);
        cmp = compareContent(a, b, path.basename(src));
      } catch {
        continue;
      }

      if (cmp.kind === "same" || cmp.kind === "cosmetic") continue;
      // compareContent 的口径是「sys 侧 = 将被覆盖的那份」：它给的 before 是实例值、
      // after 是库值。这个接口方向相反（实例 → 库），所以 before / after 要翻过来，
      // 否则面板上会写成「库=12 实例=16」这种把人带沟里的方向。
      const changes = cmp.changes.map((c) => ({ key: c.key, before: c.after, after: c.before }));
      candidates.push({
        path: relFull,
        changes,
        reasons: cmp.changes.length ? [`实例上改了 ${cmp.changes.length} 个配置项`] : cmp.reasons,
        size,
        mtime,
        inRepo: true,
      });
    }
  }

  candidates.sort((a, b) => (a.path < b.path ? -1 : 1));
  return { candidates, scanned, elapsedMs: Date.now() - t0, dirs };
}

/**
 * 把选中的候选写回库。
 *
 * 安全阀与 adopt 一致：只接受 scanInbound 当前能扫出来的路径，别的 400。
 * 写之前留版本历史（走 store.writeRepoFile），出错了能一键还原。
 */
export function applyInbound(
  instance: McInstance,
  store: AdminStore,
  relPaths: string[],
  plan: SyncPlan
): InboundApplyResult {
  const out: InboundApplyResult = { ok: true, written: [], failed: [] };
  const scan = scanInbound(instance, store, plan);
  const allowed = new Map(scan.candidates.map((c) => [c.path, c]));

  for (const raw of relPaths) {
    const rel = normPosix(String(raw ?? ""));
    if (!rel) {
      out.failed.push({ path: String(raw ?? ""), error: "路径非法" });
      continue;
    }
    const cand = allowed.get(rel);
    if (!cand) {
      out.failed.push({ path: rel, error: "不是当前可收的候选（实例与库没有差异）" });
      continue;
    }
    // 实例侧绝对路径：从 plan 里找这条规则的目标目录
    const rule = plan.dirs.find((d) => rel === d.path || rel.startsWith(`${d.path}/`));
    if (!rule) {
      out.failed.push({ path: rel, error: "没有对应的同步规则" });
      continue;
    }
    const inner = rel.slice(rule.path.length + 1);
    const src = resolveWithin(rule.target, inner);
    const dst = resolveWithin(store.repoRoot, rel);
    if (src === null || dst === null) {
      out.failed.push({ path: rel, error: "路径越界" });
      continue;
    }
    try {
      if (!fs.existsSync(src)) {
        out.failed.push({ path: rel, error: "实例上已经没有这个文件了（可能刚被同步覆盖）" });
        continue;
      }
      const buf = fs.readFileSync(src);
      store.writeRepoFile(rel, buf, "从服务端实例收进库前留档", "admin");
      out.written.push(rel);
    } catch (e: any) {
      out.failed.push({ path: rel, error: String(e?.message ?? e) });
    }
  }
  if (out.written.length === 0 && out.failed.length > 0) out.ok = false;
  return out;
}
