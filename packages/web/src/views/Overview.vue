<template>
  <section>
    <h2>总览</h2>
    <p class="sub">库版本 {{ overview?.version ?? '—' }} · {{ overview?.updatedAt ? fmtTime(overview.updatedAt) + ' 更新' : '暂无更新时间' }}</p>

    <div class="stats">
      <div class="stat">
        <div class="k">库版本</div>
        <div class="v">{{ overview?.version ?? '—' }}</div>
        <div class="n">{{ overview?.updatedAt ? fmtTime(overview.updatedAt) : '尚未生成清单' }}</div>
      </div>
      <div class="stat">
        <div class="k">Mods</div>
        <div class="v">{{ modsTotal }}</div>
        <div class="n">服务端 {{ modsServer }} · 客户端专用 {{ modsClientOnly }}</div>
      </div>
      <div class="stat">
        <div class="k">同步配置</div>
        <div class="v">{{ whitelistCount }}</div>
        <div class="n">白名单文件</div>
      </div>
      <div class="stat">
        <div class="k">客户端</div>
        <div class="v">{{ clientCount }}</div>
        <div class="n">{{ lastSeenNote }}</div>
      </div>
    </div>

    <div class="card">
      <div class="hd">
        <b>同步状态</b>
        <span class="sp"></span>
        <button v-if="diffCount > 0" class="btn pri sm" :disabled="applying" @click="applySync">
          {{ applying ? '同步中…' : `同步到服务端实例（${diffCount} 项）` }}
        </button>
        <span v-else class="pill">点开看差异</span>
      </div>

      <div class="line clickable" @click="serverOpen = !serverOpen">
        <span class="caret muted">{{ serverOpen ? '▾' : '▸' }}</span>
        <span class="nm">服务器实例</span>
        <span class="pill" :class="serverState.cls"><i class="dot"></i>{{ serverState.text }}</span>
        <span class="pill">{{ scopeText }}</span>
      </div>
      <div v-if="serverOpen" class="kdiff">
        <template v-if="!preview">
          <div class="note">{{ previewError || '正在读取服务端实例差异…' }}</div>
        </template>
        <template v-else-if="!preview.configured">
          <div class="note">还没有配置服务端实例路径，无法比较差异。配置好实例目录后这里会显示逐目录对比。</div>
        </template>
        <template v-else-if="diffDirs.length === 0">
          <div class="note">服务端实例与库一致，没有需要推送的文件。</div>
        </template>
        <template v-else>
          <div v-for="d in diffDirs" :key="d.path" class="kr">
            <span class="kk">{{ d.path }}</span>
            <span v-if="d.adds.length" class="new">新增 {{ d.adds.length }}</span>
            <span v-if="d.updates.length" class="warn-text">覆盖 {{ d.updates.length }}</span>
            <span v-if="d.removes.length" class="old">删除 {{ d.removes.length }}</span>
          </div>
        </template>
      </div>

      <div v-for="c in clients" :key="clientKey(c)">
        <div class="line clickable" @click="toggleClient(c)">
          <span class="caret muted">{{ openClient === clientKey(c) ? '▾' : '▸' }}</span>
          <span class="nm">{{ c.machine }}<span v-if="c.profile" class="muted"> / {{ c.profile }}</span></span>
          <span class="pill" :class="clientState(c).cls"><i class="dot"></i>{{ clientState(c).text }}</span>
          <span class="pill">{{ clientMeta(c) }}</span>
        </div>
        <div v-if="openClient === clientKey(c)" class="kdiff">
          <div class="kv"><span class="k2">agent 版本</span><span>{{ c.agentVersion || '未上报' }}</span></div>
          <div class="kv"><span class="k2">最近在线</span><span>{{ fmtTime(c.lastSeen) }}</span></div>
          <div v-if="c.platform" class="kv"><span class="k2">平台</span><span>{{ c.platform }}</span></div>
          <div v-if="c.packName" class="kv"><span class="k2">整合包</span><span>{{ c.packName }}</span></div>
          <div class="note">客户端与服务器之间的逐文件差异由客户端启动时自行比对，管理台只显示上报的版本与在线时间。</div>
        </div>
      </div>

      <div v-if="clients.length === 0" class="line">
        <span class="nm muted">还没有客户端上报。装好 agent 启动一次游戏后，这里会出现每台机器一行。</span>
      </div>
    </div>

    <div class="card">
      <div class="hd"><b>最近改动</b></div>
      <div v-for="(c, i) in recentChanges" :key="i" class="line">
        <span class="pill brand">{{ fmtTime(c.at) }}</span>
        <span class="nm">{{ c.summary }}</span>
        <span class="pill">{{ c.files }} 个文件</span>
      </div>
      <div v-if="recentChanges.length === 0" class="empty">还没有改动记录。</div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { api } from '../api'
import { fmtTime } from '../format'
import { overviewState, refreshOverview } from '../store'
import type { AgentClient, DirDiff, SyncPreview, TimeLike } from '../types'
import { confirmBox, fail, ok, toMessage } from '../ui'

const overview = computed(() => overviewState.data)
const preview = ref<SyncPreview | null>(null)
const previewError = ref('')
const serverOpen = ref(false)
const openClient = ref('')
const applying = ref(false)

onMounted(async () => {
  if (!overview.value) await refreshOverview()
  await loadPreview()
})

async function loadPreview(): Promise<void> {
  try {
    preview.value = await api.syncPreview()
    previewError.value = ''
  } catch (e) {
    preview.value = null
    previewError.value = `读取实例差异失败：${toMessage(e)}`
  }
}

const modsTotal = computed(() => overview.value?.modsTotal ?? overview.value?.mods ?? 0)
const modsServer = computed(() => overview.value?.modsServer ?? 0)
const modsClientOnly = computed(() => overview.value?.modsClientOnly ?? 0)
const whitelistCount = computed(() => overview.value?.configWhitelist ?? 0)
const clients = computed<AgentClient[]>(() => overview.value?.clientList ?? [])
const clientCount = computed(() => overview.value?.clientCount ?? overview.value?.clients ?? clients.value.length)
const recentChanges = computed(() => (overview.value?.recentChanges ?? []).slice(0, 3))

const diffCount = computed(() => {
  const t = preview.value?.totals
  if (!preview.value?.configured || !t) return 0
  return t.adds + t.updates + t.removes
})
const diffDirs = computed<DirDiff[]>(() =>
  (preview.value?.dirs ?? []).filter((d) => d.adds.length + d.updates.length + d.removes.length > 0),
)

const scopeText = computed(() => `${modsServer.value} 个 mods · ${whitelistCount.value} 个配置`)

const serverState = computed<{ cls: string; text: string }>(() => {
  if (!preview.value) return { cls: '', text: previewError.value ? '读不到差异' : '读取中…' }
  if (!preview.value.configured) return { cls: 'warn', text: '实例未配置' }
  if (diffCount.value === 0) return { cls: 'ok', text: '一致' }
  return { cls: 'warn', text: `待推送 ${diffCount.value} 项` }
})

const lastSeenNote = computed(() => {
  const seen = clients.value
    .map((c) => toMs(c.lastSeen))
    .filter((n): n is number => n != null)
  if (seen.length === 0) return '还没有上报'
  return `最近 ${fmtTime(Math.max(...seen))} 在线`
})

function clientKey(c: AgentClient): string {
  return `${c.machine}/${c.profile || ''}`
}

function toggleClient(c: AgentClient): void {
  const k = clientKey(c)
  openClient.value = openClient.value === k ? '' : k
}

function toMs(v: TimeLike): number | null {
  if (v == null || v === '') return null
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v
  const n = Number(v)
  if (!Number.isNaN(n)) return n < 1e12 ? n * 1000 : n
  const t = new Date(String(v)).getTime()
  return Number.isNaN(t) ? null : t
}

const FRESH_MS = 48 * 60 * 60 * 1000

function clientState(c: AgentClient): { cls: string; text: string } {
  const latest = overview.value?.agent?.version
  const seen = toMs(c.lastSeen)
  const fresh = seen != null && Date.now() - seen <= FRESH_MS
  if (latest && c.agentVersion === latest && fresh) return { cls: 'ok', text: '已同步' }
  return { cls: 'warn', text: '下次启动更新' }
}

function clientMeta(c: AgentClient): string {
  const latest = overview.value?.agent?.version
  if (latest && c.agentVersion === latest) return `库版本 ${overview.value?.version ?? '—'}`
  return `agent ${c.agentVersion || '未知'}`
}

async function applySync(): Promise<void> {
  const t = preview.value?.totals
  if (!t) return
  const msg =
    `将把库里的内容推到服务端实例：新增 ${t.adds}、覆盖 ${t.updates}、删除 ${t.removes}。` +
    '删除只发生在 mods 目录，且会先备份到回收站。'
  if (!(await confirmBox(msg, '同步到服务端实例', '开始同步'))) return
  applying.value = true
  try {
    const r = await api.syncApply()
    if (r.ok) {
      ok(`同步完成：新增 ${r.added}、覆盖 ${r.updated}、删除 ${r.removed}`)
    } else {
      fail(`${r.message || '同步有失败项'}（失败 ${r.failed.length} 项）`)
      if (r.rolledBack) fail('已回滚到同步前的状态')
    }
    await refreshOverview()
    await loadPreview()
  } catch (e) {
    fail(toMessage(e))
  } finally {
    applying.value = false
  }
}
</script>
