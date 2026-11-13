import * as fs from "node:fs";
import * as path from "node:path";

import { DirRule, lineUnionRepoPath, normPosix, resolveWithin } from "../config.js";

/**
 * config（以及别的「全服统一」目录）里，某条路径可以选择不同策略：
 *  - shared（全服统一，默认）：不存 override，就是 config.json 里那条 mirror 规则。
 *  - union（每人一份）：独立成一条 union+perAccount 规则，落到 profiles/<档案>/<路径> 下，各改各的。
 *  - line-union（按项合并）：单文件规则，按行取键合并，各档案一份 .key.txt。
 */
export type StrategyMode = "shared" | "union" | "line-union";
export type KeyStyle = "prefix" | "option";

export interface StrategyOverride {
  path: string;
  mode: Exclude<StrategyMode, "shared">;
  /** line-union 用：行前缀（option 风格留空 = 不限行首，按 `名=值` 取键） */
  linePrefix?: string;
  /** line-union 用：取键方式 */
  keyStyle?: KeyStyle;
}

export interface StrategyContext {
  /** 基础规则（config.json 的 dirs） */
  base: DirRule[];
  overrides: StrategyOverride[];
  repoRoot: string;
}

/** 只有「全服统一」那一类基础规则（authoritative + mirror + 不分档案）下面才允许挑策略。 */
function overridableBase(base: DirRule[], rel: string): DirRule | undefined {
  return base.find((b) => {
    const bp = normPosix(b.path);
    if (!bp) return false;
    if ((b.tier ?? "").toLowerCase() !== "authoritative") return false;
    if ((b.mode ?? "").toLowerCase() !== "mirror") return false;
    if (b.perAccount) return false;
    // 必须是它的下层（不能是它本身）：整条规则要改，请直接改 config.json / 同步规则页
    return rel.startsWith(`${bp}/`);
  });
}

export function isOverridablePath(ctx: StrategyContext, rel: string): boolean {
  return !!overridableBase(ctx.base, rel);
}

/** 校验一条新策略；返回错误文案（中文）或 null。 */
export function validateOverride(
  ctx: StrategyContext,
  rawPath: string,
  mode: StrategyMode
): string | null {
  const rel = normPosix(rawPath);
  if (!rel) return "缺路径";
  const base = overridableBase(ctx.base, rel);
  if (!base) {
    return `「${rel}」不在可设策略的目录里（只能给全服统一目录下面的文件/子目录设）`;
  }
  const abs = resolveWithin(ctx.repoRoot, rel);
  if (abs === null) return "非法路径";
  if (!fs.existsSync(abs)) return `仓库里没有「${rel}」`;
  const isFile = fs.statSync(abs).isFile();

  if (mode === "line-union" && !isFile) {
    return "「按项合并」只能给单个文件用（目录请用「每人一份」）";
  }
  if (mode === "shared") return null; // 取消策略，不校验嵌套

  // 不允许嵌套：祖先已是 override、或自己底下已经有 override，都拒绝（语义一乱很难讲清）
  const ancestors = ctx.overrides.filter((o) => rel.startsWith(`${normPosix(o.path)}/`));
  if (ancestors.length) {
    return `上层「${ancestors[0].path}」已经设了策略，这里跟着它走就行（不要再单独设）`;
  }
  const descendants = ctx.overrides.filter((o) => normPosix(o.path).startsWith(`${rel}/`));
  if (descendants.length) {
    return `底下「${descendants[0].path}」已经单独设了策略，先把那个改回「全服统一」`;
  }
  return null;
}

function isFileOverride(ctx: StrategyContext, rel: string): boolean {
  const abs = resolveWithin(ctx.repoRoot, rel);
  if (abs === null) return false;
  try {
    return fs.statSync(abs).isFile();
  } catch {
    return false;
  }
}

/**
 * 把策略叠加到基础规则上：
 *  - 父规则（如 config）把被设了策略的下层**挖掉**（exclude），避免同一批文件出现在两条规则里；
 *  - 每个 override 生成自己的规则。
 */
export function buildEffectiveDirs(ctx: StrategyContext): DirRule[] {
  const overrides = ctx.overrides
    .map((o) => ({ ...o, path: normPosix(o.path) }))
    .filter((o) => o.path && isOverridablePath(ctx, o.path));
  const hasAncestorOverride = (rel: string): boolean =>
    overrides.some((o) => rel.startsWith(`${o.path}/`));

  const out: DirRule[] = [];
  for (const rule of ctx.base) {
    const rulePath = normPosix(rule.path);
    const isOverridableBaseRule =
      (rule.tier ?? "").toLowerCase() === "authoritative" &&
      (rule.mode ?? "").toLowerCase() === "mirror" &&
      !rule.perAccount;

    let next: DirRule = { ...rule };
    if (isOverridableBaseRule) {
      const carved = overrides.filter(
        (o) => o.path.startsWith(`${rulePath}/`) && !hasAncestorOverride(o.path)
      );
      if (carved.length) {
        next.exclude = [
          ...(rule.exclude ?? []),
          ...carved.map((o) => (isFileOverride(ctx, o.path) ? o.path : `${o.path}/**`)),
        ];
      }
    }
    out.push(next);

    if (!isOverridableBaseRule) continue;
    for (const o of overrides) {
      if (!o.path.startsWith(`${rulePath}/`) || hasAncestorOverride(o.path)) continue;
      if (o.mode === "line-union") {
        out.push({
          path: o.path,
          tier: "union",
          owner: "client",
          mode: "line-union",
          perAccount: true,
          linePrefix: o.linePrefix ?? "",
          keyStyle: o.keyStyle ?? "option",
        });
      } else {
        out.push({ path: o.path, tier: "union", owner: "client", mode: "union", perAccount: true });
      }
    }
  }
  return out;
}

/** 某条路径当前生效的策略（含从上层继承）。 */
export function effectiveStrategy(
  ctx: StrategyContext,
  rel: string
): { mode: StrategyMode; own: boolean; linePrefix?: string; keyStyle?: KeyStyle } {
  const target = normPosix(rel);
  const own = ctx.overrides.find((o) => normPosix(o.path) === target);
  if (own) {
    return { mode: own.mode, own: true, linePrefix: own.linePrefix, keyStyle: own.keyStyle };
  }
  const inherited = ctx.overrides
    .filter((o) => target.startsWith(`${normPosix(o.path)}/`))
    .sort((a, b) => normPosix(b.path).length - normPosix(a.path).length)[0];
  if (inherited) {
    return { mode: inherited.mode, own: false, linePrefix: inherited.linePrefix, keyStyle: inherited.keyStyle };
  }
  return { mode: "shared", own: false };
}

/**
 * 切换策略时给已有档案铺底：按当前「全服统一」那份，给每个档案目录写一份初始副本（只补缺，不覆盖）。
 * union 目录/文件 = 原样复制；line-union = 抽出「键行」写成 <名>.key.txt（和上交合并用的同一套取键规则）。
 */
export function seedProfiles(
  ctx: StrategyContext,
  rawPath: string,
  override: StrategyOverride
): { profiles: string[]; files: number } {
  const rel = normPosix(rawPath);
  const src = resolveWithin(ctx.repoRoot, rel);
  const profilesRoot = path.join(ctx.repoRoot, "profiles");
  const result = { profiles: [] as string[], files: 0 };
  if (src === null || !fs.existsSync(src) || !fs.existsSync(profilesRoot)) return result;

  const profileNames = fs
    .readdirSync(profilesRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name);

  for (const profile of profileNames) {
    let wrote = 0;
    if (override.mode === "union") {
      wrote = seedUnion(src, path.join(profilesRoot, profile, ...rel.split("/")));
    } else {
      const dest = resolveWithin(ctx.repoRoot, lineUnionRepoPath(rel, profile));
      if (dest === null) continue;
      wrote = seedKeyFile(src, dest, override.linePrefix ?? "", override.keyStyle ?? "option");
    }
    if (wrote > 0) {
      result.profiles.push(profile);
      result.files += wrote;
    }
  }
  return result;
}

function seedUnion(src: string, dest: string): number {
  let n = 0;
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    for (const de of fs.readdirSync(src, { withFileTypes: true })) {
      if (de.name.startsWith(".")) continue;
      n += seedUnion(path.join(src, de.name), path.join(dest, de.name));
    }
    return n;
  }
  if (fs.existsSync(dest)) return 0; // 已经有各自那份了，不动
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  return 1;
}

/** 从源文件里抽出键行，写成各档案的 .key.txt（已存在就不动）。 */
function seedKeyFile(src: string, dest: string, prefix: string, style: KeyStyle): number {
  if (fs.existsSync(dest) || fs.statSync(src).isDirectory()) return 0;
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const raw of fs.readFileSync(src, "utf-8").split(/\r?\n/)) {
    const line = raw.replace(/\r$/, "");
    const key = keyOfForSeed(line, prefix, style);
    if (key === null || seen.has(key)) continue;
    seen.add(key);
    lines.push(line.trim());
  }
  if (!lines.length) return 0;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, lines.join("\n") + "\n", { encoding: "utf-8" });
  return 1;
}

/** 与 core.ts 里 keyOf 同一套规则（这里单独一份，避免 core 把它导出去变成公共 API）。 */
function keyOfForSeed(line: string, prefix: string, style: KeyStyle): string | null {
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
