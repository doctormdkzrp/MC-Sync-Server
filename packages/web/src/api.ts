// 统一接口封装：fetch + credentials:'include' + 统一错误处理。
// 路径/字段严格按 docs/ADMIN_API.md。
import type {
  AdoptResult,
  AgentInfo,
  AgentLatest,
  ConfigDiff,
  ConfigFile,
  ConfigTreeEntry,
  ConfigWhitelist,
  DirEntry,
  DirRule,
  HistoryItem,
  InboundApplyResult,
  InboundScan,
  InstanceStatus,
  ModItem,
  Overview,
  PackInfo,
  PackPreset,
  PresetApplyResult,
  RecycleItem,
  RecycleSettings,
  RulesCheck,
  RulesSaveResult,
  RulesState,
  SessionResp,
  StrategyApplyResult,
  StrategyMode,
  KeyStyle,
  StrategyState,
  SyncApplyResult,
  SyncPreview,
  SystemInfo,
  TimeLike,
  TreeEntry,
} from './types'

export const API_BASE = '/api'

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

let unauthorizedHandler: (() => void) | null = null
/** 收到 401 时回调（router 里注册：清会话状态并跳登录页） */
export function setUnauthorizedHandler(fn: () => void): void {
  unauthorizedHandler = fn
}

async function parseResponse<T>(res: Response): Promise<T> {
  if (res.status === 401) {
    if (unauthorizedHandler) unauthorizedHandler()
    throw new ApiError(401, '未登录或登录已过期，请重新登录')
  }
  const ctype = res.headers.get('content-type') || ''
  if (!res.ok) {
    let msg = `请求失败（HTTP ${res.status}）`
    if (ctype.includes('application/json')) {
      try {
        const data: unknown = await res.json()
        if (data && typeof data === 'object' && 'error' in data) {
          const e = (data as { error?: unknown }).error
          if (typeof e === 'string' && e) msg = e
        }
      } catch {
        /* 保底用 HTTP 状态文案 */
      }
    }
    throw new ApiError(res.status, msg)
  }
  if (ctype.includes('application/json')) {
    return (await res.json()) as T
  }
  return (await res.text()) as unknown as T
}

async function rawFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const opts: RequestInit = { credentials: 'include', ...init }
  if (opts.body != null && !(opts.body instanceof FormData)) {
    opts.headers = { 'Content-Type': 'application/json', ...(init.headers || {}) }
  }
  let res: Response
  try {
    res = await fetch(API_BASE + path, opts)
  } catch {
    throw new ApiError(0, '无法连接服务器（网络错误）')
  }
  if (!res.ok) {
    // 复用统一错误解析：401 会走 unauthorizedHandler，其余按 {error} 取文案
    await parseResponse<unknown>(res)
  }
  return res
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  return parseResponse<T>(await rawFetch(path, init))
}

const get = <T>(p: string): Promise<T> => request<T>(p)
const post = <T>(p: string, body?: unknown): Promise<T> =>
  request<T>(p, body === undefined ? { method: 'POST' } : { method: 'POST', body: JSON.stringify(body) })
const put = <T>(p: string, body: unknown): Promise<T> => request<T>(p, { method: 'PUT', body: JSON.stringify(body) })
const patch = <T>(p: string, body: unknown): Promise<T> => request<T>(p, { method: 'PATCH', body: JSON.stringify(body) })
const del = <T>(p: string): Promise<T> => request<T>(p, { method: 'DELETE' })
const upload = <T>(p: string, fd: FormData): Promise<T> => request<T>(p, { method: 'POST', body: fd })
/** 二进制下载：走同一套 401/错误处理，避免直链在未登录时弹出裸 JSON */
const getBlob = async (p: string): Promise<Blob> => (await rawFetch(p)).blob()

const q = (s: string): string => encodeURIComponent(s)
const qs = (params: Record<string, string | undefined>): string => {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v) p.set(k, v)
  const s = p.toString()
  return s ? `?${s}` : ''
}

/** 触发浏览器下载（blob 已经拿到，不用再带认证） */
export function saveBlob(blob: Blob, filename: string): void {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

export type AgentOs = 'windows' | 'linux'

export const api = {
  // —— 认证 ——
  session: () => get<SessionResp>('/session'),
  login: (token: string) => post<{ ok: boolean }>('/login', { token }),
  logout: () => post<{ ok: boolean }>('/logout'),

  // —— 系统信息 / 整合包 ——
  system: () => get<SystemInfo>('/system'),
  pack: () => get<{ pack: PackInfo; presets: PackPreset[] }>('/pack'),
  savePack: (body: PackInfo) => put<{ ok: boolean; pack: PackInfo }>('/pack', body),

  // —— 目录规则（可配置性核心）——
  rules: () => get<RulesState>('/dirs/rules'),
  validateRules: (rules: DirRule[]) => post<RulesCheck>('/dirs/rules/validate', { rules }),
  saveRules: (rules: DirRule[] | null) => put<RulesSaveResult>('/dirs/rules', { rules }),
  resetRules: () => post<RulesSaveResult>('/dirs/rules/reset'),
  applyPreset: (id: string, apply = true) =>
    post<PresetApplyResult>('/dirs/rules/preset', { id, apply }),

  // —— 总览 ——
  overview: () => get<Overview>('/overview'),

  // —— Mods ——
  mods: (search?: string, type?: string) => get<{ items: ModItem[] }>(`/mods${qs({ q: search, type })}`),
  patchMod: (file: string, body: Partial<Pick<ModItem, 'name' | 'desc' | 'type'>>) =>
    patch<{ item: ModItem }>(`/mods/${q(file)}`, body),
  deleteMod: (file: string) => del<{ ok: boolean; recycleId: string }>(`/mods/${q(file)}`),
  uploadMod: (fd: FormData) =>
    upload<{ item: ModItem; detected: { name?: string; desc?: string } }>('/mods/upload', fd),

  // —— 其它目录 ——
  dirs: () => get<{ dirs: DirEntry[] }>('/dirs'),
  tree: (dir: string) => get<{ dir: string; entries: TreeEntry[] }>(`/tree?dir=${q(dir)}`),
  uploadToDir: (fd: FormData) => upload<{ ok: boolean; path: string }>('/dirs/upload', fd),
  deleteDirFile: (path: string) => del<{ ok: boolean; recycleId: string }>(`/dirs/file?path=${q(path)}`),

  // —— Config 在线编辑 ——
  // 树按目录懒加载：不传 path = 顶层，传 path = 该目录下的直接子项。
  configTree: (path?: string) =>
    get<{ path: string; entries: ConfigTreeEntry[] }>(`/config/tree${qs({ path })}`),
  configFile: (path: string) => get<ConfigFile>(`/config/file?path=${q(path)}`),
  saveConfigFile: (path: string, content: string, push = false) =>
    put<{ ok: boolean; historyId: string; pushed?: { ok: boolean; message: string } }>('/config/file', {
      path,
      content,
      push,
    }),

  // —— 配置白名单与键级差异（WO-13 同步设置页）——
  configWhitelist: () => get<ConfigWhitelist>('/config/whitelist'),
  /** null = 清空面板覆盖、跟随配置文件 */
  saveConfigWhitelist: (whitelist: string[] | null) =>
    put<{ ok: boolean } & ConfigWhitelist>('/config/whitelist', { whitelist }),
  configDiff: (path: string) => get<ConfigDiff>(`/config/diff?path=${q(path)}`),

  // —— Config 同步策略：全服统一 / 每人一份 / 按项合并 ——
  configStrategy: () => get<StrategyState>('/config/strategy'),
  setConfigStrategy: (body: {
    path: string
    mode: StrategyMode
    linePrefix?: string
    keyStyle?: KeyStyle
  }) => put<StrategyApplyResult>('/config/strategy', body),

  // —— 回收站 ——
  recycle: () => get<{ items: RecycleItem[]; settings: RecycleSettings }>('/recycle'),
  restoreRecycle: (id: string) => post<{ ok: boolean; path: string }>(`/recycle/${q(id)}/restore`),
  deleteRecycle: (id: string) => del<{ ok: boolean }>(`/recycle/${q(id)}`),
  purgeRecycle: () => post<{ ok: boolean; removed: number }>('/recycle/purge'),
  // 后端返回整个 recyclePayload()（settings 带 usedBytes），前端可直接回填
  saveRecycleSettings: (keepDays: number, keepBytes: number) =>
    put<{ items: RecycleItem[]; settings: RecycleSettings }>('/recycle/settings', { keepDays, keepBytes }),

  // —— 版本历史 ——
  history: (path: string) => get<{ items: HistoryItem[] }>(`/history?path=${q(path)}`),
  /** 历史版本内容（二进制流，走统一 401 处理） */
  historyContent: (id: string) => getBlob(`/history/${q(id)}/content`),
  restoreHistory: (id: string) => post<{ ok: boolean; path: string }>(`/history/${q(id)}/restore`),

  // —— 清单刷新 / 同步 / 实例 ——
  manifestRefresh: () => post<{ ok: boolean; version: number }>('/manifest/refresh'),
  syncPreview: () => get<SyncPreview>('/sync/preview'),
  /** 实例上有、库里没有或不一样的配置（用户在游戏里改过的东西） */
  syncInbound: () => get<InboundScan>('/sync/inbound'),
  /** 把选中的候选写回权威库 */
  syncInboundApply: (paths: string[]) => post<InboundApplyResult & { version?: number }>('/sync/inbound/apply', { paths }),
  // 未配置实例时后端返回非 200 + {ok:false,message}，失败时还有 failed 列表——
  // 这些信息都在 body 里，比状态码有用，所以这一条不走 request()。
  syncApply: async (): Promise<SyncApplyResult> => {
    let res: Response
    try {
      res = await fetch(`${API_BASE}/sync/apply`, { method: 'POST', credentials: 'include' })
    } catch {
      throw new ApiError(0, '无法连接服务器（网络错误）')
    }
    if (res.status === 401) {
      if (unauthorizedHandler) unauthorizedHandler()
      throw new ApiError(401, '未登录或登录已过期，请重新登录')
    }
    const ctype = res.headers.get('content-type') || ''
    if (ctype.includes('application/json')) {
      const data = (await res.json()) as SyncApplyResult
      if (data && typeof data === 'object' && typeof data.ok === 'boolean') return data
    }
    throw new ApiError(res.status, `同步失败（HTTP ${res.status}）`)
  },
  instanceStatus: () => get<InstanceStatus>('/instance/status'),
  instanceRestart: () => post<{ ok: boolean; message: string }>('/instance/restart'),
  // 收进库：部分失败也要看得见具体哪几条，所以不走 request()（它会整条抛错）
  adopt: async (paths: string[], confirm = false): Promise<AdoptResult> => {
    let res: Response
    try {
      res = await fetch(`${API_BASE}/instance/adopt`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths, confirm }),
      })
    } catch {
      throw new ApiError(0, '无法连接服务器（网络错误）')
    }
    if (res.status === 401) {
      if (unauthorizedHandler) unauthorizedHandler()
      throw new ApiError(401, '未登录或登录已过期，请重新登录')
    }
    const ctype = res.headers.get('content-type') || ''
    if (ctype.includes('application/json')) {
      const data = (await res.json()) as AdoptResult & { error?: string }
      if (data && typeof data.ok === 'boolean') return data
      throw new ApiError(res.status, data.error || `请求失败（HTTP ${res.status}）`)
    }
    throw new ApiError(res.status, `请求失败（HTTP ${res.status}）`)
  },

  // —— Agent 包与分发 ——
  agent: () => get<AgentInfo>('/agent'),
  agentClients: () => get<{ clients: AgentInfo['clients'] }>('/agent/clients'),
  deleteAgentClient: (machine: string) => del<{ ok: boolean }>(`/agent/clients/${q(machine)}`),
  uploadAgent: (fd: FormData) => upload<{ ok: boolean; latest: AgentLatest }>('/agent/upload', fd),
  /** agent jar（二进制流，走统一 401 处理） */
  agentJar: () => getBlob('/agent/download'),
  /** 预启动脚本原文（text/plain） */
  agentPrelaunch: (os: AgentOs) => get<string>(`/agent/prelaunch${qs({ os })}`),
  /** 一键安装脚本原文（text/plain） */
  agentInstall: (os: AgentOs) => get<string>(`/agent/install${qs({ os })}`),
}

export type { TimeLike }
