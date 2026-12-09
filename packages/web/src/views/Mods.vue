<template>
  <section>
    <h2>Mods</h2>
    <p class="sub">服务端 {{ counts.server }} 个 · 只给客户端 {{ counts.clientOnly }} 个 · 共 {{ counts.total }}</p>

    <div class="card">
      <div class="toolbar">
        <input v-model="q" class="field" placeholder="搜索文件名" style="width: 240px" />
        <select v-model="type" class="field">
          <option value="">全部</option>
          <option value="client">只给客户端</option>
          <option value="server">仅服务端</option>
        </select>
        <span class="sp"></span>
        <span class="pill">{{ filtered.length }} 个</span>
        <button class="btn pri" @click="openUpload">上传</button>
      </div>

      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>文件名</th>
              <th>大小</th>
              <th>类型</th>
              <th>更新</th>
              <th class="right">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="m in filtered" :key="m.file">
              <td class="mono" :title="m.file">{{ m.file }}</td>
              <td>{{ fmtBytes(m.size) }}</td>
              <td><span class="pill" :class="typePill(m.type).cls">{{ typePill(m.type).label }}</span></td>
              <td>{{ fmtTime(m.uploadedAt ?? m.mtime) }}</td>
              <td class="right">
                <button class="btn sm danger" @click="remove(m)">删除</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="loading" class="empty">正在读取 mods…</div>
      <div v-else-if="filtered.length === 0" class="empty">
        {{ items.length === 0 ? '仓库里还没有 mods，点右上角「上传」加一个。' : '没有匹配的文件。' }}
      </div>
    </div>

    <div v-if="uploadOpen" class="modal-mask" @click.self="closeUpload">
      <div class="modal">
        <div class="mh"><b>上传 mods</b><span class="sp"></span><button class="btn sm" @click="closeUpload">关闭</button></div>
        <div class="mb">
          <label class="lb">选择 jar 文件</label>
          <input ref="fileInput" type="file" accept=".jar" class="field" style="width: 100%" @change="onPick" />
          <div class="hint">同名文件会覆盖旧版本并进历史记录；上传后客户端下次启动就会拉到。</div>
        </div>
        <div class="mf">
          <button class="btn" @click="closeUpload">取消</button>
          <button class="btn pri" :disabled="!picked || uploading" @click="doUpload">
            {{ uploading ? '上传中…' : '上传' }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { api } from '../api'
import { fmtBytes, fmtTime } from '../format'
import { refreshOverview } from '../store'
import type { ModItem, ModType } from '../types'
import { confirmBox, fail, ok, toMessage } from '../ui'

const items = ref<ModItem[]>([])
const loading = ref(false)
const q = ref('')
const type = ref<'' | 'client' | 'server'>('')

const uploadOpen = ref(false)
const uploading = ref(false)
const picked = ref<File | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)

onMounted(load)

async function load(): Promise<void> {
  loading.value = true
  try {
    const r = await api.mods()
    items.value = [...r.items].sort((a, b) => timeOf(b) - timeOf(a))
  } catch (e) {
    fail(toMessage(e))
  } finally {
    loading.value = false
  }
}

function timeOf(m: ModItem): number {
  const v = m.uploadedAt ?? m.mtime
  if (v == null) return 0
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v
  const n = Number(v)
  if (!Number.isNaN(n)) return n < 1e12 ? n * 1000 : n
  const t = new Date(String(v)).getTime()
  return Number.isNaN(t) ? 0 : t
}

const filtered = computed(() => {
  const kw = q.value.trim().toLowerCase()
  return items.value.filter((m) => {
    if (kw && !m.file.toLowerCase().includes(kw)) return false
    if (type.value && m.type !== type.value) return false
    return true
  })
})

const counts = computed(() => {
  let server = 0
  let clientOnly = 0
  for (const m of items.value) {
    if (m.type === 'client') clientOnly += 1
    else server += 1
  }
  return { total: items.value.length, server, clientOnly }
})

function typePill(t: ModType): { cls: string; label: string } {
  if (t === 'client') return { cls: 'brand', label: '只给客户端' }
  if (t === 'server') return { cls: 'ok', label: '仅服务端' }
  return { cls: '', label: '双端' }
}

function openUpload(): void {
  picked.value = null
  uploadOpen.value = true
}

function closeUpload(): void {
  if (uploading.value) return
  uploadOpen.value = false
  picked.value = null
  if (fileInput.value) fileInput.value.value = ''
}

function onPick(e: Event): void {
  const el = e.target as HTMLInputElement
  picked.value = el.files && el.files.length > 0 ? el.files[0] : null
}

async function doUpload(): Promise<void> {
  if (!picked.value) return
  uploading.value = true
  try {
    const fd = new FormData()
    fd.append('file', picked.value, picked.value.name)
    const r = await api.uploadMod(fd)
    ok(`已上传 ${r.item.file}`)
    closeUpload()
    await load()
    await refreshOverview()
  } catch (e) {
    fail(toMessage(e))
  } finally {
    uploading.value = false
  }
}

async function remove(m: ModItem): Promise<void> {
  if (!(await confirmBox(`删除 ${m.file}？删除后进回收站，可以恢复。`, '删除 mod', '删除'))) return
  try {
    await api.deleteMod(m.file)
    ok('已移入回收站')
    await load()
    await refreshOverview()
  } catch (e) {
    fail(toMessage(e))
  }
}
</script>
