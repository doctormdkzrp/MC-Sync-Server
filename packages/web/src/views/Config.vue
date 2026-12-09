<template>
  <section>
    <h2>同步设置</h2>
    <p class="sub">只同步白名单里的 {{ whitelist.length }} 个文件，整合包自带的其余文件不参与。</p>

    <div class="card">
      <div class="toolbar">
        <input v-model="q" class="field" placeholder="搜索文件或键名" style="width: 260px" />
        <span class="sp"></span>
        <span v-if="pending > 0" class="pill">读取中 {{ pending }}</span>
        <span v-else class="pill">与服务器一致 {{ sameCount }}</span>
        <span v-if="diffCount > 0" class="pill warn">有差异 {{ diffCount }}</span>
        <span v-if="binaryCount > 0" class="pill">整文件 {{ binaryCount }}</span>
        <button class="btn pri" @click="openAdd">添加文件</button>
      </div>

      <div v-if="whitelist.length > 0" class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>文件</th>
              <th>键数</th>
              <th>最近改动</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="p in visible" :key="p">
              <tr class="clickable" :class="{ open: isOpen(p) }" @click="toggle(p)">
                <td class="mono" :title="p">
                  <span class="caret">{{ isOpen(p) ? '▾' : '▸' }}</span>{{ p }}
                </td>
                <td>{{ keyCount(p) }}</td>
                <td>{{ mtime(p) }}</td>
                <td>
                  <span class="pill" :class="status(p).cls">{{ status(p).text }}</span>
                </td>
              </tr>
              <tr v-if="isOpen(p)" class="kdiff-row">
                <td colspan="4" class="kdiff-cell">
                  <div class="kdiff">
                    <template v-if="isLoading(p)">
                      <div class="note">正在比对这一份…</div>
                    </template>
                    <template v-else-if="errorOf(p)">
                      <div class="note">读取失败：{{ errorOf(p) }}</div>
                    </template>
                    <template v-else-if="diffOf(p)?.binary">
                      <div class="note">二进制或非 UTF-8，整文件覆盖，不做键级比较。</div>
                      <div class="note">{{ diffOf(p)?.note || '' }}</div>
                    </template>
                    <template v-else>
                      <div v-if="diffOf(p)?.note" class="note">{{ diffOf(p)?.note }}</div>
                      <div v-for="(c, i) in shownChanges(p)" :key="i" class="kr">
                        <span class="kk">{{ c.key }}</span>
                        <span class="old">{{ valText(c.before) }}</span>
                        <span class="arrow">→</span>
                        <span class="new">{{ valText(c.after) }}</span>
                      </div>
                      <div v-if="moreChanges(p) > 0" class="note">还有 {{ moreChanges(p) }} 项差异未展开。</div>
                      <div v-if="(diffOf(p)?.changes.length ?? 0) === 0 && diffOf(p)?.instanceExists">
                        <div class="note">这一份与服务器实例一致。</div>
                      </div>
                      <div class="note" style="margin-top: 8px">
                        键数按库里的 {{ diffOf(p)?.beforeEntries ?? '—' }} 个键计。
                        <button class="btn sm danger" style="margin-left: 10px" @click.stop="remove(p)">
                          从白名单移除
                        </button>
                      </div>
                    </template>
                  </div>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>

      <div v-if="whitelist.length === 0 && !loading" class="empty">
        白名单为空，不会同步任何配置文件。点右上角「添加文件」开始。
      </div>
      <div v-else-if="visible.length === 0" class="empty">没有匹配的文件或键名。</div>
    </div>

    <div v-if="addOpen" class="modal-mask" @click.self="addOpen = false">
      <div class="modal">
        <div class="mh"><b>添加白名单文件</b><span class="sp"></span><button class="btn sm" @click="addOpen = false">关闭</button></div>
        <div class="mb">
          <label class="lb">文件路径（相对 config/，每行一个）</label>
          <textarea v-model="addText" class="field" rows="6" placeholder="GregTech/GregTech.cfg&#10;AppliedEnergistics2/AppliedEnergistics2.cfg"></textarea>
          <div class="hint">支持一层通配，如 <span class="mono">cofh/*.cfg</span>。保存后客户端下次启动就会按新名单对齐。</div>
        </div>
        <div class="mf">
          <button class="btn" @click="addOpen = false">取消</button>
          <button class="btn pri" :disabled="saving" @click="doAdd">{{ saving ? '保存中…' : '保存' }}</button>
        </div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { api } from '../api'
import { fmtTime } from '../format'
import { refreshOverview } from '../store'
import type { ConfigDiff } from '../types'
import { confirmBox, fail, ok, toMessage } from '../ui'

const whitelist = ref<string[]>([])
const diffs = reactive<Record<string, ConfigDiff>>({})
const errors = reactive<Record<string, string>>({})
const loadingSet = reactive<Record<string, boolean>>({})
const openSet = ref<Set<string>>(new Set())
const q = ref('')
const loading = ref(false)
const saving = ref(false)
const addOpen = ref(false)
const addText = ref('')

const CONCURRENCY = 4
const MAX_SHOWN = 40

onMounted(load)

function diffPath(entry: string): string {
  return entry.startsWith('config/') ? entry : `config/${entry}`
}

async function load(): Promise<void> {
  loading.value = true
  try {
    const r = await api.configWhitelist()
    whitelist.value = [...r.whitelist]
    for (const k of Object.keys(diffs)) delete diffs[k]
    for (const k of Object.keys(errors)) delete errors[k]
    openSet.value = new Set()
    await loadAll()
  } catch (e) {
    fail(toMessage(e))
  } finally {
    loading.value = false
  }
}

async function loadAll(): Promise<void> {
  const queue = [...whitelist.value]
  const workers: Promise<void>[] = []
  for (let i = 0; i < Math.min(CONCURRENCY, queue.length); i += 1) {
    workers.push(
      (async () => {
        while (queue.length > 0) {
          const entry = queue.shift()
          if (entry) await loadOne(entry)
        }
      })(),
    )
  }
  await Promise.all(workers)
}

async function loadOne(entry: string): Promise<void> {
  if (isWild(entry)) {
    diffs[entry] = {
      path: diffPath(entry),
      binary: false,
      instanceExists: true,
      changes: [],
      note: '这是通配规则，匹配到的文件不在这里逐个列出；同步时按规则展开。',
    }
    return
  }
  loadingSet[entry] = true
  try {
    diffs[entry] = await api.configDiff(diffPath(entry))
    delete errors[entry]
  } catch (e) {
    delete diffs[entry]
    errors[entry] = toMessage(e)
  } finally {
    delete loadingSet[entry]
  }
}

const pending = computed(() => whitelist.value.filter((e) => loadingSet[e]).length)

function diffOf(entry: string): ConfigDiff | undefined {
  return diffs[entry]
}
function errorOf(entry: string): string {
  return errors[entry] || ''
}
function isLoading(entry: string): boolean {
  return !!loadingSet[entry]
}

const visible = computed(() => {
  const kw = q.value.trim().toLowerCase()
  if (!kw) return whitelist.value
  return whitelist.value.filter((entry) => {
    if (entry.toLowerCase().includes(kw)) return true
    const d = diffs[entry]
    return !!d && d.changes.some((c) => `${c.key} ${c.before ?? ''} ${c.after ?? ''}`.toLowerCase().includes(kw))
  })
})

const sameCount = computed(() => {
  let n = 0
  for (const e of whitelist.value) {
    if (isWild(e)) continue
    const d = diffs[e]
    if (d && !d.binary && d.instanceExists && d.changes.length === 0 && !loadingSet[e]) n += 1
  }
  return n
})
const diffCount = computed(() => {
  let n = 0
  for (const e of whitelist.value) {
    const d = diffs[e]
    if (d && !d.binary && (d.changes.length > 0 || !d.instanceExists)) n += 1
  }
  return n
})
const binaryCount = computed(() => whitelist.value.filter((e) => diffs[e]?.binary).length)

function isWild(entry: string): boolean {
  return entry.includes('*')
}

function keyCount(entry: string): string {
  if (isWild(entry)) return '—'
  const d = diffs[entry]
  if (!d || d.binary) return '—'
  if (typeof d.beforeEntries === 'number') return d.beforeEntries.toLocaleString('zh-CN')
  if (loadingSet[entry]) return '…'
  return '—'
}

function mtime(entry: string): string {
  const d = diffs[entry]
  return d?.repoMtime ? fmtTime(d.repoMtime) : '—'
}

function status(entry: string): { cls: string; text: string } {
  if (isWild(entry)) return { cls: '', text: '通配规则' }
  if (loadingSet[entry]) return { cls: '', text: '读取中…' }
  if (errors[entry]) return { cls: 'bad', text: '读取失败' }
  const d = diffs[entry]
  if (!d) return { cls: '', text: '—' }
  if (d.binary) return { cls: '', text: '整文件覆盖' }
  if (!d.instanceExists) return { cls: 'warn', text: '实例上没有' }
  if (d.changes.length > 0) return { cls: 'warn', text: `${d.changes.length} 项差异` }
  return { cls: 'ok', text: '一致' }
}

function isOpen(entry: string): boolean {
  return openSet.value.has(entry)
}

function toggle(entry: string): void {
  const next = new Set(openSet.value)
  if (next.has(entry)) next.delete(entry)
  else next.add(entry)
  openSet.value = next
}

function shownChanges(entry: string): ConfigDiff['changes'] {
  const d = diffs[entry]
  return d ? d.changes.slice(0, MAX_SHOWN) : []
}

function moreChanges(entry: string): number {
  const d = diffs[entry]
  return d ? Math.max(0, d.changes.length - MAX_SHOWN) : 0
}

function valText(v: string | null): string {
  return v == null ? '（无）' : v
}

function openAdd(): void {
  addText.value = ''
  addOpen.value = true
}

async function doAdd(): Promise<void> {
  const entries = addText.value
    .split(/\r?\n/)
    .map((s) => s.trim().replace(/^config\//i, ''))
    .filter(Boolean)
  if (entries.length === 0) {
    fail('至少填一个文件路径')
    return
  }
  saving.value = true
  try {
    const merged = [...new Set([...whitelist.value, ...entries])].sort()
    await api.saveConfigWhitelist(merged)
    ok(`已添加 ${entries.length} 个文件`)
    addOpen.value = false
    await load()
    await refreshOverview()
  } catch (e) {
    fail(toMessage(e))
  } finally {
    saving.value = false
  }
}

async function remove(entry: string): Promise<void> {
  if (!(await confirmBox(`把 ${entry} 从白名单移除？移除后这个文件不再同步。`, '移除白名单', '移除'))) return
  try {
    await api.saveConfigWhitelist(whitelist.value.filter((x) => x !== entry))
    ok('已移除')
    await load()
    await refreshOverview()
  } catch (e) {
    fail(toMessage(e))
  }
}
</script>
