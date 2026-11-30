<template>
  <section :class="{ guided }">
    <div class="panel">
      <div class="bar">
        <button class="btn primary" @click="openUpload">＋ 上传 mod</button>
        <button class="btn" :disabled="busy" @click="openSync">同步到 MC 服务端</button>
        <button class="btn" :disabled="busy" @click="restartInstance">重启服务端实例</button>
        <button class="btn" :disabled="busy" @click="refreshManifest">刷新清单</button>
        <span style="flex: 1"></span>
        <el-input v-model="q" placeholder="搜文件名 / 名字 / 简介" style="width: 230px" clearable />
        <el-select v-model="typeFilter" style="width: 130px" placeholder="全部类型">
          <el-option label="全部类型" value="" />
          <el-option v-for="o in MOD_TYPE_OPTIONS" :key="o.value" :label="o.label" :value="o.value" />
        </el-select>
        <label class="muted row" style="gap: 6px; cursor: pointer">
          <input v-model="guided" type="checkbox" />向导式（大行距）
        </label>
      </div>

      <table>
        <thead>
          <tr>
            <th style="width: 28px">
              <input type="checkbox" :checked="allSelected" @change="toggleAll" />
            </th>
            <th>文件名</th>
            <th>名字</th>
            <th>简介</th>
            <th>类型</th>
            <th class="dense-only">大小</th>
            <th>上传时间</th>
            <th class="right">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="m in filtered" :key="m.file" :data-type="m.type">
            <td><input v-model="selected" type="checkbox" :value="m.file" /></td>
            <td class="mono">{{ m.file }}</td>

            <td v-if="editing === m.file">
              <el-input v-model="editForm.name" size="small" placeholder="名字" />
            </td>
            <td v-else>{{ m.name || '（未填名字）' }}</td>

            <td v-if="editing === m.file" class="desc" style="max-width: 360px">
              <el-input v-model="editForm.desc" size="small" placeholder="简介" />
            </td>
            <td v-else class="desc">{{ m.desc || '（还没填简介 —— 点“编辑”补上）' }}</td>

            <td v-if="editing === m.file">
              <el-select v-model="editForm.type" size="small" style="width: 130px">
                <el-option v-for="o in MOD_TYPE_OPTIONS" :key="o.value" :label="o.label" :value="o.value" />
              </el-select>
            </td>
            <td v-else>
              <span class="pill" :class="typeMeta(m.type).cls">{{ typeMeta(m.type).label }}</span>
            </td>

            <td class="dense-only">{{ fmtBytes(m.size) }}</td>
            <td>{{ fmtTime(m.uploadedAt || m.mtime) }}</td>
            <td class="right">
              <template v-if="editing === m.file">
                <button class="btn sm primary" @click="saveEdit(m)">保存</button>
                <button class="btn sm" @click="cancelEdit">取消</button>
              </template>
              <template v-else>
                <button class="btn sm" @click="startEdit(m)">编辑</button>
                <button class="btn sm" @click="openHistory(m)">历史</button>
                <button class="btn sm danger" @click="removeMod(m)">删除</button>
              </template>
            </td>
          </tr>
          <tr v-if="!loading && filtered.length === 0">
            <td colspan="8" class="wrap-empty">没有匹配的 mod</td>
          </tr>
          <tr v-if="loading">
            <td colspan="8" class="wrap-empty">加载中…</td>
          </tr>
        </tbody>
      </table>

      <div class="bar foot">
        <span class="muted">共 {{ mods.length }} 个 · 当前显示 {{ filtered.length }} 个 · 已选 {{ selected.length }} 个</span>
        <span style="flex: 1"></span>
        <button class="btn sm" :disabled="!selected.length" @click="batchDelete">批量删除</button>
        <button class="btn sm" :disabled="!selected.length" @click="batchTypeVisible = true">批量改类型</button>
      </div>
    </div>

    <p class="note" style="margin-top: 10px">
      说明：<b>名字</b>和<b>简介</b>是上传时从 jar 里自动读出来的（GTNH 的 jar 自带），你只需要点一下<b>类型</b>；纯客户端的
      28 个已经预先标好，剩下的默认“两边都要”。<b>删除</b>是移进回收站，清单里立刻消失、文件柜里也移走，但随时能恢复。
    </p>

    <!-- ============ 上传 mod ============ -->
    <el-dialog v-model="upload.visible" title="上传 mod" width="640px" @closed="resetUpload">
      <div class="field">
        <label>选择文件（.jar）</label>
        <input ref="fileInput" type="file" accept=".jar" style="width: 100%" @change="onFileChange" />
      </div>
      <div class="note" style="margin: -4px 0 10px">
        选好后点“上传并读取信息”，后端会从 jar 里自动读出名字和简介，下面两行可以改。
      </div>
      <div class="field">
        <label>名字（自动读出，可改）</label>
        <el-input v-model="upload.name" placeholder="留空则由后端自动读取" />
      </div>
      <div class="field">
        <label>简介（自动读出，可改）</label>
        <el-input v-model="upload.desc" type="textarea" :rows="2" placeholder="留空则由后端自动读取" />
      </div>
      <div class="field">
        <label>类型</label>
        <el-select v-model="upload.type" style="width: 100%">
          <el-option v-for="o in MOD_TYPE_OPTIONS" :key="o.value" :label="o.label" :value="o.value" />
        </el-select>
      </div>
      <div v-if="uploadSameFile" class="warn">
        同名文件已存在（{{ uploadSameFile }}）→ 上传会覆盖旧文件，旧版会自动留历史，建议之后点“同步到 MC 服务端”。
      </div>
      <div v-else-if="uploadSameName" class="warn">
        已有同名 mod（{{ uploadSameName }}）→ 确认是不是要上传新版。
      </div>
      <template #footer>
        <button class="btn" @click="upload.visible = false">取消</button>
        <button class="btn" :disabled="!upload.file || upload.busy" @click="uploadRead">
          {{ upload.reading ? '读取中…' : '上传并读取信息' }}
        </button>
        <button class="btn primary" :disabled="!upload.uploaded || upload.busy" @click="saveUploadMeta">
          保存
        </button>
      </template>
    </el-dialog>

    <!-- ============ 同步到 MC 服务端 ============ -->
    <el-dialog v-model="sync.visible" title="同步到 MC 服务端 —— 先看清楚再动手" width="680px">
      <div v-if="sync.loading" class="note">正在计算差异…</div>

      <!-- 没配置服务端实例路径：这不是「0 差异」，必须说清楚 -->
      <div v-else-if="sync.preview && !sync.preview.configured" class="warn">
        <b>还没配置服务端实例路径</b>，现在没有可以同步的目标。<br />
        去 <span class="mono">config.json</span> 里填上 MC 服务端实例目录（或设置对应的环境变量），改完点下面的「重算」。
        <div style="margin-top: 8px">
          <button class="btn sm" :disabled="sync.loading" @click="reloadSyncPreview">重算</button>
        </div>
      </div>

      <template v-else-if="sync.preview && sync.preview.configured">
        <div class="ok">
          刚算过一遍：<b>新增 {{ sync.preview.totals.adds }}</b>、<b
            >要覆盖 {{ sync.preview.totals.updates }}</b
          >、<b>删除 {{ sync.preview.totals.removes }}</b>、不动 {{ sync.preview.totals.unchanged }}。
          <template v-if="sync.preview.totals.cosmetic">
            <br />
            <span class="muted">
              另有 {{ sync.preview.totals.cosmetic }} 个文件只是被模组重写了格式（换行 / 注释 / 小数写法），
              内容没变，<b>不会动</b>。
            </span>
          </template>
        </div>

        <!-- 键级影响：这是最该看的东西。整份覆盖会把库里缺的键从服务端抹掉 -->
        <div v-if="sync.preview.totals.removedKeys" class="danger-box">
          <div class="danger-head">
            ⚠ 这次推送会从服务端配置里<b>删掉 {{ sync.preview.totals.removedKeys }} 个配置项</b>
          </div>
          <div class="note" style="margin: 4px 0 0">
            原因是权威库里没有这些键（库是从整合包铺的，而服务端跑起来后模组会自己补默认键）。
            整份文件覆盖 = 库里有什么就是什么，库里缺的键会消失。
            <br />
            <span v-if="sync.preview.totals.addedKeys">
              另外会补上 {{ sync.preview.totals.addedKeys }} 个键、改写
              {{ sync.preview.totals.changedKeys }} 个值。
            </span>
            <span v-else>
              另外会改写 {{ sync.preview.totals.changedKeys }} 个值。
            </span>
            服务端那份旧文件在覆盖前会整份备份到 <span class="mono">mcs-backup/</span>，能找回。
          </div>
        </div>
        <p class="note" style="margin: 8px 0 0">
          目标实例：<span class="mono">{{ sync.preview.instanceRoot || '—' }}</span>
        </p>

        <div v-for="d in sync.preview.dirs" :key="d.path" class="field" style="margin-top: 12px">
          <label>
            <span class="mono">{{ d.path }}</span>
            <span class="muted">
              → {{ d.target }}（新增 {{ d.adds.length }} / 覆盖 {{ d.updates.length }} / 删除
              {{ d.removes.length }} / 不动 {{ d.unchanged }}）
            </span>
            <span v-if="!d.synced" class="pill amber">只报告不动作</span>
          </label>
          <div v-if="d.note" class="note">{{ d.note }}</div>
          <ul class="plain">
            <li v-for="f in d.adds" :key="`a-${f}`" class="mono">＋ {{ f }}</li>
            <li v-for="f in d.removes" :key="`r-${f}`" class="mono">－ {{ f }}</li>
            <li v-if="!d.adds.length && !d.updates.length && !d.removes.length">（无变化）</li>
          </ul>

          <!-- 真差异：不报文件名，直接给「哪个配置项从几改成几」 -->
          <div v-if="d.updates.length" class="field diff-block">
            <label class="adopt-head" @click="toggleDiff(d.path)">
              <span class="adopt-caret">{{ isDiffOpen(d.path) ? '▾' : '▸' }}</span>
              要覆盖 {{ d.updates.length }} 个文件 —— 点开看改了哪几项
            </label>
            <div v-if="isDiffOpen(d.path)">
              <div v-for="u in detailsOf(d.path)" :key="u.path" class="diff-file">
                <div class="mono diff-name">
                  {{ u.path }}
                  <span v-if="u.impact.removedKeys" class="pill red">删 {{ u.impact.removedKeys }} 键</span>
                  <span v-if="u.impact.addedKeys" class="pill blue">补 {{ u.impact.addedKeys }} 键</span>
                  <span v-if="u.impact.changedKeys" class="pill amber">改 {{ u.impact.changedKeys }} 值</span>
                </div>
                <div v-if="u.changes.length" class="diff-changes">
                  <div v-for="ch in u.changes" :key="`${u.path}-${ch.key}`" class="diff-row">
                    <span class="mono diff-key">{{ ch.key }}</span>
                    <span class="diff-from">{{ ch.before === null ? '（原来没有）' : ch.before }}</span>
                    <span class="diff-arrow">→</span>
                    <span class="diff-to">{{ ch.after === null ? '（删掉）' : ch.after }}</span>
                  </div>
                </div>
                <div v-else class="note">{{ u.reasons.join(' / ') }}</div>
              </div>
              <div v-if="!detailsOf(d.path).length" class="note">
                这几份是二进制或没法逐项解析的格式，只能整份覆盖。
              </div>
            </div>
          </div>

          <div v-if="d.skippedAdds.length" class="note">
            不推实例上没有的 {{ d.skippedAdds.length }} 个（这些位置实例上本来就没有，按规则只覆盖不新增）
          </div>

          <!-- 看着不一样、其实一样：默认收成一行，不占地方 -->
          <div v-if="d.cosmeticCount" class="note cosmetic-line">
            <span class="muted">
              {{ d.cosmeticCount }} 个文件被模组重写过格式（换行 / 注释 / 小数写法），内容一致，不动。
            </span>
            <button class="btn sm ghost" @click="toggleCosmetic(d.path)">
              {{ isCosmeticOpen(d.path) ? '收起' : '看看是哪几个' }}
            </button>
            <ul v-if="isCosmeticOpen(d.path)" class="plain" style="margin-top: 6px">
              <li v-for="c in cosmeticOf(d.path)" :key="c.path" class="mono muted">
                ~ {{ c.path }} —— {{ c.reason }}
              </li>
            </ul>
          </div>

          <!-- WO-02：服务端自有的文件，收进库才能成为权威内容 -->
          <div v-if="d.skippedRemoves.length" class="field adopt-block">
            <label class="adopt-head" @click="toggleAdopt(d.path)">
              <span class="adopt-caret">{{ isAdoptOpen(d.path) ? '▾' : '▸' }}</span>
              服务端自有 {{ d.skippedRemoves.length }} 项 —— 不同步、不删除
            </label>
            <div class="note">
              AI 生成的缓存与你在游戏里改过的数据都在这里。想让所有客户端都拿到，就把它们收进权威库。
            </div>
            <div v-if="isAdoptOpen(d.path)">
              <div class="adopt-actions">
                <button class="btn sm" :disabled="adopt.busy" @click="adoptAll(d)">全选收进库（{{ d.skippedRemoves.length }}）</button>
                <span v-if="d.removesBlocked" class="muted">{{ d.removesBlocked }}</span>
              </div>
              <div v-for="g in groupAdoptables(d)" :key="`${d.path}-${g.dir}`" class="adopt-group">
                <div class="adopt-dir mono">{{ g.dir || '（根目录）' }}</div>
                <div v-for="it in g.items" :key="it.full" class="adopt-item">
                  <span class="mono">{{ it.rel }}</span>
                  <button class="btn sm" :disabled="adopt.busy" @click="adoptOne(it.full)">收进库</button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="field">
          <label>只会留在客户端、不会进服务端的（{{ clientMods.length }} 个纯客户端 mod）</label>
          <ul class="plain">
            <li v-if="clientMods.length" class="mono">
              {{ clientMods.slice(0, 5).map((m) => m.file).join('、') }}
              <template v-if="clientMods.length > 5">……（共 {{ clientMods.length }} 个）</template>
            </li>
            <li v-else>（无）</li>
          </ul>
        </div>
        <div class="warn">
          删掉的东西都进回收站、能一键恢复；服务端 mod 改动<b>要重启实例才生效</b>，执行完我会问你要不要顺手重启。
        </div>
      </template>
      <div v-else-if="sync.error" class="warn">{{ sync.error }}</div>
      <template #footer>
        <button class="btn" @click="sync.visible = false">取消</button>
        <button
          class="btn primary"
          :disabled="sync.loading || sync.applying || !sync.preview || !sync.preview.configured"
          @click="applySync"
        >
          {{ sync.applying ? '执行中…' : '确认执行' }}
        </button>
      </template>
    </el-dialog>

    <!-- ============ 批量改类型 ============ -->
    <el-dialog v-model="batchTypeVisible" title="批量改类型" width="420px">
      <div class="field">
        <label>把已选的 {{ selected.length }} 个 mod 改成</label>
        <el-select v-model="batchType" style="width: 100%">
          <el-option v-for="o in MOD_TYPE_OPTIONS" :key="o.value" :label="o.label" :value="o.value" />
        </el-select>
      </div>
      <template #footer>
        <button class="btn" @click="batchTypeVisible = false">取消</button>
        <button class="btn primary" @click="applyBatchType">确定</button>
      </template>
    </el-dialog>

    <HistoryDialog v-model:visible="history.visible" :path="history.path" @restored="reload" />
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { api } from '../api'
import { refreshOverview } from '../store'
import { MOD_TYPE_OPTIONS, fmtBytes, fmtTime, typeMeta } from '../format'
import { confirmBox, fail, ok, toMessage, warn } from '../ui'
import HistoryDialog from '../components/HistoryDialog.vue'
import type { CosmeticItem, DirDiff, ModItem, ModType, SyncPreview, UpdateDetail } from '../types'

const mods = ref<ModItem[]>([])
const loading = ref(false)
const busy = ref(false)

const q = ref('')
const typeFilter = ref('')
const guided = ref(false)
const selected = ref<string[]>([])

const editing = ref('')
const editForm = reactive<{ name: string; desc: string; type: ModType }>({ name: '', desc: '', type: 'both' })

const filtered = computed(() => {
  const term = q.value.trim().toLowerCase()
  return mods.value.filter((m) => {
    if (typeFilter.value && m.type !== typeFilter.value) return false
    if (!term) return true
    return `${m.file} ${m.name || ''} ${m.desc || ''}`.toLowerCase().includes(term)
  })
})

const clientMods = computed(() => mods.value.filter((m) => m.type === 'client'))

const allSelected = computed(() => filtered.value.length > 0 && filtered.value.every((m) => selected.value.includes(m.file)))

function toggleAll(e: Event): void {
  const checked = (e.target as HTMLInputElement).checked
  if (checked) selected.value = Array.from(new Set([...selected.value, ...filtered.value.map((m) => m.file)]))
  else selected.value = selected.value.filter((f) => !filtered.value.some((m) => m.file === f))
}

async function reload(): Promise<void> {
  loading.value = true
  try {
    const res = await api.mods()
    mods.value = res.items || []
    const files = new Set(mods.value.map((m) => m.file))
    selected.value = selected.value.filter((f) => files.has(f))
    if (editing.value && !files.has(editing.value)) editing.value = ''
  } catch (e) {
    fail(toMessage(e))
  } finally {
    loading.value = false
  }
}

onMounted(reload)

// —— 行内编辑 ——
function startEdit(m: ModItem): void {
  editing.value = m.file
  editForm.name = m.name || ''
  editForm.desc = m.desc || ''
  editForm.type = (m.type as ModType) || 'both'
}

function cancelEdit(): void {
  editing.value = ''
}

async function saveEdit(m: ModItem): Promise<void> {
  try {
    const res = await api.patchMod(m.file, { name: editForm.name, desc: editForm.desc, type: editForm.type })
    const idx = mods.value.findIndex((x) => x.file === m.file)
    if (idx >= 0) mods.value[idx] = { ...mods.value[idx], ...res.item }
    editing.value = ''
    ok('已保存')
  } catch (e) {
    fail(toMessage(e))
  }
}

// —— 删除 ——
async function removeMod(m: ModItem): Promise<void> {
  if (!(await confirmBox(`删除「${m.file}」？会移进回收站，随时能恢复。`, '删除 mod', '删除'))) return
  try {
    await api.deleteMod(m.file)
    ok(`已移进回收站：${m.file}`)
    await reload()
    await refreshOverview()
  } catch (e) {
    fail(toMessage(e))
  }
}

// —— 批量 ——
const batchTypeVisible = ref(false)
const batchType = ref<ModType>('both')

async function batchDelete(): Promise<void> {
  if (!selected.value.length) return
  if (!(await confirmBox(`删除已选的 ${selected.value.length} 个 mod？会移进回收站，随时能恢复。`, '批量删除', '删除'))) {
    return
  }
  let done = 0
  for (const f of [...selected.value]) {
    try {
      await api.deleteMod(f)
      done++
    } catch (e) {
      fail(`${f}：${toMessage(e)}`)
    }
  }
  ok(`已移进回收站 ${done} 个`)
  await reload()
  await refreshOverview()
}

async function applyBatchType(): Promise<void> {
  const t = batchType.value
  let done = 0
  for (const f of [...selected.value]) {
    try {
      await api.patchMod(f, { type: t })
      done++
    } catch (e) {
      fail(`${f}：${toMessage(e)}`)
    }
  }
  batchTypeVisible.value = false
  ok(`已改 ${done} 个的类型`)
  await reload()
}

// —— 上传 ——
const fileInput = ref<HTMLInputElement | null>(null)
const upload = reactive({
  visible: false,
  file: null as File | null,
  uploaded: false,
  reading: false,
  busy: false,
  name: '',
  desc: '',
  type: 'both' as ModType,
})

const uploadSameFile = computed(() => {
  if (!upload.file) return ''
  return mods.value.some((m) => m.file === upload.file!.name) ? upload.file.name : ''
})
const uploadSameName = computed(() => {
  const n = upload.name.trim()
  if (!n) return ''
  const hit = mods.value.find((m) => m.name === n && m.file !== upload.file?.name)
  return hit ? hit.file : ''
})

function openUpload(): void {
  upload.visible = true
}

function resetUpload(): void {
  upload.file = null
  upload.uploaded = false
  upload.reading = false
  upload.busy = false
  upload.name = ''
  upload.desc = ''
  upload.type = 'both'
  if (fileInput.value) fileInput.value.value = ''
}

function onFileChange(e: Event): void {
  const input = e.target as HTMLInputElement
  upload.file = input.files && input.files[0] ? input.files[0] : null
  upload.uploaded = false
}

async function uploadRead(): Promise<void> {
  if (!upload.file) {
    warn('先选一个文件')
    return
  }
  const fd = new FormData()
  fd.append('file', upload.file)
  upload.reading = true
  upload.busy = true
  try {
    const res = await api.uploadMod(fd)
    upload.uploaded = true
    upload.name = res.item.name || res.detected?.name || ''
    upload.desc = res.item.desc || res.detected?.desc || ''
    upload.type = (res.item.type as ModType) || 'both'
    ok('已上传并读取信息，确认无误后点“保存”')
    await reload()
  } catch (e) {
    fail(toMessage(e))
  } finally {
    upload.reading = false
    upload.busy = false
  }
}

async function saveUploadMeta(): Promise<void> {
  if (!upload.file) return
  upload.busy = true
  try {
    await api.patchMod(upload.file.name, { name: upload.name, desc: upload.desc, type: upload.type })
    ok('已保存：清单已刷新')
    upload.visible = false
    await reload()
    await refreshOverview()
  } catch (e) {
    fail(toMessage(e))
  } finally {
    upload.busy = false
  }
}

// —— 刷新清单 / 同步 / 重启 ——
async function refreshManifest(): Promise<void> {
  busy.value = true
  try {
    const res = await api.manifestRefresh()
    ok(`清单已刷新：版本 ${res.version}`)
    await reload()
    await refreshOverview()
  } catch (e) {
    fail(toMessage(e))
  } finally {
    busy.value = false
  }
}

const sync = reactive({
  visible: false,
  loading: false,
  applying: false,
  error: '',
  preview: null as SyncPreview | null,
})

async function openSync(): Promise<void> {
  sync.visible = true
  sync.error = ''
  sync.preview = null
  sync.loading = true
  try {
    sync.preview = await api.syncPreview()
  } catch (e) {
    sync.error = toMessage(e)
  } finally {
    sync.loading = false
  }
}

/** 配置改过之后在弹窗里重算（未配置时点「重算」会继续提示没配置） */
async function reloadSyncPreview(): Promise<void> {
  sync.loading = true
  sync.error = ''
  try {
    sync.preview = await api.syncPreview()
  } catch (e) {
    sync.preview = null
    sync.error = toMessage(e)
  } finally {
    sync.loading = false
  }
}

async function applySync(): Promise<void> {
  sync.applying = true
  try {
    const res = await api.syncApply()
    // ok:false 也要看（未配置实例、部分失败、已回滚），不能一律报成功
    if (!res.ok) {
      const detail = res.failed?.length
        ? `\n失败 ${res.failed.length} 项：${res.failed
            .slice(0, 5)
            .map((f) => `${f.path}（${f.error}）`)
            .join('、')}`
        : ''
      const head = res.rolledBack ? '同步失败，已回滚，实例保持原样' : '同步没有完成'
      warn(`${head}：${res.message || '未知原因'}${detail}`)
      await reload()
      return
    }
    sync.visible = false
    const failedNote = res.failed?.length ? `，${res.failed.length} 项失败` : ''
    ok(`已完成：新增 ${res.added}、覆盖 ${res.updated}、删除 ${res.removed}（版本 ${res.version ?? '—'}）${failedNote}`)
    await reload()
    await refreshOverview()
    if (await confirmBox('服务端 mod 改动要重启实例才生效，现在顺手重启吗？', '重启实例', '现在重启')) {
      await doRestart()
    }
  } catch (e) {
    fail(toMessage(e))
  } finally {
    sync.applying = false
  }
}

// —— 收进库（WO-02）——
const adopt = reactive({
  busy: false,
  open: {} as Record<string, boolean>,
})

/** 真差异明细：默认展开（这是用户最想看的东西），可以收起 */
const diffOpen = reactive<Record<string, boolean>>({})
const cosmeticOpen = reactive<Record<string, boolean>>({})

function isDiffOpen(path: string): boolean {
  return diffOpen[path] !== false
}

function toggleDiff(path: string): void {
  diffOpen[path] = !isDiffOpen(path)
}

function isCosmeticOpen(path: string): boolean {
  return cosmeticOpen[path] === true
}

function toggleCosmetic(path: string): void {
  cosmeticOpen[path] = !isCosmeticOpen(path)
}

/** 某条目录规则里「真要覆盖」的那些文件及其改动明细。 */
function detailsOf(dirPath: string): UpdateDetail[] {
  const p = sync.preview
  if (!p) return []
  return (p.updateDetails || []).filter((u) => u.path === dirPath || u.path.startsWith(`${dirPath}/`))
}

/** 某条目录规则里「看着不一样、其实一样」的那些文件。 */
function cosmeticOf(dirPath: string): CosmeticItem[] {
  const p = sync.preview
  if (!p) return []
  return (p.cosmetic || []).filter((c) => c.path === dirPath || c.path.startsWith(`${dirPath}/`))
}

function isAdoptOpen(path: string): boolean {
  return adopt.open[path] === true
}

function toggleAdopt(path: string): void {
  adopt.open[path] = !adopt.open[path]
}

interface AdoptGroup {
  dir: string
  items: Array<{ rel: string; full: string }>
}

/** 按目录分组列出可收项：config/ 下动辄上百个文件，平铺没法看。 */
function groupAdoptables(d: DirDiff): AdoptGroup[] {
  const map = new Map<string, AdoptGroup['items']>()
  for (const rel of d.skippedRemoves) {
    const full = `${d.path}/${rel}`
    const cut = rel.lastIndexOf('/')
    const dir = cut < 0 ? '' : rel.slice(0, cut)
    if (!map.has(dir)) map.set(dir, [])
    map.get(dir)!.push({ rel: cut < 0 ? rel : rel.slice(cut + 1), full })
  }
  return Array.from(map.entries())
    .map(([dir, items]) => ({ dir, items: items.sort((a, b) => a.rel.localeCompare(b.rel)) }))
    .sort((a, b) => a.dir.localeCompare(b.dir))
}

async function doAdopt(paths: string[]): Promise<void> {
  adopt.busy = true
  try {
    const first = await api.adopt(paths, false)
    const adopted = [...first.adopted]
    const unchanged = [...first.unchanged]
    const failed = [...first.failed]
    let version = first.version
    let stillConflicting = 0

    // 仓库里已有同名文件且内容不同：第一次不覆盖，问清楚再来
    if (first.needsConfirm?.length) {
      const preview = first.needsConfirm.slice(0, 5).join('\n')
      const more = first.needsConfirm.length > 5 ? `\n……共 ${first.needsConfirm.length} 个` : ''
      const yes = await confirmBox(
        `权威库里已有同名文件且内容不同，覆盖后就以实例上的这份为准了：\n\n${preview}${more}\n\n确定覆盖吗？`,
        '覆盖权威库里的同名文件',
        '覆盖'
      )
      if (yes) {
        const second = await api.adopt(first.needsConfirm, true)
        adopted.push(...second.adopted)
        unchanged.push(...second.unchanged)
        failed.push(...second.failed)
        stillConflicting = second.needsConfirm?.length ?? 0
        version = second.version ?? version
      } else {
        stillConflicting = first.needsConfirm.length
      }
    }

    const parts: string[] = []
    if (adopted.length) parts.push(`收进库 ${adopted.length} 个`)
    if (unchanged.length) parts.push(`${unchanged.length} 个内容相同、没动`)
    if (stillConflicting) parts.push(`${stillConflicting} 个内容冲突、保持库里原样`)
    if (failed.length) parts.push(`${failed.length} 个失败`)

    if (!adopted.length && failed.length) {
      warn(`收进库没有完成：${failed.slice(0, 3).map((f) => f.error).join('、')}`)
      return
    }
    ok(`完成：${parts.join('、') || '没有变化'}（版本 ${version ?? '—'}）。别的客户端下次同步会拿到这些文件。`)
    await reloadSyncPreview()
    await refreshOverview()
  } catch (e) {
    fail(toMessage(e))
  } finally {
    adopt.busy = false
  }
}

async function adoptAll(d: DirDiff): Promise<void> {
  const paths = d.skippedRemoves.map((rel) => `${d.path}/${rel}`)
  if (!paths.length) return
  const yes = await confirmBox(
    `这 ${paths.length} 个文件会进入权威库，之后会下发给所有客户端。确定？`,
    '收进权威库',
    '确定收进库'
  )
  if (!yes) return
  await doAdopt(paths)
}

async function adoptOne(full: string): Promise<void> {
  const yes = await confirmBox(
    `${full} 会进入权威库，之后会下发给所有客户端。确定？`,
    '收进权威库',
    '确定收进库'
  )
  if (!yes) return
  await doAdopt([full])
}

async function doRestart(): Promise<void> {  try {
    const res = await api.instanceRestart()
    ok(res.message || '已发出重启指令')
  } catch (e) {
    fail(toMessage(e))
  }
}

async function restartInstance(): Promise<void> {
  if (!(await confirmBox('重启 MC 服务端实例？正在玩的玩家会掉线。', '重启服务端实例', '重启'))) return
  busy.value = true
  try {
    await doRestart()
    await refreshOverview()
  } finally {
    busy.value = false
  }
}

// —— 历史 ——
const history = reactive({ visible: false, path: '' })
function openHistory(m: ModItem): void {
  history.path = `${m.dir || 'mods'}/${m.file}`
  history.visible = true
}
</script>
