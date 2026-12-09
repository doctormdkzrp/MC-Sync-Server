import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { createReadStream } from "node:fs";
import { pathToFileURL } from "node:url";
import Fastify, { FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";

import {
  MAX_SUBMIT_BYTES,
  SERVER_VERSION,
  ServerConfig,
  applyEnvOverrides,
  loadConfig,
  normalizeProfile,
  normalizeRel,
  resolveWebDist,
  resolveWithin,
  validateRel,
} from "./config.js";
import { SyncCore } from "./core.js";
import { decodeRepoRel, requestPathname, safeEqual } from "./netutil.js";
import { AdminStore } from "./admin/store.js";
import { McInstance } from "./admin/mcinstance.js";
import { registerAdmin } from "./admin/routes.js";
import { buildEffectiveDirs } from "./admin/strategy.js";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

export interface BuildOpts {
  logger?: boolean;
  store?: AdminStore;
  instance?: McInstance;
  cfg?: ServerConfig;
  webDist?: string;
}

export { safeEqual, requestPathname, decodeRepoRel } from "./netutil.js";

export function buildApp(core: SyncCore, opts: BuildOpts = {}): FastifyInstance {
  const app = Fastify({
    logger: opts.logger ?? false,
    // 1 GiB 的 body 上限只该给 /submit，不能全站都放开
    bodyLimit: 8 * 1024 * 1024,
    // 反代后面要拿到真实客户端 IP（登录限流用）
    trustProxy: opts.cfg?.admin?.trust_proxy === true,
  });

  app.register(cookie);
  app.register(multipart, { limits: { fileSize: 512 * 1024 * 1024, files: 1, fields: 20 } });

  // 上交接口的原始字节体：认 gzip / octet-stream 等，不做 JSON 解析。
  app.addContentTypeParser(
    ["application/gzip", "application/x-gzip", "application/octet-stream", "application/x-tar"],
    { parseAs: "buffer", bodyLimit: MAX_SUBMIT_BYTES + 1 },
    (_req, body, done) => done(null, body as Buffer)
  );

  // 统一错误出口：路径越界/参数非法必须是 4xx，不能全变成 500。
  app.setErrorHandler((err, request, reply) => {
    const status = (err as any).statusCode ?? (err as any).status;
    const code = (err as any).code;
    const msg = String((err as any).message ?? err);
    if (code === "payload-too-large") {
      return reply.code(413).send({ error: "提交内容解压后过大" });
    }
    if (code === "bad-archive") {
      return reply.code(400).send({ error: msg });
    }
    if (msg === "unsafe-path" || msg === "invalid-path") {
      return reply.code(400).send({ error: "路径不合法" });
    }
    if (msg.startsWith("absolute-path")) {
      return reply.code(400).send({ error: "不允许绝对路径" });
    }
    if (msg.startsWith("parent-traversal")) {
      return reply.code(400).send({ error: "不允许 .. 路径" });
    }
    if (typeof status === "number" && status >= 400 && status < 500) {
      return reply.code(status).send({ error: (err as any).message });
    }
    request.log.error(err);
    // 500 对外不吐内部细节
    return reply.code(500).send({ error: "服务端内部错误" });
  });

  app.get("/health", async () => ({
    ok: true,
    version: core.version,
    serverVersion: SERVER_VERSION,
    protocol: 2,
    pack: core.packInfo().name ?? null,
  }));

  app.get("/api/ping", async () => ({ ok: true }));

  app.get("/manifest", async (request, reply) => {
    const q = request.query as Record<string, unknown>;
    let profile: string;
    try {
      profile = normalizeProfile(q.profile);
    } catch {
      return reply.code(400).send({ error: "invalid profile" });
    }
    // 客户端版本上报（agent 每次拉清单顺手带一下主机名 + 版本 + 平台 + 认到的整合包名）
    if (opts.store) {
      const ver = (request.headers["x-agent-version"] as string) || "";
      const machine = (q.machine as string) || (request.headers["x-agent-machine"] as string) || "";
      if (machine) {
        opts.store.recordClient({
          machine,
          agentVersion: ver,
          profile,
          platform: (request.headers["x-agent-platform"] as string) || undefined,
          packName: (request.headers["x-agent-pack"] as string) || core.packInfo().name,
        });
      }
    }
    const rawRefresh = String(q.refresh ?? "0").toLowerCase();
    const force =
      rawRefresh !== "" && rawRefresh !== "0" && rawRefresh !== "false" && rawRefresh !== "no";
    return core.getManifest(profile, force);
  });

  app.post(
    "/submit",
    {
      bodyLimit: MAX_SUBMIT_BYTES + 1,
      onRequest: (request, reply, done) => {
        const expected = core.token;
        const provided = String(request.headers["x-sync-token"] ?? "");
        if (!expected || !safeEqual(provided, expected)) {
          reply.code(403).send({ error: "invalid or missing token" });
          return;
        }
        done();
      },
    },
    async (request, reply) => {
      const q = request.query as Record<string, unknown>;
      let profile: string;
      try {
        profile = normalizeProfile(q.profile);
      } catch {
        return reply.code(400).send({ error: "invalid profile" });
      }
      const body = request.body as Buffer;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        return reply.code(400).send({ error: "missing or empty body" });
      }
      if (body.length > MAX_SUBMIT_BYTES) {
        return reply.code(413).send({ error: "payload too large" });
      }
      try {
        return reply.code(200).send(core.submit(body, profile));
      } catch (e: any) {
        const code = e?.code;
        if (code === "payload-too-large") {
          return reply.code(413).send({ error: "提交内容解压后过大" });
        }
        if (code === "bad-archive") {
          return reply.code(400).send({ error: String(e.message) });
        }
        request.log.error(e);
        return reply.code(500).send({ error: "internal server error" });
      }
    }
  );

  // 客户端（agent）取包用：公开端点，不需要管理台口令——包里没有秘密。
  if (opts.store) {
    app.get("/agent/version", async (_request, reply) => {
      const meta = opts.store!.agentMeta();
      if (!meta) return reply.code(404).send({ error: "还没有发布 agent 包" });
      return meta;
    });
    app.get("/agent/latest.jar", async (_request, reply) => {
      const p = opts.store!.agentJarPath();
      if (!fs.existsSync(p)) return reply.code(404).send({ error: "还没有发布 agent 包" });
      reply.header("Content-Type", "application/java-archive");
      return reply.send(createReadStream(p));
    });
    // /api/agent/version 由管理台路由注册（免认证白名单里），这里不重复声明。
  }

  if (opts.store && opts.instance && opts.cfg) {
    registerAdmin(app, {
      cfg: opts.cfg,
      core,
      store: opts.store,
      instance: opts.instance,
      webDist: opts.webDist,
    });
  }

  // 取文件 + 管理台前端（SPA）+ 兜底 404
  app.get("/*", async (request, reply) => {
    const pathname = requestPathname(request.raw.url);

    // /f/<path>：只服务清单里出现过的路径
    if (pathname.startsWith("/f/")) {
      const rel = decodeRepoRel(pathname, "/f/");
      if (rel === null) return reply.code(400).send({ error: "路径不合法" });
      if (!core.anyManifestPaths().has(rel)) {
        return reply.code(404).send({ error: "not found" });
      }
      const target = resolveWithin(core.repoRoot, rel);
      if (target === null) {
        return reply.code(400).send({ error: "路径不合法" });
      }
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        return reply.code(404).send({ error: "not found" });
      }
      const st = fs.statSync(target);
      // 版本号就是天然的 ETag：内容变了版本就变，客户端重下即可
      const etag = `"v${core.version}-${st.size}"`;
      reply.header("Content-Type", "application/octet-stream");
      reply.header("Content-Length", String(st.size));
      reply.header("ETag", etag);
      reply.header("Cache-Control", "no-cache");
      if (request.headers["if-none-match"] === etag) return reply.code(304).send();
      const range = request.headers["range"];
      if (typeof range === "string") {
        const m = range.match(/^bytes=(\d*)-(\d*)$/);
        if (m) {
          const start = m[1] ? Number(m[1]) : 0;
          const end = m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
          if (Number.isFinite(start) && Number.isFinite(end) && start <= end && start < st.size) {
            reply.code(206);
            reply.header("Content-Range", `bytes ${start}-${end}/${st.size}`);
            reply.header("Content-Length", String(end - start + 1));
            return reply.send(createReadStream(target, { start, end }));
          }
        }
      }
      return reply.send(createReadStream(target));
    }

    // 未匹配的 /api/* 一律 JSON 404（别掉进 SPA 回退）
    if (pathname.startsWith("/api/")) {
      return reply.code(404).send({ error: "not found" });
    }

    // 管理台前端静态文件 + SPA 回退
    const webDist = opts.webDist;
    if (webDist && fs.existsSync(webDist)) {
      const rel = pathname.replace(/^\/+/, "");
      const candidate = path.resolve(webDist, rel);
      const inside = candidate === webDist || candidate.startsWith(webDist + path.sep);
      if (rel && inside && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        reply.header("Content-Type", MIME[path.extname(candidate).toLowerCase()] ?? "application/octet-stream");
        return reply.send(createReadStream(candidate));
      }
      const index = path.join(webDist, "index.html");
      if (fs.existsSync(index)) {
        reply.header("Content-Type", "text/html; charset=utf-8");
        return reply.send(createReadStream(index));
      }
    }

    return reply.code(404).send({ error: "not found" });
  });

  app.setNotFoundHandler((_request, reply) => {
    reply.code(404).send({ error: "not found" });
  });

  return app;
}

interface Args {
  config?: string;
  host?: string;
  port?: number;
  help?: boolean;
}

function parseArgs(argv: string[]): Args {
  const out: Args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--config" && argv[i + 1]) out.config = argv[++i];
    else if (a === "--host" && argv[i + 1]) out.host = argv[++i];
    else if (a === "--port" && argv[i + 1]) out.port = Number(argv[++i]);
    else if (a === "--help" || a === "-h") out.help = true;
  }
  return out;
}

const USAGE = `用法：mc-sync-server --config <config.json> [--host 0.0.0.0] [--port 38080]

也可以只用环境变量：MCSYNC_CONFIG / MCSYNC_HOST / MCSYNC_PORT
`;

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  const configPath = args.config ?? process.env.MCSYNC_CONFIG;
  if (!configPath) {
    console.error("缺少 --config 参数（或环境变量 MCSYNC_CONFIG）\n" + USAGE);
    return 2;
  }
  let cfg: ServerConfig;
  try {
    cfg = applyEnvOverrides(loadConfig(configPath));
  } catch (e: any) {
    // BOM / 语法错都在这里给人话，不要只丢 "Unexpected token"
    console.error(`无法读取配置文件 ${configPath}：${e.message}`);
    if (/Unexpected token|JSON 解析失败/.test(String(e.message))) {
      console.error("提示：配置文件必须是合法 JSON（不能有注释、不能有尾逗号）。");
    }
    return 2;
  }
  if (!cfg.repo_root) {
    console.error("配置缺少 repo_root，无法启动。");
    return 2;
  }
  if (!fs.existsSync(cfg.repo_root) || !fs.statSync(cfg.repo_root).isDirectory()) {
    console.error(
      `仓库目录不存在：${cfg.repo_root}\n请先创建该目录（例如 mkdir -p ${cfg.repo_root}）后再启动服务。`
    );
    return 2;
  }

  const host = args.host ?? cfg.listen?.host ?? "0.0.0.0";
  const port = args.port ?? cfg.listen?.port ?? 38080;

  let core: SyncCore;
  try {
    core = new SyncCore(cfg);
  } catch (e: any) {
    console.error(`初始化失败：${e.message}`);
    return 2;
  }
  core.setPackInfo(cfg.pack ?? {});

  let store: AdminStore | undefined;
  let instance: McInstance | undefined;
  let webDist: string | undefined;
  if (cfg.admin?.enabled !== false) {
    const stateRoot = path.dirname(path.resolve(cfg.state_file ?? cfg.repo_root));
    const dataDir = cfg.admin?.data_dir ?? path.join(stateRoot, "admin");
    store = new AdminStore(dataDir, core.repoRoot, cfg.admin?.client_only_mods ?? [], cfg.admin);
    instance = new McInstance(cfg, store);
    webDist = resolveWebDist(cfg, import.meta.dirname);

    // 管理台里设的规则 / 策略要在发清单前生效
    const overridden = store.dirRules();
    core.setDirs(
      buildEffectiveDirs({
        base: overridden ?? cfg.dirs ?? [],
        overrides: store.strategies(),
        repoRoot: core.repoRoot,
      })
    );
    const savedPack = store.packInfo();
    if (savedPack && Object.keys(savedPack).length) core.setPackInfo(savedPack);
    // WO-09：管理台设过的 config 白名单要在发清单前生效（随清单下发给 agent）
    const savedWhitelist = store.configWhitelist();
    if (savedWhitelist !== null) core.setConfigWhitelist(savedWhitelist);
  }

  const app = buildApp(core, { store, instance, cfg, webDist });

  try {
    await app.listen({ host, port });
  } catch (e: any) {
    console.error(`启动失败：${e.message}`);
    return 1;
  }
  const addr = app.server.address();
  const boundPort = addr && typeof addr === "object" ? addr.port : port;
  console.log(
    `mc_sync_server v${SERVER_VERSION} 已启动：http://${host}:${boundPort}  仓库=${core.repoRoot}  协议=2  管理台=${
      store ? `开（${webDist}）` : "关"
    }`
  );
  if (store && store.generatedToken) {
    console.log(`\n管理台口令（首次启动自动生成）：${store.generatedToken}`);
    console.log(`已保存到 ${store.adminTokenPath()}，请妥善保存，之后可以在管理台里改。\n`);
  }
  return 0;
}

// 直接运行时入口：成功启动后不要退出（服务本身撑着事件循环），只有失败才退。
const entry = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (entry && import.meta.url === entry) {
  main()
    .then((code) => {
      if (code !== 0) process.exit(code);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
