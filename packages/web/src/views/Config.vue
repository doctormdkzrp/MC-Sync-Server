<template>
  <section>
    <div class="grid2">
      <div class="tree-wrap">
        <div class="tree-head">
          <b style="font-size: 13px">config 目录</b>
          <span class="muted">{{ headHint }}</span>
          <span style="flex: 1"></span>
          <button class="btn sm" @click="openStrategyAll">同步方式</button>
          <button class="btn sm" :disabled="inb.busy" @click="openInbound">
            {{ inb.busy ? '扫描中…' : '游戏里改过的' }}
            <span v-if="inb.scan && inb.scan.candidates.length" class="pill amber" style="margin-left: 4px">
              {{ inb.scan.candidates.length }}
            </span>
          </button>
          <button class="btn sm" :disabled="rootLoading" @click="reload">{{ rootLoading ? '加载中…' : '刷新' }}</button>
        </div>
        <div class="tree">
          <div
            v-for="r in rows"
            :key="r.key"
            class="ti"
            :class="{ on: active === r.node.path, dir: r.node.isDir, ph: r.placeholder }"
            :style="{ paddingLeft: 4 + r.depth * 13 + 'px' }"
            :title="r.placeholder ? '' : r.node.path"
            @click="onRow(r)"
          >
            <span class="caret">{{ r.node.isDir ? (expanded.has(r.node.path) ? '▾' : '▸') : '' }}</span>
            <span class="nm">{{ r.node.name }}</span>
            <span v-if="!r.placeholder" style="flex: 1"></span>
            <button
              v-if="!r.placeholder && canSetStrategy(r.node)"
              class="stgchip"
              :class="chipClass(r.node.strategy || 'shared')"
              :title="strategyTitle(r.node)"
              @click.stop="openStrategy(r)"
            >
              {{ chipText(r.node) }}
            </button>
            <span
              v-else-if="!r.placeholder && r.node.strategy && r.node.strategy !== 'shared'"
              class="stgchip"
              :class="chipClass(r.node.strategy)"
              :title="strategyTitle(r.node)"
            >
              {{ chipText(r.node) }}
            </span>
          </div>
          <div v-if="!rows.length && !rootLoading" class="ti ph" style="padding-left: 4px">
            {{ rootLoading ? '加载中…' : '没有可编辑的 config 文件' }}
          </div>
        </div>
      </div>

      <div class="editor">
        <div class="tabs2">
          <b class="mono" style="font-size: 13px">{{ active || '（左侧选一个文件）' }}</b>
          <span v-if="active" class="pill gray">最后改：{{ fmtTime(meta.mtime) }}</span>
          <span v-if="active" class="pill gray">{{ fmtBytes(meta.size) }}</span>
          <span v-if="dirty" class="pill amber">未保存</span>
          <span style="flex: 1"></span>
          <button class="btn sm" :disabled="!active || readOnly || !dirty || saving" @click="() => save(false)">
            {{ saving ? '保存中…' : '保存' }}
          </button>
          <button
            class="btn sm primary"
            :disabled="!active || readOnly || !dirty || saving"
            title="存进权威库，并立刻推到这个服务端实例（省得再去点「同步到 MC 服务端」）"
            @click="() => save(true)"
          >
            {{ saving ? '处理中…' : '保存并推到服务端' }}
          </button>
          <button class="btn sm" :disabled="!active || !dirty" @click="discard">放弃改动</button>
          <button v-if="active" class="btn sm" @click="openHistory">历史</button>
        </div>

        <div v-if="!active" class="wrap-empty" style="padding: 60px 20px">
          左侧点开目录、选一个 config 文件即可在线编辑（带行号、可搜索 Ctrl/Cmd+F）。
        </div>
        <template v-else>
          <div v-if="meta.binary" class="warn" style="margin: 10px">
            这是二进制或超大（&gt;2MB）文件，只读，不能在线改。
          </div>
          <CodeEditor
            ref="editorRef"
            :key="active"
            v-model="content"
            :readonly="readOnly"
            :json-mode="isJson"
          />
        </template>
      </div>
    </div>

    <p class="note" style="margin-top: 10px">
      Config 只给“能改”：带行号、能搜索、保存前自动留旧版（点“历史”能一键还原）；没有 mod 那些“名字/简介/类型”字段。
      目录树按「点开一级读一级」加载——首次进页只读顶层，点开目录才读它下面那一级，不用再等整棵树。<br />
      每行右边的小标签是这份配置的<b>同步方式</b>：<span class="stgchip gray">统一</span> 全服一份（默认）、
      <span class="stgchip blue">每人一份</span> 各档案各存一份、<span class="stgchip purple">按项</span> 逐项合并。
      点它就能改；带 <span class="muted">↑</span> 的是跟上层目录走。
    </p>
  </section>

  <!-- ============ 游戏里改过的配置：收进权威库 ============ -->
  <el-dialog v-model="inb.visible" title="游戏里改过的配置 —— 收进权威库" width="760px">
    <div v-if="inb.busy" class="note">正在扫服务端实例的 config…（1.7 万个文件，大约三秒）</div>
    <template v-else-if="inb.scan">
      <p class="note" style="margin-top: 0">
        扫了 <b>{{ inb.scan.scanned }}</b> 个文件，用时 {{ inb.scan.elapsedMs }} 毫秒。
        下面这些是<b>实例上跟库里不一样、而且不是模组重写格式</b>的那些 —— 你在游戏里调过的参数就在这儿。
      </p>

      <div v-if="!inb.scan.candidates.length" class="ok">
        没有发现差异。实例上的 config 跟权威库一致（模组重写的换行/注释不算差异）。
      </div>

      <template v-else>
        <div class="warn">
          勾中的会<b>整份覆盖库里那份</b>（旧版本自动留历史，能一键还原）。
          收进库之后，所有客户端下次启动都会拿到这个值。
        </div>

        <div v-for="c in inb.scan.candidates" :key="c.path" class="inb-item">
          <label class="inb-head">
            <input v-model="inb.selected" type="checkbox" :value="c.path" />
            <span class="mono">{{ c.path }}</span>
            <span class="pill" :class="c.inRepo ? 'amber' : 'blue'">
              {{ c.inRepo ? `${c.changes.length} 项不同` : '库里没有这个文件' }}
            </span>
            <span class="muted">{{ fmtBytes(c.size) }}</span>
          </label>
          <div v-if="c.changes.length" class="diff-changes">
            <div v-for="ch in c.changes" :key="`${c.path}-${ch.key}`" class="diff-row">
              <span class="mono diff-key">{{ ch.key }}</span>
              <span class="diff-from">{{ ch.before === null ? '（库里没有）' : ch.before }}</span>
              <span class="diff-arrow">→</span>
              <span class="diff-to">{{ ch.after === null ? '（删掉）' : ch.after }}</span>
            </div>
          </div>
          <div v-else class="note">{{ c.reasons.join(' / ') }}</div>
        </div>
      </template>
    </template>
    <div v-else-if="inb.error" class="warn">{{ inb.error }}</div>

    <template #footer>
      <button class="btn" @click="inb.visible = false">关闭</button>
      <button class="btn" :disabled="inb.busy" @click="rescanInbound">重扫</button>
      <button
        class="btn primary"
        :disabled="inb.busy || !inb.scan || !inb.selected.length"
        @click="applyInbound"
      >
        {{ inb.applying ? '收进库中…' : `收进库（${inb.selected.length}）` }}
      </button>
    </template>
  </el-dialog>

  <HistoryDialog v-model:visible="history.visible" :path="history.path" @restored="onRestored" />
  <StrategyDialog
    v-model:visible="strategyDlg.visible"
    :path="strategyDlg.path"
    :is-dir="strategyDlg.isDir"
    :current-mode="strategyDlg.currentMode"
    :own-mode="strategyDlg.ownMode"
    :inherited-prefix="strategyDlg.linePrefix"
    :inherited-key-style="strategyDlg.keyStyle"
    @changed="onStrategyChanged"
  />
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import { api } from '../api'
import { refreshOverview } from '../store'
import { fmtBytes, fmtTime } from '../format'
import { confirmBox, fail, ok, toMessage, warn } from '../ui'
import CodeEditor from '../components/CodeEditor.vue'
import HistoryDialog from '../components/HistoryDialog.vue'
import StrategyDialog from '../components/StrategyDialog.vue'
import type { ConfigTreeEntry, InboundScan, KeyStyle, StrategyMode, TimeLike } from '../types'

interface Row {
  key: string
  node: ConfigTreeEntry
  depth: number
  placeholder?: boolean
}

/** 已加载的每一层：目录路径 -> 直接子项（'' = 顶层） */
const children = reactive(new Map<string, ConfigTreeEntry[]>())
const expanded = reactive(new Set<string>())
const loading = reactive(new Set<string>())
const rootLoading = ref(false)
/** 可设策略的顶层目录（后端 overridableDirs）：只有它下面的路径才允许挑同步方式 */
const overridableDirs = ref<string[]>([])

const active = ref('')
const content = ref('')
const original = ref('')
const saving = ref(false)
const meta = reactive<{ size: number; mtime: TimeLike; binary: boolean }>({ size: 0, mtime: null, binary: false })
/** CodeEditor 会攒 300ms 才把文本抛上来，保存/切换前先冲掉，不然会丢掉最后几个字 */
const editorRef = ref<{ flush: () => void } | null>(null)

function flushEditor(): void {
  editorRef.value?.flush()
}

const dirty = computed(() => active.value !== '' && content.value !== original.value)
const readOnly = computed(() => meta.binary)
const isJson = computed(() => active.value.toLowerCase().endsWith('.json'))

const topEntries = computed<ConfigTreeEntry[]>(() => children.get('') ?? [])
const headHint = computed(() => {
  const n = topEntries.value.length
  if (rootLoading.value) return '加载中…'
  if (!n) return ''
  return `顶层 ${n} 项 · 点目录展开`
})

/** 把展开的树摊平成可渲染的行（只摊开已加载的层）。 */
const rows = computed<Row[]>(() => {
  const out: Row[] = []
  const walk = (dir: string, depth: number): void => {
    for (const node of children.get(dir) ?? []) {
      out.push({ key: node.path, node, depth })
      if (!node.isDir || !expanded.has(node.path)) continue
      const kids = children.get(node.path)
      if (kids) {
        if (!kids.length) {
          out.push({
            key: `${node.path}#empty`,
            node: { path: '', name: '（空目录）', isDir: false, size: 0, mtime: null },
            depth: depth + 1,
            placeholder: true,
          })
        } else {
          walk(node.path, depth + 1)
        }
      } else {
        out.push({
          key: `${node.path}#loading`,
          node: { path: '', name: '加载中…', isDir: false, size: 0, mtime: null },
          depth: depth + 1,
          placeholder: true,
        })
      }
    }
  }
  walk('', 0)
  return out
})

/**
 * 这一条能不能设策略：后端要求路径必须在「全服统一目录」的下层（startsWith(`${base}/`)），
 * base 目录本身反而不行。后端 /config/tree 的 canSetStrategy 对目录一律给 false，不够用，
 * 所以这里按 overridableDirs 前缀自己算。
 */
function canSetStrategy(node: ConfigTreeEntry): boolean {
  if (!node.path) return false
  return overridableDirs.value.some((base) => base !== node.path && node.path.startsWith(`${base}/`))
}

async function loadOverridable(): Promise<void> {
  try {
    const st = await api.configStrategy()
    overridableDirs.value = st.overridableDirs || []
  } catch {
    /* 拿不到就当作都不能设，标签退化为只读显示 */
    overridableDirs.value = []
  }
}

async function loadDir(dir: string): Promise<void> {
  if (loading.has(dir)) return
  loading.add(dir)
  try {
    const res = await api.configTree(dir)
    children.set(dir, res.entries || [])
  } catch (e) {
    fail(toMessage(e))
  } finally {
    loading.delete(dir)
  }
}

async function reload(): Promise<void> {
  children.clear()
  expanded.clear()
  rootLoading.value = true
  await Promise.all([loadDir(''), loadOverridable()])
  rootLoading.value = false
}

onMounted(async () => {
  rootLoading.value = true
  await Promise.all([loadDir(''), loadOverridable()])
  rootLoading.value = false
})

async function onRow(r: Row): Promise<void> {
  if (r.placeholder) return
  if (r.node.isDir) {
    if (expanded.has(r.node.path)) {
      expanded.delete(r.node.path)
    } else {
      expanded.add(r.node.path)
      if (!children.has(r.node.path)) await loadDir(r.node.path)
    }
    return
  }
  await openFile(r.node.path)
}

async function openFile(path: string): Promise<void> {
  if (path === active.value) return
  flushEditor() // 脏检查要用最新文本，否则最后一个字还没到就会误判「没改动」
  if (dirty.value && !(await confirmBox('当前文件的改动还没保存，切换会丢失改动。继续？', '放弃改动', '放弃并切换'))) {
    return
  }
  // 先取回来再切 active：取失败就保持原来选中的文件，不要留个空编辑器
  try {
    const f = await api.configFile(path)
    active.value = path
    original.value = f.content ?? ''
    content.value = f.content ?? ''
    meta.size = f.size
    meta.mtime = f.mtime
    meta.binary = !!f.binary
  } catch (e) {
    fail(toMessage(e))
  }
}

async function save(push = false): Promise<void> {
  flushEditor() // 把编辑器里还没抛上来的最后几个字先同步过来
  if (!active.value || readOnly.value || !dirty.value) return
  saving.value = true
  try {
    const res = await api.saveConfigFile(active.value, content.value, push)
    original.value = content.value
    const hist = res.historyId ? `（历史 ${res.historyId}）` : ''
    if (push && res.pushed) {
      // 推失败不等于保存失败：库里已经改好了，只是还没落到服务端，要把原因说清楚
      if (res.pushed.ok) ok(`已存进库并推到服务端：${res.pushed.message}${hist}`)
      else warn(`已存进库，但没推到服务端：${res.pushed.message}${hist}`)
    } else {
      ok(`已保存：旧版自动留档${hist}`)
    }
    try {
      const f = await api.configFile(active.value)
      meta.size = f.size
      meta.mtime = f.mtime
    } catch {
      /* mtime 刷新失败不影响保存结果 */
    }
    await refreshOverview()
  } catch (e) {
    fail(toMessage(e))
  } finally {
    saving.value = false
  }
}

async function discard(): Promise<void> {
  if (!dirty.value) return
  if (!(await confirmBox('放弃改动，恢复到最后保存的样子？', '放弃改动', '放弃'))) return
  content.value = original.value
}

// ---- 游戏里改过的配置（实例 → 库）----
const inb = reactive<{
  visible: boolean
  busy: boolean
  applying: boolean
  error: string
  scan: InboundScan | null
  selected: string[]
}>({ visible: false, busy: false, applying: false, error: '', scan: null, selected: [] })

async function scanInbound(): Promise<void> {
  inb.busy = true
  inb.error = ''
  try {
    const r = await api.syncInbound()
    inb.scan = r
    // 默认全不勾：整份覆盖库是有代价的动作，得由人挑
    inb.selected = []
  } catch (e) {
    inb.scan = null
    inb.error = toMessage(e)
  } finally {
    inb.busy = false
  }
}

async function openInbound(): Promise<void> {
  inb.visible = true
  if (!inb.scan) await scanInbound()
}

async function rescanInbound(): Promise<void> {
  await scanInbound()
}

async function applyInbound(): Promise<void> {
  if (!inb.selected.length) return
  inb.applying = true
  try {
    const r = await api.syncInboundApply(inb.selected)
    if (!r.ok) {
      fail(`收进库没完成：${r.failed.map((f) => `${f.path}（${f.error}）`).join('、')}`)
    } else {
      ok(`已收进库 ${r.written.length} 份${typeof r.version === 'number' ? `（版本 ${r.version}）` : ''}`)
    }
    inb.visible = false
    inb.scan = null
    // 收完库变了，正在编辑的文件要从头读一遍
    if (active.value) await openFile(active.value)
    await refreshOverview()
  } catch (e) {
    fail(toMessage(e))
  } finally {
    inb.applying = false
  }
}

const history = reactive({ visible: false, path: '' })
function openHistory(): void {
  if (!active.value) return
  history.path = active.value
  history.visible = true
}

// ---- 同步方式（全服统一 / 每人一份 / 按项合并）----
const strategyDlg = reactive<{
  visible: boolean
  path: string
  isDir: boolean
  currentMode?: StrategyMode
  ownMode?: StrategyMode
  linePrefix?: string
  keyStyle?: KeyStyle
}>({ visible: false, path: '', isDir: false })

/** 标签文案：继承来的加个 ↑，自己设的加个圆点，一眼看出是跟上层走还是自己定的。 */
function chipText(node: ConfigTreeEntry): string {
  const m = node.strategy || 'shared'
  if (m === 'shared') return '统一'
  const base = m === 'union' ? '每人一份' : '按项'
  return node.strategyInherited ? `${base} ↑` : `${base} ●`
}

function chipClass(m: StrategyMode): string {
  return m === 'union' ? 'blue' : m === 'line-union' ? 'purple' : 'gray'
}

function strategyTitle(node: ConfigTreeEntry): string {
  const m = node.strategy || 'shared'
  const head =
    m === 'shared'
      ? '全服统一（默认）：客户端改了会被服务端覆盖'
      : m === 'union'
        ? '每人一份：各档案各存一份'
        : `按项合并：逐项合并${node.linePrefix ? `（前缀 ${node.linePrefix}）` : ''}`
  const tail = node.strategyInherited ? ' · 跟上层目录走' : m === 'shared' ? '' : ' · 自己设的'
  return `${head}${tail}｜点这里改`
}

function openStrategy(r: Row): void {
  if (r.placeholder) return
  const node = r.node
  strategyDlg.path = node.path
  strategyDlg.isDir = node.isDir
  strategyDlg.currentMode = node.strategy || 'shared'
  strategyDlg.ownMode = node.strategyInherited ? undefined : node.strategy === 'shared' ? 'shared' : node.strategy
  strategyDlg.linePrefix = node.linePrefix
  strategyDlg.keyStyle = node.keyStyle
  strategyDlg.visible = true
}

function openStrategyAll(): void {
  strategyDlg.path = ''
  strategyDlg.isDir = false
  strategyDlg.currentMode = undefined
  strategyDlg.ownMode = undefined
  strategyDlg.visible = true
}

/** 改完策略：把已经读过的层重读一遍（标签要跟着变），展开状态和正在编辑的文件都不动。 */
async function onStrategyChanged(): Promise<void> {
  await loadOverridable()
  const dirs = Array.from(children.keys())
  for (const d of dirs) {
    try {
      const res = await api.configTree(d)
      children.set(d, res.entries || [])
    } catch {
      /* 单层刷新失败不影响别的层 */
    }
  }
}

async function onRestored(): Promise<void> {
  if (active.value) await openFile(active.value)
  await refreshOverview()
}

onBeforeRouteLeave(async () => {
  flushEditor()
  if (!dirty.value) return true
  return confirmBox('Config 有改动还没保存，确定离开？', '未保存的改动', '离开')
})
</script>
