import * as crypto from "node:crypto";

import { normalizeRel, validateRel } from "./config.js";

/**
 * 定长时间比较。
 * 长度不同也照走一次等长比较，避免靠「提前返回」把 token 长度泄出去。
 */
export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf-8");
  const bb = Buffer.from(b, "utf-8");
  if (ba.length !== bb.length) {
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * 从任意形态的请求行里取出 pathname。
 *
 * 关键：HTTP 允许 absolute-form 请求行（`GET http://host/api/x HTTP/1.1`），
 * 此时 Fastify 的 `request.raw.url` 是整串 URL。直接用
 * `raw.url.startsWith("/api/")` 判断会让这类请求跳过认证钩子 —— 这是审计里
 * 实测能写穿配置的 P0。统一在这里规范化，认证与路由都用同一个口径。
 */
export function requestPathname(rawUrl: string | undefined): string {
  const raw = rawUrl ?? "/";
  let p = raw;
  try {
    p = new URL(raw, "http://placeholder.invalid").pathname;
  } catch {
    p = raw.split("?")[0].split("#")[0];
  }
  if (!p.startsWith("/")) p = `/${p}`;
  return p;
}

/** 取客户端 IP：只有信任反代时才看 X-Forwarded-For。 */
export function clientIpOf(
  trustProxy: boolean,
  forwardedFor: string | string[] | undefined,
  socketIp: string
): string {
  if (trustProxy) {
    const xf = Array.isArray(forwardedFor) ? forwardedFor[0] : forwardedFor;
    if (typeof xf === "string" && xf) return xf.split(",")[0].trim();
  }
  return socketIp || "unknown";
}

/**
 * 取仓库内文件时用的相对路径规范化：先解一遍 URI 编码再折叠 `..`。
 * 仓库里的文件名本身可以带 `%`，但绝不能靠编码逃出仓库根——逃逸判定统一在
 * validateRel + resolveWithin 里，这里只负责解一次码。
 */
export function decodeRepoRel(pathname: string, prefix: string): string | null {
  let raw = pathname.slice(prefix.length);
  try {
    raw = decodeURIComponent(raw);
  } catch {
    return null; // 畸形转义（`/f/%zz` 之类）
  }
  const norm = normalizeRel(raw);
  if (validateRel(norm) !== null) return null;
  return norm;
}
