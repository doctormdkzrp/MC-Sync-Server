<template>
  <section>
    <h2>系统</h2>
    <p class="sub">低频操作收在这里，平时不用打开。</p>

    <div class="card">
      <!-- 客户端程序 -->
      <div class="grp" :class="{ open: isOpen('agent') }">
        <div class="gh" @click="toggle('agent')">
          <span class="caret">{{ isOpen('agent') ? '▾' : '▸' }}</span>
          <span class="t">客户端程序</span>
          <span class="pill ok">{{ latest?.version || '未发布' }}</span>
          <span class="pill">{{ clients.length }} 台客户端</span>
        </div>
        <div class="gb">
          <div class="line" style="padding-left: 0">
            <span class="nm">
              当前发布 {{ latest?.version || '无' }}
              <template v-if="latest?.uploadedAt"> · {{ fmtTime(latest.uploadedAt) }} 上传</template>
              · {{ upToDateCount }} 台已是最新
            </span>
            <button class="btn sm" :disabled="!latest" @click="downloadJar">下载 jar</button>
            <button class="btn sm pri" @click="agentUploadOpen = true">上传新版本</button>
          </div>
          <div v-if="clients.length === 0" class="line" style="padding-left: 0">
            <span class="nm muted">还没有客户端上报。把 agent 装进整合包、启动一次游戏后，这里会出现每台机器。</span>
          </div>
          <table v-else>
            <thead>
              <tr>
                <th>机器</th>
                <th>档案</th>
                <th>agent 版本</th>
                <th>最近在线</th>
                <th class="right">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="c in clients" :key="c.machine + '/' + (c.profile || '')">
                <td class="mono">{{ c.machine }}</td>
                <td>{{ c.profile || '—' }}</td>
                <td>
                  <span class="pill" :class="c.outdated ? 'warn' : 'ok'">{{ c.agentVersion || '未上报' }}</span>
                </td>
                <td>{{ fmtTime(c.lastSeen) }}</td>
                <td class="right"><button class="btn sm danger" @click="removeClient(c)">删除</button></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 同步范围 -->
      <div class="grp" :class="{ open: isOpen('scope') }">
        <div class="gh" @click="toggle('scope')">
          <span class="caret">{{ isOpen('scope') ? '▾' : '▸' }}</span>
          <span class="t">同步范围</span>
          <span class="pill">mods 全镜像 · 配置白名单</span>
        </div>
        <div class="gb">
          <div class="line" style="padding-left: 0">
            <span class="nm mono">mods</span>
            <span class="pill">全镜像，删除权仅限此目录</span>
            <span class="pill">服务端 {{ modsServer }} 个</span>
          </div>
          <div class="line" style="padding-left: 0">
            <span class="nm mono">config</span>
            <span class="pill">白名单 {{ whitelistCount }} 个文件，整文件覆盖</span>
          </div>
          <div class="line" style="padding-left: 0; border: 0">
            <span class="nm mono">个人数据</span>
            <span class="pill">地图、书签、键位按账号（不同步、不互相覆盖）</span>
          </div>
          <div class="note muted" style="font-size: 11.5px">
            这三行是规则说明，改规则请直接改服务端配置；管理台不再提供目录规则编辑器。
          </div>
        </div>
      </div>

      <!-- 回收站 -->
      <div class="grp" :class="{ open: isOpen('recycle') }">
        <div class="gh" @click="toggle('recycle')">
          <span class="caret">{{ isOpen('recycle') ? '▾' : '▸' }}</span>
          <span class="t">回收站</span>
          <span class="pill">{{ recycleItems.length }} 项</span>
        </div>
        <div class="gb">
          <div v-for="r in recycleItems.slice(0, 8)" :key="r.id" class="line" style="padding-left: 0">
            <span class="nm mono">{{ r.path }}</span>
            <span class="pill">{{ fmtBytes(r.size) }}</span>
            <span class="pill">{{ fmtTime(r.deletedAt) }} 删除</span>
            <button class="btn sm" @click="restore(r)">恢复</button>
          </div>
          <div v-if="recycleItems.length === 0" class="empty">回收站是空的。</div>
        </div>
      </div>
    </div>

    <div v-if="agentUploadOpen" class="modal-mask" @click.self="closeAgentUpload">
      <div class="modal">
        <div class="mh"><b>上传 agent 新版本</b><span class="sp"></span><button class="btn sm" @click="closeAgentUpload">关闭</button></div>
        <div class="mb">
          <label class="lb">选择 agent jar</label>
          <input ref="agentFile" type="file" accept=".jar" class="field" style="width: 100%" @change="onAgentPick" />
          <div class="hint">上传后客户端下次启动会自己换成新版本，旧版本在回收站里可恢复。</div>
        </div>
        <div class="mf">
          <button class="btn" @click="closeAgentUpload">取消</button>
          <button class="btn pri" :disabled="!agentPicked || agentUploading" @click="doAgentUpload">
            {{ agentUploading ? '上传中…' : '上传' }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { api, saveBlob } from '../api'
import { fmtBytes, fmtTime } from '../format'
import { overviewState, refreshOverview } from '../store'
import type { AgentClient, AgentLatest, RecycleItem } from '../types'
import { confirmBox, fail, ok, toMessage } from '../ui'

const latest = ref<AgentLatest | null>(null)
const clients = ref<AgentClient[]>([])
const recycleItems = ref<RecycleItem[]>([])
const openGroups = ref<Set<string>>(new Set())

const agentUploadOpen = ref(false)
const agentUploading = ref(false)
const agentPicked = ref<File | null>(null)
const agentFile = ref<HTMLInputElement | null>(null)

onMounted(load)

async function load(): Promise<void> {
  try {
    const [a, r] = await Promise.all([api.agent(), api.recycle()])
    latest.value = a.latest ?? null
    clients.value = a.clients ?? []
    recycleItems.value = r.items ?? []
  } catch (e) {
    fail(toMessage(e))
  }
  if (!overviewState.data) await refreshOverview()
}

const modsServer = computed(() => {
  const o = overviewState.data
  return o?.modsServer ?? 0
})
const whitelistCount = computed(() => overviewState.data?.configWhitelist ?? 0)

const upToDateCount = computed(() => {
  const v = latest.value?.version
  if (!v) return 0
  return clients.value.filter((c) => c.agentVersion === v && !c.outdated).length
})

function isOpen(key: string): boolean {
  return openGroups.value.has(key)
}

function toggle(key: string): void {
  const next = new Set(openGroups.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  openGroups.value = next
}

function onAgentPick(e: Event): void {
  const el = e.target as HTMLInputElement
  agentPicked.value = el.files && el.files.length > 0 ? el.files[0] : null
}

function closeAgentUpload(): void {
  if (agentUploading.value) return
  agentUploadOpen.value = false
  agentPicked.value = null
  if (agentFile.value) agentFile.value.value = ''
}

async function doAgentUpload(): Promise<void> {
  if (!agentPicked.value) return
  agentUploading.value = true
  try {
    const fd = new FormData()
    fd.append('file', agentPicked.value, agentPicked.value.name)
    const r = await api.uploadAgent(fd)
    ok(`已发布 agent ${r.latest.version}`)
    closeAgentUpload()
    await load()
    await refreshOverview()
  } catch (e) {
    fail(toMessage(e))
  } finally {
    agentUploading.value = false
  }
}

async function downloadJar(): Promise<void> {
  try {
    const blob = await api.agentJar()
    saveBlob(blob, `gtnh-sync-agent-${latest.value?.version || 'latest'}.jar`)
  } catch (e) {
    fail(toMessage(e))
  }
}

async function removeClient(c: AgentClient): Promise<void> {
  if (!(await confirmBox(`删除客户端 ${c.machine} 的上报记录？它下次启动还会重新出现。`, '删除客户端', '删除'))) return
  try {
    await api.deleteAgentClient(c.machine)
    ok('已删除')
    await load()
  } catch (e) {
    fail(toMessage(e))
  }
}

async function restore(r: RecycleItem): Promise<void> {
  if (!(await confirmBox(`把 ${r.path} 恢复到原位置？`, '恢复文件', '恢复'))) return
  try {
    await api.restoreRecycle(r.id)
    ok('已恢复')
    await load()
    await refreshOverview()
  } catch (e) {
    fail(toMessage(e))
  }
}
</script>
