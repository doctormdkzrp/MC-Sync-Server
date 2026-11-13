<template>
  <el-dialog
    :model-value="visible"
    :title="path ? `「${path}」的同步方式` : '同步方式一览'"
    width="620px"
    @update:model-value="(v: boolean) => emit('update:visible', v)"
  >
    <div v-if="path" class="stg-body">
      <p class="note" style="margin: 0 0 10px">
        决定这份配置在客户端之间怎么同步。默认<b>全服统一</b>（服务端说了算）；HUD / 界面 / 布局这类各人各样的，
        改成<b>每人一份</b>；同一玩家多台机器各调各的、还想让别的项保留，用<b>按项合并</b>。
      </p>

      <el-radio-group v-model="mode" class="stg-modes">
        <el-radio value="shared">
          全服统一
          <span class="muted">（默认；客户端改了会被服务端覆盖）</span>
        </el-radio>
        <el-radio value="union">
          每人一份
          <span class="muted">（各档案各存一份，互不覆盖）</span>
        </el-radio>
        <el-radio value="line-union" :disabled="isDir">
          按项合并
          <span class="muted">{{ isDir ? '（只能给单个文件用）' : '（逐项合并，别的项不丢）' }}</span>
        </el-radio>
      </el-radio-group>

      <div v-if="mode === 'line-union'" class="stg-key">
        <label class="row">
          <span class="lb">行前缀</span>
          <el-input
            v-model="linePrefix"
            :placeholder="keyStyle === 'prefix' ? '必填，例如 key_' : '留空＝不限行首（推荐）'"
            style="width: 220px"
          />
        </label>
        <label class="row">
          <span class="lb">取键方式</span>
          <el-select v-model="keyStyle" style="width: 260px">
            <el-option value="option" label="按第一个 = 取键（Forge 的 B:名字=值 / 名字=值）" />
            <el-option value="prefix" label="行以「行前缀」开头，取第一个 : 或 = 之前（按键行 key_xxx:值）" />
          </el-select>
        </label>
        <p class="note" style="margin: 6px 0 0">
          只适合<b>一行一项</b>的配置；含多行列表（<span class="mono">S:某名 &lt;</span> … <span class="mono">&gt;</span>）、JSON、XML 的请用「每人一份」。
          另外 <span class="mono">[小节]</span> 这种段落头没有键，会被整行跳过；<b>不同小节里的同名项会互相覆盖</b>（只按名字认，不看小节）。
        </p>
      </div>

      <p v-if="changed" class="warn" style="margin: 10px 0 0">
        {{ hint }}
      </p>
      <p v-else-if="ownIsInherited" class="note" style="margin: 10px 0 0">
        这一条现在是<b>跟上层目录走</b>（{{ modeLabel(currentEffective) }}）。要单独定就在这里选一个再应用；
        不改就保持继承。
      </p>
    </div>

    <div v-if="state.overrides.length" style="margin-top: 14px">
      <b style="font-size: 13px">已经设了 {{ state.overrides.length }} 处</b>
      <table style="margin-top: 6px">
        <thead>
          <tr>
            <th>路径</th>
            <th>方式</th>
            <th>细节</th>
            <th class="right">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="o in state.overrides" :key="o.path">
            <td class="mono">{{ o.path }}</td>
            <td>{{ modeLabel(o.mode) }}</td>
            <td class="desc">
              {{ o.mode === 'line-union' ? `${o.keyStyle === 'prefix' ? '按键行' : '按 = 取键'}${o.linePrefix ? ` · 前缀 ${o.linePrefix}` : ''}` : '—' }}
            </td>
            <td class="right">
              <button class="btn sm" @click="apply(o.path, 'shared')">改回统一</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-else class="wrap-empty" style="padding: 14px">当前全部是「全服统一」，没有任何例外。</p>

    <template #footer>
      <span class="muted" style="float: left; font-size: 12px">{{ footerHint }}</span>
      <button class="btn" @click="emit('update:visible', false)">关闭</button>
      <button v-if="path" class="btn primary" :disabled="busy || !changed" @click="apply()">
        {{ busy ? '应用中…' : changed ? '应用' : '未改变' }}
      </button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { api } from '../api'
import { fail, ok, toMessage } from '../ui'
import type { KeyStyle, StrategyMode, StrategyState } from '../types'

const props = defineProps<{
  visible: boolean
  /** 要设策略的路径；空字符串＝只列已设的策略 */
  path: string
  isDir: boolean
  /** 这一条当前生效的方式（含继承） */
  currentMode?: StrategyMode
  /** 这一条自己设的方式（没有＝继承或统一） */
  ownMode?: StrategyMode
  inheritedPrefix?: string
  inheritedKeyStyle?: KeyStyle
}>()
const emit = defineEmits<{ 'update:visible': [value: boolean]; changed: [] }>()

const state = reactive<StrategyState>({ overrides: [], dirs: [], overridableDirs: [] })
const mode = ref<StrategyMode>('shared')
const linePrefix = ref('')
const keyStyle = ref<KeyStyle>('option')
const busy = ref(false)

const isDir = computed(() => props.isDir)

/** 当前真正生效的方式（可能是从上层继承来的） */
const currentEffective = computed<StrategyMode>(() => props.currentMode ?? 'shared')
/** 这一条自己没设过、方式是上层给的 */
const ownIsInherited = computed(() => props.ownMode === undefined && currentEffective.value !== 'shared')

/**
 * 有没有改动。「应用」只在真改了才可点：
 * 一打开就把继承值当成「已选」并允许保存，会把上层规则固化成这一条自己的 override。
 */
const changed = computed(() => {
  if (!props.path) return false
  if (mode.value !== currentEffective.value) return true
  // 方式没变，但「按项合并」的行前缀/取键方式改过 —— 也是要写一条自己的 override
  if (mode.value === 'line-union') {
    return linePrefix.value !== (props.inheritedPrefix ?? '') || keyStyle.value !== (props.inheritedKeyStyle ?? 'option')
  }
  return false
})

const hint = computed(() =>
  mode.value === 'union'
    ? '切「每人一份」时，会按现在这份全服统一的内容，给每个已有档案铺一份底稿：之后各改各的，谁也不会把谁盖回去。'
    : mode.value === 'line-union'
      ? '切「按项合并」时，同样会给每个已有档案按当前内容生成一份「按键行」底稿：之后同一玩家不同机器的改动逐项合并，不会整文件互相覆盖。'
      : '改回「全服统一」后，客户端那份就重新由服务端说了算；profiles/ 里各自留下的副本不会删（对同步没影响）。',
)
const footerHint = computed(() => {
  if (!props.path) return ''
  return currentEffective.value === 'shared' ? '当前：全服统一' : `当前：${modeLabel(currentEffective.value)}`
})

function modeLabel(m: StrategyMode): string {
  return m === 'union' ? '每人一份' : m === 'line-union' ? '按项合并' : '全服统一'
}

async function loadState(): Promise<void> {
  try {
    const res = await api.configStrategy()
    state.overrides = res.overrides || []
    state.dirs = res.dirs || []
    state.overridableDirs = res.overridableDirs || []
  } catch (e) {
    fail(toMessage(e))
  }
}

watch(
  () => props.visible,
  async (v) => {
    if (!v) return
    mode.value = props.currentMode ?? 'shared'
    linePrefix.value = props.inheritedPrefix ?? ''
    keyStyle.value = props.inheritedKeyStyle ?? 'option'
    await loadState()
  },
  { immediate: true },
)

async function apply(target?: string, force?: StrategyMode): Promise<void> {
  const p = target ?? props.path
  if (!p) return
  const m = force ?? mode.value
  // 后端会把这条路挡成 400，这里先说清楚，别等报错
  if (m === 'line-union' && keyStyle.value === 'prefix' && !linePrefix.value.trim()) {
    fail('「按键行」取键方式必须填行前缀（例如 key_）')
    return
  }
  busy.value = true
  try {
    const res = await api.setConfigStrategy({
      path: p,
      mode: m,
      ...(m === 'line-union' ? { linePrefix: linePrefix.value, keyStyle: keyStyle.value } : {}),
    })
    const seeded = res.seeded?.files
      ? `（已给 ${res.seeded.profiles.length} 个档案铺底：${res.seeded.profiles.join('、')}，共 ${res.seeded.files} 个文件）`
      : ''
    ok(`${p} → ${modeLabel(m)}${seeded}`)
    await loadState()
    emit('changed')
    if (!target) emit('update:visible', false)
  } catch (e) {
    fail(toMessage(e))
  } finally {
    busy.value = false
  }
}
</script>
