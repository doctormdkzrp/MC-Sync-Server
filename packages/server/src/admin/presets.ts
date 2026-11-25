import type { DirRule, PackInfo } from "../config.js";

/**
 * 内置整合包模板。
 *
 * 这不是「猜」出来的：每条规则对应一类整合包实际会产生的目录。
 * 原则只有一条 —— **默认只同步「服务端也必须有」的东西**，
 * 客户端私有的（journeymap、screenshots、saves、logs）默认不同步，
 * 需要的人自己加一条 union 规则。
 *
 * **删除权只给 mods**：mods 目录必须严格对齐（多一份 jar 就会导致同 modid 重复、
 * 游戏起不来），所以镜像同步时要能删。其它目录（config、scripts、resourcepacks……）
 * 里既有模组运行时自动生成的文件，也有用户在游戏里改出来的数据，删掉就是不可逆的数据丢失
 * （2026-11-25 事故删掉 7294 个文件）。真正的拦截在 mcinstance.ts 的 diffRule()，
 * 模板里显式写 syncRemoves:false 是为了让保存下来的 config.json 自解释。
 */
export interface PackPreset {
  id: string;
  name: string;
  description: string;
  pack: PackInfo;
  dirs: DirRule[];
}

/**
 * 非 mods 的镜像规则：可新增、可覆盖，**不可删除**。
 * 用工厂函数而不是逐条写字面量，是为了让以后新增的模板规则不可能漏掉 syncRemoves:false。
 */
function mirrorNoDelete(path: string, extra: Partial<DirRule> = {}): DirRule {
  return { path, tier: "authoritative", owner: "both", mode: "mirror", ...extra, syncRemoves: false };
}

/** mods 基本每个整合包都一样：服务端与客户端必须一致，客户端专属的靠 client_only_mods 过滤。 */
const MODS: DirRule = {
  path: "mods",
  tier: "authoritative",
  owner: "both",
  mode: "mirror",
  exclude: ["**/*.disabled", "**/*.part", "**/*.tmp"],
};

const CONFIG: DirRule = mirrorNoDelete("config");

/**
 * 纯客户端 mod 名单：这些 mod 在服务端装上会直接崩服或毫无意义，
 * 同步到服务端实例时必须跳过。写的是 mod 名（不带版本号），比对时服务端会剥版本号。
 */
const CLIENT_ONLY: string[] = [
  // GTNH 常见
  "angelica",
  "unilib",
  "unimixins",
  "mouseTweaks".toLowerCase(),
  "schematica",
  "tcnodetracker",
  "euphoriapatches",
  "notfine",
  "archaicfix",
  "bugtorch",
  "coretweaks",
  "hodgepodge",
  "fastcraft",
  "optifine",
  "shadersmod",
  "dynamiclights",
  "betterfps",
  "fpsplus",
  "neiaddons".toLowerCase(),
  "journeymap",
  "xaerosminimap",
  "wawla".toLowerCase(),
  "custommainmenu",
  "betterloadingscreen",
  "loadingprogress",
  // 现代版本常见
  "embeddium",
  "sodium",
  "iris",
  "rubidium",
  "oculus",
  "entityculling",
  "ferritecore",
  "krypton",
  "lazydfu",
  "cull-leaves",
  "smoothboot",
  "modernfix",
  "immediatelyfast",
  "toastcontrol",
  "controlling",
  "cloth-config",
  "modmenu",
];

export const PACK_PRESETS: PackPreset[] = [
  {
    id: "gtnh",
    name: "GTNH（1.7.10 Forge）",
    description:
      "GregTech: New Horizons 这套老牌的 1.7.10 整合包。除了 mods/config，还有 scripts、resourcepacks；客户端侧只把 JourneyMap 路径点和蓝图设成每人一份。",
    pack: { name: "GTNH", mcVersion: "1.7.10", loader: "forge", loaderVersion: "", notes: "", clientOnlyMods: CLIENT_ONLY },
    dirs: [
      MODS,
      CONFIG,
      mirrorNoDelete("scripts"),
      mirrorNoDelete("resourcepacks"),
      mirrorNoDelete("resources"),
      { path: "journeymap", tier: "union", owner: "client", mode: "union", perAccount: true },
      { path: "schematics", tier: "union", owner: "client", mode: "union", perAccount: true },
      {
        path: "options.txt",
        tier: "union",
        owner: "client",
        mode: "line-union",
        linePrefix: "key_",
        keyStyle: "prefix",
        perAccount: true,
      },
    ],
  },
  {
    id: "forge-modern",
    name: "Forge / NeoForge（1.16+）",
    description:
      "1.16 以后的 Forge 系整合包。多出 defaultconfigs（模组默认配置，服务端也要）与 kubejs（脚本）。",
    pack: { name: "Forge 整合包", mcVersion: "1.20.1", loader: "forge", loaderVersion: "", notes: "", clientOnlyMods: CLIENT_ONLY },
    dirs: [
      MODS,
      CONFIG,
      mirrorNoDelete("defaultconfigs"),
      mirrorNoDelete("kubejs"),
      mirrorNoDelete("scripts"),
      mirrorNoDelete("resourcepacks"),
      mirrorNoDelete("serverconfig", { owner: "server" }),
      { path: "saves", tier: "union", owner: "client", mode: "union", perAccount: true },
      { path: "journeymap", tier: "union", owner: "client", mode: "union", perAccount: true },
      {
        path: "options.txt",
        tier: "union",
        owner: "client",
        mode: "line-union",
        linePrefix: "",
        keyStyle: "option",
        perAccount: true,
      },
    ],
  },
  {
    id: "fabric",
    name: "Fabric / Quilt",
    description:
      "Fabric 与 Quilt 共用一套目录习惯。config 之外重点同步 defaultconfigs（模组默认值）。",
    pack: { name: "Fabric 整合包", mcVersion: "1.21.1", loader: "fabric", loaderVersion: "", notes: "", clientOnlyMods: CLIENT_ONLY },
    dirs: [
      MODS,
      CONFIG,
      mirrorNoDelete("defaultconfigs"),
      mirrorNoDelete("datapacks"),
      mirrorNoDelete("resourcepacks"),
      { path: "saves", tier: "union", owner: "client", mode: "union", perAccount: true },
      { path: "journeymap", tier: "union", owner: "client", mode: "union", perAccount: true },
      {
        path: "options.txt",
        tier: "union",
        owner: "client",
        mode: "line-union",
        linePrefix: "",
        keyStyle: "option",
        perAccount: true,
      },
    ],
  },
  {
    id: "vanilla-ish",
    name: "轻改（只 mods + config）",
    description: "只要服务端和客户端 mod 与配置一致就够了的场景。规则最少，出错面也最小。",
    pack: { name: "轻改整合包", mcVersion: "1.20.1", loader: "other", loaderVersion: "", notes: "", clientOnlyMods: CLIENT_ONLY },
    dirs: [
      MODS,
      CONFIG,
      { path: "options.txt", tier: "union", owner: "client", mode: "line-union", linePrefix: "", keyStyle: "option", perAccount: true },
    ],
  },
  {
    id: "minimal",
    name: "极简（只有 mods）",
    description: "只同步 mods 目录。配置各机器自己管。适合先跑通链路，再一条条加目录。",
    pack: { name: "极简配置", mcVersion: "", loader: "other", loaderVersion: "", notes: "", clientOnlyMods: CLIENT_ONLY },
    dirs: [MODS],
  },
];

export function findPreset(id: string): PackPreset | undefined {
  return PACK_PRESETS.find((p) => p.id === id);
}
