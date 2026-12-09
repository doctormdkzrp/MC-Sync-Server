// 与管理台接口一一对应的形状，权威定义见 docs/ADMIN_API.md。

export type ModType = 'both' | 'server' | 'client'
/** mtime / uploadedAt / savedAt 等时间戳：兼容 ISO 字符串或秒/毫秒数 */
export type TimeLike = number | string | null | undefined

export interface ModItem {
  file: string
  dir: string
  name: string
  desc: string
  type: ModType
  size: number
  sha256?: string
  mtime?: TimeLike
  uploadedAt?: TimeLike
  hasHistory?: boolean
}

/** 整合包加载器（后端 PUT /api/pack 的白名单） */
export type LoaderKind = 'forge' | 'fabric' | 'neoforge' | 'quilt' | 'vanilla' | 'other'

export interface PackInfo {
  name?: string
  mcVersion?: string
  loader?: LoaderKind
  loaderVersion?: string
  notes?: string
}

/** 「套用整合包模板」下拉项（GET /api/pack 的 presets） */
export interface PackPreset {
  id: string
  name: string
  description: string
}

export interface Overview {
  version: number
  mods: number
  modsTotal?: number
  modsServer?: number
  modsClientOnly?: number
  configFiles: number
  configWhitelist?: number
  updatedAt?: TimeLike | null
  repoBytes: number
  repoFiles?: number
  pack?: PackInfo | null
  lastSubmit?: { at?: TimeLike; profile?: string } | null
  recycle?: { count?: number; bytes?: number } | null
  instance?: { running?: boolean; configured?: boolean } | null
  clients?: number
  clientCount?: number
  clientList?: AgentClient[]
  recentChanges?: { at: TimeLike; summary: string; files: number }[]
  agent?: AgentLatest | null
}

export interface SessionResp {
  authed: boolean
}

export interface DirEntry {
  path: string
  tier?: string
  owner?: string
  mode?: string
  fileCount?: number
  bytes?: number
}

export interface TreeEntry {
  path: string
  name: string
  size: number
  mtime?: TimeLike
  sha256?: string
}

export interface ConfigTreeEntry {
  path: string
  name: string
  /** 目录项（点开它才去读下面那一级） */
  isDir: boolean
  size: number
  /** 目录不给 mtime（省一次系统调用），只有文件有 */
  mtime?: TimeLike
  /** 同步策略：shared=全服统一（默认）/ union=每人一份 / line-union=按项合并 */
  strategy?: StrategyMode
  /** 策略是从上层目录继承来的（不是这一条自己设的） */
  strategyInherited?: boolean
  linePrefix?: string
  keyStyle?: KeyStyle
  /** 后端给的提示：这一条能不能设策略（最终由 overridableDirs 决定，见 Config.vue） */
  canSetStrategy?: boolean
}

export type StrategyMode = 'shared' | 'union' | 'line-union'
/** 按项合并怎么取键：prefix=行以 linePrefix 开头、取第一个 : 或 = 之前；option=取第一个 = 之前 */
export type KeyStyle = 'prefix' | 'option'

export interface StrategyOverride {
  path: string
  mode: Exclude<StrategyMode, 'shared'>
  linePrefix?: string
  keyStyle?: KeyStyle
}

export interface StrategyState {
  overrides: StrategyOverride[]
  /** 当前生效的完整目录规则（含被挖洞的父规则） */
  dirs: Array<Record<string, unknown>>
  /** 哪些顶层目录允许挑策略（全服统一那一类） */
  overridableDirs: string[]
}

export interface StrategyApplyResult {
  ok: boolean
  overrides: StrategyOverride[]
  dirs: Array<Record<string, unknown>>
  seeded: { profiles: string[]; files: number }
  removed: StrategyOverride | null
}

export interface ConfigFile {
  path: string
  content: string
  size: number
  mtime?: TimeLike
  binary: boolean
}

export interface RecycleItem {
  id: string
  path: string
  kind: 'mod' | 'file' | string
  size: number
  deletedAt?: TimeLike
  deletedBy?: string
  note?: string
}

/** GET /api/recycle 的 settings 是 store.settings() + usedBytes（字段名带 recycle 前缀） */
export interface RecycleSettings {
  recycleKeepDays: number
  recycleKeepBytes: number
  usedBytes?: number
  historyKeepDays?: number
  historyKeepBytes?: number
}

export interface HistoryItem {
  id: string
  path: string
  version: number
  size: number
  savedAt?: TimeLike
  savedBy?: string
  note?: string
}

// ---- 目录规则（可配置性核心）：GET/PUT /api/dirs/rules ----

export type RuleTier = 'authoritative' | 'union'
export type RuleOwner = 'both' | 'client' | 'server'
export type RuleMode = 'mirror' | 'union' | 'line-union'

export interface DirRule {
  path: string
  tier: RuleTier
  owner: RuleOwner
  mode: RuleMode
  perAccount?: boolean
  linePrefix?: string
  keyStyle?: KeyStyle
  exclude?: string[]
  localPath?: string
  /** 后端会保留的三个额外开关（接口文档里没有单列，但会存） */
  syncAdds?: boolean
  syncRemoves?: boolean
  topLevelOnly?: boolean
}

export interface RulesState {
  /** 生效规则（已叠加「每人一份 / 按项合并」策略） */
  rules: DirRule[]
  /** config.json 里写的原始规则 */
  fromConfig: DirRule[]
  /** 是否被面板覆盖过（true = 用面板存的规则，false = 直接用 config.json） */
  overridden: boolean
  presets: PackPreset[]
}

export interface RulesCheck {
  ok: boolean
  errors: string[]
  warnings: string[]
  /** 后端规范化后的规则（path 归一化、字段收敛） */
  rules?: DirRule[]
}

export interface RulesSaveResult {
  ok: boolean
  rules: DirRule[]
  warnings: string[]
  overridden: boolean
}

export interface PresetApplyResult {
  ok: boolean
  preset: PackPreset
  rules: DirRule[]
  pack: PackInfo
}

// ---- 系统信息 ----

export interface DriftWarning {
  /** 发现漂移的时间（ISO 8601） */
  detectedAt: string
  /** 给人看的一句话 */
  note: string
}

export interface SystemInfo {
  serverVersion: string
  protocol: number
  node: string
  platform: string
  repoRoot: string
  dataDir: string
  pack?: PackInfo | null
  dirsCount: number
  adminEnabled: boolean
  instanceConfigured?: boolean
  panelConfigured?: boolean
  version?: number
  /** 当前仓库内容指纹（sha256 十六进制） */
  fingerprint?: string
  /** 指纹计算时间 */
  fingerprintAt?: string
  /** 非空 = 本次启动发现库被外部改过、版本号已自动 +1 */
  driftWarning?: DriftWarning | null
}

// ---- 配置白名单：GET/PUT /api/config/whitelist、GET /api/config/diff ----

/** GET /api/config/whitelist（字段名以 docs/ADMIN_API.md 为准） */
export interface ConfigWhitelist {
  /** 生效的白名单条目（相对 config 目录的路径） */
  whitelist: string[]
  effective?: string[]
  source?: 'admin' | 'config' | 'default' | string
  configured?: boolean
  groups?: Record<string, string[]>
}

/** 一条键级差异 */
export interface ConfigDiffEntry {
  key: string
  /** 库里的值（null = 库里没有这个键） */
  before: string | null
  /** 实例上的值（null = 实例上没有这个键） */
  after: string | null
}

/** GET /api/config/diff?path=… */
export interface ConfigDiff {
  path: string
  inWhitelist?: boolean
  whitelistConfigured?: boolean
  instancePath?: string
  repoSize?: number
  repoMtime?: TimeLike
  /** 二进制或非 UTF-8：只做整文件覆盖，changes 为空 */
  binary: boolean
  instanceExists?: boolean
  changes: ConfigDiffEntry[]
  beforeEntries?: number
  afterEntries?: number
  note?: string
}

// ---- 同步到服务端实例：GET /api/sync/preview / POST /api/sync/apply ----

/** 一条目录规则在服务端实例上的差异 */
export interface DirDiff {
  /** 仓库里的目录（或单文件）相对路径 */
  path: string
  /** 实例上的目标绝对路径 */
  target: string
  /** 是否真的会同步（false = 只报告不动作） */
  synced: boolean
  adds: string[]
  updates: string[]
  removes: string[]
  unchanged: number
  /** 不推的：实例上没有对应位置 */
  skippedAdds: string[]
  /** 不删的：实例上独有的文件 */
  skippedRemoves: string[]
  /** 非空 = 这些 skippedRemoves 是被「非 mods 目录不许删」的硬规则拦下来的 */
  removesBlocked?: string
  note?: string
  /** 字节不同、意思一样（模组重写造成的换行/注释/浮点写法差异），不会推 */
  cosmetic: CosmeticItem[]
  cosmeticCount: number
}

/** 一份「看着不一样、其实一样」的文件 */
export interface CosmeticItem {
  path: string
  reason: string
}

/** 一条真正的配置项差异 */
export interface ValueChange {
  key: string
  before: string | null
  after: string | null
}

/** 一份真的要覆盖的文件，附「改了哪几项」与键级影响 */
export interface UpdateDetail {
  path: string
  changes: ValueChange[]
  reasons: string[]
  /** 整份覆盖时按「键」算的后果 */
  impact: {
    /** 实例有、库里没有：推下去会从服务端删掉 */
    removedKeys: number
    /** 库里有、实例没有：推下去会补到服务端 */
    addedKeys: number
    /** 两侧都有但值不同：推下去会改写 */
    changedKeys: number
  }
}

export interface SyncPreview {
  /** false = 没配置服务端实例路径，此时 dirs 为空，不能显示成 0 差异 */
  configured: boolean
  /** 服务端实例根目录（未配置时为空串） */
  instanceRoot: string
  dirs: DirDiff[]
  totals: {
    adds: number
    updates: number
    removes: number
    unchanged: number
    cosmetic: number
    /** 键级影响合计：这次推送会从服务端抹掉 / 补上 / 改写多少配置项 */
    removedKeys: number
    addedKeys: number
    changedKeys: number
  }
  /** 拍平后的路径清单（服务端直接返回，前端省略重新拼） */
  adds: string[]
  updates: string[]
  removes: string[]
  /** 真差异的逐项明细，和 updates 一一对应 */
  updateDetails: UpdateDetail[]
  skippedAdds: string[]
  /** 服务端实例自有的 N 项：不同步、不删除。可以逐条「收进库」 */
  skippedRemoves: string[]
  /** 字节不同但语义相同，不会推 */
  cosmetic: CosmeticItem[]
}

/** 一条「实例上有、与库里不同」的配置，可以整份收进库 */
export interface InboundCandidate {
  path: string
  /** 逐项改动：before = 库里现在的值，after = 实例上的值（也就是要收进去的值） */
  changes: ValueChange[]
  reasons: string[]
  size: number
  mtime: string
  /** false = 实例新增、库里压根没有这个文件 */
  inRepo: boolean
}

export interface InboundScan {
  candidates: InboundCandidate[]
  /** 扫了多少个文件 */
  scanned: number
  elapsedMs: number
  /** 扫了哪几个目录 */
  dirs: string[]
}

export interface InboundApplyResult {
  ok: boolean
  written: string[]
  failed: Array<{ path: string; error: string }>
}

/** 「收进库」的结果（WO-02） */
export interface AdoptResult {
  ok: boolean
  /** 真正写进仓库的路径 */
  adopted: string[]
  /** 仓库里已有同名文件且内容不同，需要 confirm:true 才覆盖 */
  needsConfirm: string[]
  /** 仓库里已有同名文件且内容一致，什么都没做 */
  unchanged: string[]
  failed: Array<{ path: string; error: string }>
  /** 当时的仓库版本号 */
  version?: number
}

export interface SyncApplyResult {
  ok: boolean
  added: number
  updated: number
  removed: number
  /** 失败项（相对路径 + 原因），ok=false 时要列出来 */
  failed: Array<{ path: string; error: string }>
  rolledBack?: boolean
  message?: string
  version?: number
}

export interface InstanceStatus {
  running: boolean
  configured?: boolean
  panelConfigured?: boolean
  instanceRoot?: string
  raw?: unknown
}

// ---- Agent 包与分发 ----

export interface AgentLatest {
  version: string
  sha256?: string
  size?: number
  uploadedAt?: TimeLike
}

export interface AgentClient {
  machine: string
  profile?: string
  agentVersion?: string
  lastSeen?: TimeLike
  /** 与最新发布版本不一致 */
  outdated?: boolean
  platform?: string
  packName?: string
}

export interface AgentInfo {
  latest?: AgentLatest | null
  clients?: AgentClient[]
}
