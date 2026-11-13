/**
 * 交互式初始化：`npm run setup`（在 packages/server 下）。
 *
 * 目标是让「不懂命令行的人也能把服务端跑起来」：
 * 问几个问题 → 生成 config.json → 建目录 → 生成两个 token → 打印下一步命令。
 * 全程不联网、不改系统、不写注册表；已存在的 config 会先备份而不是直接覆盖。
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline/promises";

import { DirRule, PackInfo, ServerConfig } from "../config.js";
import { PACK_PRESETS, findPreset } from "../admin/presets.js";

const DEFAULT_PORT = 38080;

interface Answers {
  configPath: string;
  repoRoot: string;
  dataDir: string;
  port: number;
  host: string;
  presetId: string;
  packName: string;
  mcVersion: string;
  loader: string;
  useMcs: boolean;
}

function randomToken(bytes = 18): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

function rand4(): string {
  return crypto.randomBytes(2).toString("hex");
}

function expandHome(p: string): string {
  if (p.startsWith("~/") || p === "~") {
    const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
    return path.join(home, p.slice(1));
  }
  return path.resolve(p);
}

function parseArgs(argv: string[]): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      out[key] = next;
      i++;
    } else {
      out[key] = true;
    }
  }
  return out;
}

function help(): void {
  console.log(`用法：npm run setup [-- 选项]

生成一份可直接启动的 config.json，并建好目录、token 文件。

选项：
  --config <路径>      配置文件写到哪（默认 ./config.json）
  --repo <路径>        仓库根目录，同步文件的落地处（默认 ./repo）
  --data <路径>        运行数据目录（默认 ./data）
  --port <端口>        监听端口（默认 ${DEFAULT_PORT}）
  --host <地址>        监听地址（默认 0.0.0.0）
  --preset <id>        目录规则预设：${PACK_PRESETS.map((p) => p.id).join(" / ")}
  --pack-name <名字>   整合包名，客户端会看到
  --mc-version <版本>  Minecraft 版本，如 1.7.10
  --loader <加载器>    forge / fabric / neoforge / quilt / vanilla
  --mcs                同时配置 MCSManager 面板对接（会再问几项）
  --yes                全部用默认值，不提问
  --force              目标文件已存在时直接覆盖（默认备份）
  --help               显示这段说明
`);
}

/** 无 TTY / --yes 时的默认答案。 */
function defaults(args: Record<string, string | true>): Answers {
  return {
    configPath: expandHome(String(args.config ?? "./config.json")),
    repoRoot: expandHome(String(args.repo ?? "./repo")),
    dataDir: expandHome(String(args.data ?? "./data")),
    port: Number(args.port ?? DEFAULT_PORT),
    host: String(args.host ?? "0.0.0.0"),
    presetId: String(args.preset ?? "gtnh"),
    packName: String(args["pack-name"] ?? "我的整合包"),
    mcVersion: String(args["mc-version"] ?? "1.7.10"),
    loader: String(args.loader ?? "forge"),
    useMcs: args.mcs === true,
  };
}

async function askAll(args: Record<string, string | true>, initial: Answers): Promise<Answers> {
  if (args.yes === true || !process.stdin.isTTY) return initial;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (q: string, def: string): Promise<string> => {
    const a = (await rl.question(`${q}${def ? `（默认 ${def}）` : ""}：`)).trim();
    return a || def;
  };
  try {
    console.log("\n=== mc-sync 服务端初始化 ===\n直接回车表示用括号里的默认值。\n");
    const presetIds = PACK_PRESETS.map((p) => p.id).join(" / ");
    const out: Answers = { ...initial };
    out.presetId = await ask(`目录规则预设 [${presetIds}]`, initial.presetId);
    out.packName = await ask("整合包名（客户端会看到）", initial.packName);
    out.mcVersion = await ask("Minecraft 版本", initial.mcVersion);
    out.loader = await ask("加载器（forge/fabric/neoforge/quilt/vanilla）", initial.loader);
    out.repoRoot = expandHome(await ask("仓库目录（同步文件放这里）", initial.repoRoot));
    out.dataDir = expandHome(await ask("数据目录（版本历史/回收站/口令）", initial.dataDir));
    out.configPath = expandHome(await ask("配置文件路径", initial.configPath));
    out.port = Number(await ask("监听端口", String(initial.port)));
    out.host = await ask("监听地址（0.0.0.0 = 局域网可访问）", initial.host);
    const mcs = await ask("要对接 MCSManager 面板吗？(y/N)", initial.useMcs ? "y" : "n");
    out.useMcs = /^y/i.test(mcs);
    return out;
  } finally {
    rl.close();
  }
}

interface McsAnswers {
  baseUrl: string;
  apiKey: string;
  daemonId: string;
  instanceUuid: string;
  instanceRoot: string;
}

async function askMcs(args: Record<string, string | true>): Promise<McsAnswers | null> {
  const presetAll: McsAnswers = {
    baseUrl: String(args["mcs-url"] ?? ""),
    apiKey: String(args["mcs-key"] ?? ""),
    daemonId: String(args["mcs-daemon"] ?? ""),
    instanceUuid: String(args["mcs-instance"] ?? ""),
    instanceRoot: String(args["mcs-root"] ?? ""),
  };
  if (args.yes === true || !process.stdin.isTTY) return presetAll.baseUrl ? presetAll : null;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (q: string, def = ""): Promise<string> => {
    const a = (await rl.question(`${q}${def ? `（默认 ${def}）` : ""}：`)).trim();
    return a || def;
  };
  try {
    console.log("\n--- MCSManager 面板 ---\n留空表示先不接，之后也能在管理台里改。\n");
    const baseUrl = await ask("面板地址，如 http://127.0.0.1:23333");
    if (!baseUrl) return null;
    const apiKey = await ask("API 密钥（面板里生成）");
    const daemonId = await ask("守护进程 ID（daemonId）");
    const instanceUuid = await ask("实例 UUID");
    const instanceRoot = await ask("该实例在磁盘上的根目录（知道就填，能省掉面板 API）");
    return { baseUrl, apiKey, daemonId, instanceUuid, instanceRoot };
  } finally {
    rl.close();
  }
}

function buildConfig(a: Answers, mcs: McsAnswers | null): ServerConfig {
  const preset = findPreset(a.presetId) ?? findPreset("gtnh")!;
  const dirs: DirRule[] = preset.dirs.map((d) => ({ ...d }));
  const cfg: ServerConfig = {
    repo_root: a.repoRoot,
    state_file: path.join(a.dataDir, "state.json"),
    snapshot_dir: path.join(a.dataDir, "snapshots"),
    snapshot_keep: 20,
    listen: { host: a.host, port: a.port },
    submit_token_file: path.join(a.dataDir, "submit.token"),
    dirs,
    pack: {
      ...preset.pack,
      name: a.packName,
      mcVersion: a.mcVersion,
      loader: a.loader as PackInfo["loader"],
    },
    admin: {
      enabled: true,
      token_file: path.join(a.dataDir, "admin.token"),
      data_dir: path.join(a.dataDir, "admin"),
      config_dirs: ["config"],
      web_dist: "",
      client_only_mods: preset.pack.clientOnlyMods ?? [],
    },
  };
  if (mcs) {
    cfg.mcs = {
      baseUrl: mcs.baseUrl,
      apiKey: mcs.apiKey,
      daemonId: mcs.daemonId,
      instanceUuid: mcs.instanceUuid,
      instanceRoot: mcs.instanceRoot || undefined,
    };
  }
  return cfg;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help === true) {
    help();
    return 0;
  }
  const initial = defaults(args);
  const a = await askAll(args, initial);
  const mcs = a.useMcs ? await askMcs(args) : null;
  const cfg = buildConfig(a, mcs);

  // 目标已存在：先备份，别把用户手上的配置直接冲掉
  if (fs.existsSync(a.configPath) && args.force !== true) {
    const bak = `${a.configPath}.bak-${Date.now()}`;
    fs.copyFileSync(a.configPath, bak);
    console.log(`已存在的配置先备份到：${bak}`);
  }

  const dataAdminDir = cfg.admin?.data_dir ?? path.join(a.dataDir, "admin");
  for (const d of [a.repoRoot, a.dataDir, dataAdminDir, cfg.snapshot_dir,
    path.join(a.dataDir, "mcs-backup"), path.join(a.dataDir, "admin", "recycle"),
    path.join(a.dataDir, "admin", "history"), path.join(a.dataDir, "admin", "agent")]) {
    if (d) fs.mkdirSync(d, { recursive: true });
  }
  for (const rule of cfg.dirs ?? []) {
    fs.mkdirSync(path.join(a.repoRoot, ...rule.path.split("/")), { recursive: true });
  }
  fs.mkdirSync(path.join(a.repoRoot, "profiles"), { recursive: true });

  // token 只写一次，已存在就留着（否则每次 setup 都会把客户端踢掉）
  const writeToken = (p: string): string => {
    if (fs.existsSync(p)) {
      const old = fs.readFileSync(p, "utf-8").split(/\r?\n/)[0].trim();
      if (old) return old;
    }
    const t = randomToken();
    fs.writeFileSync(p, t + "\n", { encoding: "utf-8", mode: 0o600 });
    return t;
  };
  const submitTokenFile = cfg.submit_token_file ?? path.join(a.dataDir, "submit.token");
  const adminTokenFile = cfg.admin?.token_file ?? path.join(a.dataDir, "admin.token");
  const submitToken = writeToken(submitTokenFile);
  const adminToken = writeToken(adminTokenFile);

  fs.mkdirSync(path.dirname(a.configPath), { recursive: true });
  fs.writeFileSync(a.configPath, JSON.stringify(cfg, null, 2) + "\n", "utf-8");

  console.log(`
=== 完成 ===

配置文件    ${a.configPath}
仓库目录    ${a.repoRoot}
数据目录    ${a.dataDir}
管理台口令  ${adminToken}
提交口令    ${submitToken}

口令也写在：
  ${adminTokenFile}
  ${submitTokenFile}

启动（在本目录下）：
  npm run build
  npm start -- --config "${a.configPath}"

然后浏览器打开：http://127.0.0.1:${a.port}/
客户端接入：管理台「Agent 包」页有一行安装命令，复制到客户端机器上跑即可。
`);
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error("初始化失败：", err?.message ?? err);
    process.exit(1);
  });
