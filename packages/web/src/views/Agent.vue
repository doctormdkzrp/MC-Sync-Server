<template>
  <section>
    <!-- 当前发布 -->
    <div class="panel">
      <div class="bar">
        <b style="font-size: 13.5px">当前发布的 agent 包</b>
        <span class="muted">—— 客户端启动时会自己比对这里，版本不一样就自动换</span>
        <span style="flex: 1"></span>
        <button class="btn sm" :disabled="loading" @click="load">刷新</button>
        <button v-if="latest" class="btn sm" @click="download">下载 jar</button>
      </div>
      <div v-if="latest" class="agent-card">
        <div class="agent-ver">
          <span class="muted">版本</span>
          <b>{{ latest.version }}</b>
        </div>
        <div class="agent-meta">
          <span class="muted">大小</span>
          <span class="mono">{{ fmtBytes(latest.size) }}</span>
          <span class="muted">发布于</span>
          <span>{{ fmtTime(latest.uploadedAt as any) }}</span>
          <span class="muted">校验 sha256</span>
          <span class="mono small">{{ shortSha }}</span>
        </div>
      </div>
      <div v-else-if="!loading" class="empty-box">
        还没发布过 agent 包。在下面传一个 jar，客户端下次启动就会去拉。
      </div>
      <div v-else class="empty-box">加载中…</div>
    </div>

    <!-- 上传发布 -->
    <div class="panel">
      <div class="bar">
        <b style="font-size: 13.5px">上传新包（上传即发布）</b>
        <span class="muted">—— 版本号填错，客户端就会在新旧之间来回换，别填错</span>
      </div>
      <div class="upload-row">
        <div class="field" style="flex: 1; min-width: 260px">
          <label>jar 文件</label>
          <input ref="fileInput" type="file" accept=".jar,application/java-archive" style="width: 100%" @change="onFile" />
        </div>
        <div class="field" style="width: 150px">
          <label>版本号</label>
          <el-input v-model="version" placeholder="例如 0.3.2" />
        </div>
        <div class="field" style="width: auto">
          <label>&nbsp;</label>
          <button class="btn primary" :disabled="!file || !version.trim() || publishing" @click="publish">
            {{ publishing ? '上传中…' : '上传并发布' }}
          </button>
        </div>
      </div>
      <p class="note" style="margin: 2px 0 0">
        版本号要跟 jar 里的一致（`AgentVersion.VERSION`）；文件名里带版本号的话会自动填。上传完各客户端的自更新壳下一次启动就会换过去，
        不用手动拷。想先只让某台试，就先别传——传了就是全服。
      </p>
    </div>

    <!-- 客户端 -->
    <div class="panel">
      <div class="bar">
        <b style="font-size: 13.5px">客户端</b>
        <span class="muted">—— {{ clients.length }} 台 · 每次同步会上报机器名/档案/版本</span>
        <span style="flex: 1"></span>
        <span v-if="oldCount" class="pill amber">{{ oldCount }} 台还没换新</span>
        <button class="btn sm" :disabled="loading" @click="load">刷新</button>
      </div>
      <table>
        <thead>
          <tr>
            <th>机器</th>
            <th>档案</th>
            <th>agent 版本</th>
            <th>最后在线</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="c in clients" :key="c.machine">
            <td class="mono">{{ c.machine }}</td>
            <td>
              <span v-if="c.profile" class="pill gray">{{ c.profile }}</span>
              <span v-else class="muted">—</span>
            </td>
            <td>
              <span class="pill" :class="verMeta(c).cls">{{ verMeta(c).label }}</span>
            </td>
            <td>
              {{ fmtTime(c.lastSeen as any) }}
              <span v-if="isStale(c)" class="muted">· {{ ago(c.lastSeen as any) }}没上线</span>
            </td>
          </tr>
          <tr v-if="!loading && !clients.length">
            <td colspan="4" class="wrap-empty">还没有客户端上报过（装好 agent 跑一次同步就会出来）</td>
          </tr>
          <tr v-if="loading">
            <td colspan="4" class="wrap-empty">加载中…</td>
          </tr>
        </tbody>
      </table>
    </div>

    <p class="note" style="margin-top: 10px">
      客户端那边只需要一个自更新壳：它启动时看 <span class="mono">/agent/version</span>，跟自己手上的 jar 不一样就从
      <span class="mono">/agent/latest.jar</span> 拉新的再起游戏。所以「换 agent」这事的唯一入口就是上面这张上传表。
    </p>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { api } from '../api'
import { fmtBytes, fmtTime } from '../format'
import { confirmBox, fail, ok, toMessage, warn } from '../ui'
import type { AgentClient, AgentLatest } from '../types'

const loading = ref(false)
const latest = ref<AgentLatest | null>(null)
const clients = ref<AgentClient[]>([])

const fileInput = ref<HTMLInputElement | null>(null)
const file = ref<File | null>(null)
const version = ref('')
const publishing = ref(false)

const shortSha = computed(() => {
  const s = latest.value?.sha256 ?? ''
  return s ? `${s.slice(0, 12)}…` : '—'
})

const oldCount = computed(() => {
  if (!latest.value) return 0
  return clients.value.filter((c) => (c.agentVersion ?? '') !== latest.value!.version).length
})

async function load(): Promise<void> {
  loading.value = true
  try {
    const res = await api.agent()
    latest.value = res.latest ?? null
    clients.value = res.clients ?? []
  } catch (e) {
    fail(toMessage(e))
  } finally {
    loading.value = false
  }
}

onMounted(load)

function onFile(e: Event): void {
  const input = e.target as HTMLInputElement
  file.value = input.files && input.files[0] ? input.files[0] : null
  if (!file.value) return
  // 文件名里通常带版本号（gtnh-sync-agent-v5-0.3.2-20261018.jar）→ 自动填，省得手抄
  const m = /(\d+\.\d+\.\d+)/.exec(file.value.name)
  if (m) version.value = m[1]
  else if (!version.value.trim() && latest.value) version.value = latest.value.version
}

async function publish(): Promise<void> {
  if (!file.value) {
    warn('先选一个 jar')
    return
  }
  if (!/^\d+\.\d+\.\d+/.test(version.value.trim())) {
    warn('版本号得像 0.3.2 这样')
    return
  }
  const v = version.value.trim()
  if (!(await confirmBox(`把 ${v} 发布给所有客户端？它们下次启动会自动换成这个包。`, '发布 agent 包', '发布'))) return
  publishing.value = true
  try {
    const fd = new FormData()
    fd.append('version', v)
    fd.append('file', file.value)
    const res = await api.uploadAgent(fd)
    latest.value = res.latest
    ok(`已发布 ${res.latest.version}`)
    file.value = null
    if (fileInput.value) fileInput.value.value = ''
    await load()
  } catch (e) {
    fail(toMessage(e))
  } finally {
    publishing.value = false
  }
}

async function download(): Promise<void> {
  const res = await fetch(api.agentDownloadUrl(), { credentials: 'include' })
  if (!res.ok) {
    fail(`下载失败（HTTP ${res.status}）`)
    return
  }
  const blob = await res.blob()
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = `gtnh-sync-agent-${latest.value?.version ?? 'latest'}.jar`
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

function verMeta(c: AgentClient): { cls: string; label: string } {
  const v = c.agentVersion ?? ''
  if (!v || v === '?') return { cls: 'gray', label: '未知' }
  if (!latest.value) return { cls: 'gray', label: v }
  if (v === latest.value.version) return { cls: 'green', label: `${v} 最新` }
  return { cls: 'amber', label: `${v} 旧版` }
}

function hoursSince(v: unknown): number {
  const s = String(v ?? '')
  const t = s && /^\d+$/.test(s) ? Number(s) : Date.parse(s)
  const ms = /^\d+$/.test(s) ? (t < 1e12 ? t * 1000 : t) : t
  if (!ms || Number.isNaN(ms)) return 0
  return (Date.now() - ms) / 3.6e6
}

function isStale(c: AgentClient): boolean {
  return hoursSince(c.lastSeen) > 48
}

function ago(v: unknown): string {
  const h = hoursSince(v)
  if (h < 1) return '不到 1 小时'
  if (h < 48) return `${Math.floor(h)} 小时`
  return `${Math.floor(h / 24)} 天`
}
</script>
