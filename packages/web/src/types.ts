// 与 docs/ADMIN_API.md 一一对应的接口形状。字段名/路径以契约为准，不改。

export type ModType = 'both' | 'server' | 'client'
/** mtime / uploadedAt / savedAt 等时间戳：契约写作 "ISO" / ".."，兼容 ISO 字符串或秒/毫秒数 */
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

export interface Overview {
  version: number
  mods: number
  configFiles: number
  repoBytes: number
  lastSubmit?: { at?: TimeLike; profile?: string } | null
  recycle?: { count?: number; bytes?: number } | null
  instance?: { running?: boolean } | null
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

export interface RecycleSettings {
  keepDays: number
  keepBytes: number
  usedBytes?: number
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

export interface SyncPreview {
  target?: { modsDir?: string; configDir?: string } | null
  adds: string[]
  updates: string[]
  removes: string[]
  unchanged: number
  configSkippedAdds?: string[]
  configSkippedRemoves?: string[]
}

export interface InstanceStatus {
  running: boolean
  instance: string
  mcVersion: string
}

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
}

export interface AgentInfo {
  latest?: AgentLatest | null
  clients?: AgentClient[]
}
