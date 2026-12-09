#!/usr/bin/env node
/**
 * 从 NAS 上的 `apply_config.py` 提取「改过哪些 config 文件」，生成 WO-09 的初始白名单。
 *
 * 用法：
 *   node scripts/seed-whitelist.mjs --apply-config <apply_config.py> [--out whitelist.json]
 *   node scripts/seed-whitelist.mjs --apply-config <apply_config.py> --put http://127.0.0.1:38081 --token <admin token>
 *
 * 输出是 JSON：`["GregTech/GregTech.cfg", ...]`（相对 config 目录、按一级目录排序）。
 * 脚本只做「取值 + 归一」，不做校验以外的推断：读不到文件就直接报错退出，
 * 免得悄悄生成一份空白名单把 E3 的 config 同步全关掉。
 */

import * as fs from "node:fs";
import * as path from "node:path";

const SCRIPT_HINT = `用法:
  node scripts/seed-whitelist.mjs --apply-config <apply_config.py> [--out <whitelist.json>]
  node scripts/seed-whitelist.mjs --apply-config <apply_config.py> --put <serverUrl> --token <adminToken>
`;

/** 极简参数解析：只支持 `--k v` 与 `--k=v`。 */
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const eq = token.indexOf("=");
    if (eq > 0) {
      out[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      out[token.slice(2)] = true;
      continue;
    }
    out[token.slice(2)] = next;
    i++;
  }
  return out;
}

/**
 * 从 python 源码里抓 `CFG_PATCHES = { ... }` / `INI_PATCHES = { ... }` 的键。
 * 只认「处于给定字典名作用域内、以引号开头、以 `:` 结尾」的行——
 * 不解析嵌套的 key/value 内容，那是 apply_config.py 自己的事。
 */
export function extractConfigPaths(source) {
  const names = ["CFG_PATCHES", "INI_PATCHES"];
  const lines = source.split(/\r?\n/);
  const found = new Set();
  let depth = 0;
  let inDict = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!inDict) {
      const start = names.map((n) => new RegExp(`^${n}\\s*=\\s*\\{`)).find((re) => re.test(trimmed));
      if (start) {
        inDict = true;
        depth = 1;
      }
      continue;
    }
    if (trimmed.startsWith("#")) continue;
    // 字典键：`"GregTech/x.cfg": {` 或 `'GregTech/x.cfg': {`
    const key = trimmed.match(/^["']([^"']+)["']\s*:\s*\{/);
    if (key) {
      found.add(key[1]);
      depth++;
      continue;
    }
    if (trimmed.startsWith("}")) {
      // 可能是内层字典的收尾（depth-- 后仍 >0），也可能是外层收尾
      depth--;
      if (depth <= 0) {
        inDict = false;
        depth = 0;
      }
    }
  }
  return [...found];
}

/** 归一成「相对 config 目录的 POSIX 路径」：去前导 config/、反斜杠、重复斜杠。 */
export function normalizeEntry(raw) {
  let p = String(raw).replace(/\\/g, "/").trim();
  while (p.startsWith("./")) p = p.slice(2);
  p = p.replace(/\/{2,}/g, "/");
  if (p.startsWith("config/")) p = p.slice("config/".length);
  return p.replace(/^\/+/, "");
}

/** 按一级目录（没有目录的就是文件名本身）分组排序，输出稳定。 */
export function sortEntries(list) {
  return [...new Set(list)].sort((a, b) => {
    const da = a.includes("/") ? a.slice(0, a.indexOf("/")) : "";
    const db = b.includes("/") ? b.slice(0, b.indexOf("/")) : "";
    if (da !== db) return da < db ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

async function putWhitelist(serverUrl, token, whitelist) {
  const url = serverUrl.replace(/\/+$/, "") + "/api/config/whitelist";
  const res = await fetch(url, {
    method: "PUT",
    headers: { "content-type": "application/json", cookie: `mcsync_admin=${token}` },
    body: JSON.stringify({ whitelist }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`PUT ${url} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.h) {
    process.stdout.write(SCRIPT_HINT);
    return;
  }
  const applyConfig = args["apply-config"] || args.applyConfig;
  if (!applyConfig) {
    process.stderr.write("缺少 --apply-config <apply_config.py>\n" + SCRIPT_HINT);
    process.exit(2);
  }
  const abs = path.resolve(String(applyConfig));
  if (!fs.existsSync(abs)) {
    process.stderr.write(`读不到 ${abs}：白名单通常来自 NAS 的 /opt/data/gtnh-addons/config-delta/，请确认路径\n`);
    process.exit(2);
  }
  const entries = sortEntries(extractConfigPaths(fs.readFileSync(abs, "utf-8")).map(normalizeEntry).filter(Boolean));
  if (!entries.length) {
    process.stderr.write(`在 ${abs} 里没找到 CFG_PATCHES / INI_PATCHES 的条目，白名单为空——不写出去\n`);
    process.exit(1);
  }

  const out = args.out ? path.resolve(String(args.out)) : null;
  const json = JSON.stringify(entries, null, 2) + "\n";
  if (out) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, json, "utf-8");
    process.stdout.write(`写了 ${entries.length} 条到 ${out}\n`);
  } else if (!args.put) {
    process.stdout.write(json);
  }

  if (args.put) {
    const token = args.token || process.env.MCSYNC_ADMIN_TOKEN;
    if (!token) {
      process.stderr.write("--put 需要 --token 或环境变量 MCSYNC_ADMIN_TOKEN\n");
      process.exit(2);
    }
    const result = await putWhitelist(String(args.put), String(token), entries);
    process.stdout.write(`已灌到服务端：${entries.length} 条，服务端现有 ${(result.whitelist || []).length} 条\n`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
if (isMain) {
  main().catch((err) => {
    process.stderr.write(String(err && err.stack ? err.stack : err) + "\n");
    process.exit(1);
  });
}
