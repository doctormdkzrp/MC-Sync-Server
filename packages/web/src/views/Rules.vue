<template>
  <section>
    <div class="panel">
      <div class="bar">
        <b style="font-size: 13.5px">从模板开始</b>
        <span class="muted">换个整合包、或者第一次配，先套一个模板，再在下面逐条微调</span>
        <span style="flex: 1"></span>
        <el-select v-model="presetId" placeholder="选一个整合包模板" style="width: 300px" size="small">
          <el-option v-for="p in presets" :key="p.id" :label="`${p.name} —— ${p.description}`" :value="p.id" />
        </el-select>
        <button class="btn sm" :disabled="!presetId || busy" @click="applyPreset">套用</button>
      </div>
      <div v-if="!presets.length" class="note" style="border-bottom: 0">
        后端没有返回模板列表（GET /api/dirs/rules 的 presets 为空），直接手工编辑下面的规则即可。
      </div>
    </div>

    <div class="panel">
      <div class="bar">
        <b style="font-size: 13.5px">目录规则</b>
        <span class="muted">
          共 {{ rules.length }} 条 ·
          <span v-if="overridden">面板覆盖中（已保存到本地数据目录）</span>
          <span v-else>当前用的是 config.json 里的规则</span>
        </span>
        <span style="flex: 1"></span>
        <button class="btn sm" :disabled="busy" @click="addRule">＋ 加一条</button>
        <button class="btn sm" :disabled="busy" @click="checkNow">检查</button>
        <button class="btn sm danger" :disabled="busy" @click="resetToConfig">恢复 config.json 默认</button>
        <button class="btn sm primary" :disabled="busy || !dirty" @click="save">
          {{ busy ? '处理中…' : '保存规则' }}
        </button>
      </div>

      <div v-if="errors.length || warnings.length" style="padding: 10px 12px">
        <div v-if="errors.length" class="warn">
          <b>有 {{ errors.length }} 个问题必须先改掉：</b>
          <ul class="plain">
            <li v-for="(e, i) in errors" :key="`e-${i}`">{{ e }}</li>
          </ul>
        </div>
        <div v-if="warnings.length" class="note" :style="errors.length ? 'margin-top: 8px' : ''">
          <b>提醒 {{ warnings.length }} 条（不挡保存）：</b>
          <ul class="plain">
            <li v-for="(w, i) in warnings" :key="`w-${i}`">{{ w }}</li>
          </ul>
        </div>
      </div>

      <table>
        <thead>
          <tr>
            <th style="width: 210px">路径（相对仓库根）</th>
            <th>层</th>
            <th>谁要</th>
            <th>方式</th>
            <th>按账号</th>
            <th style="width: 88px">允许新增</th>
            <th style="width: 88px">允许删除</th>
            <th style="width: 88px">只比顶层</th>
            <th>行前缀 / 取键</th>
            <th>排除</th>
            <th class="right">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(r, i) in rules" :key="i">
            <td>
              <el-input v-model="r.path" size="small" placeholder="例如 config" class="mono" />
            </td>
            <td>
              <el-select v-model="r.tier" size="small" style="width: 108px">
                <el-option value="authoritative" label="authoritative" />
                <el-option value="union" label="union" />
              </el-select>
            </td>
            <td>
              <el-select v-model="r.owner" size="small" style="width: 88px">
                <el-option value="both" label="both" />
                <el-option value="client" label="client" />
                <el-option value="server" label="server" />
              </el-select>
            </td>
            <td>
              <el-select v-model="r.mode" size="small" style="width: 118px">
                <el-option value="mirror" label="mirror" />
                <el-option value="union" label="union" />
                <el-option value="line-union" label="line-union" />
              </el-select>
            </td>
            <td style="text-align: center">
              <el-checkbox v-model="r.perAccount" />
            </td>
            <td style="text-align: center">
              <el-checkbox :model-value="r.syncAdds !== false" @update:model-value="setSyncAdds(r, $event)" />
            </td>
            <td style="text-align: center">
              <el-tooltip
                :disabled="r.path === 'mods'"
                content="只有 mods 目录允许删除服务端文件"
                placement="top"
              >
                <span>
                  <el-checkbox
                    :model-value="r.syncRemoves !== false"
                    :disabled="r.path !== 'mods'"
                    @update:model-value="setSyncRemoves(r, $event)"
                  />
                </span>
              </el-tooltip>
            </td>
            <td style="text-align: center">
              <el-checkbox
                :model-value="r.topLevelOnly === true"
                @update:model-value="setTopLevelOnly(r, $event)"
              />
            </td>
            <td>
              <template v-if="r.mode === 'line-union'">
                <el-input v-model="r.linePrefix" size="small" placeholder="行前缀" style="width: 96px" />
                <el-select v-model="r.keyStyle" size="small" style="width: 86px; margin-left: 4px">
                  <el-option value="option" label="按 =" />
                  <el-option value="prefix" label="按键行" />
                </el-select>
              </template>
              <span v-else class="muted">—</span>
            </td>
            <td>
              <div class="glob-cell">
                <el-tag
                  v-for="(g, gi) in r.exclude || []"
                  :key="`${i}-${gi}`"
                  size="small"
                  closable
                  type="info"
                  @close="removeExclude(r, gi)"
                >
                  {{ g }}
                </el-tag>
                <el-input
                  v-model="excludeDraft[i]"
                  size="small"
                  placeholder="加 glob 回车"
                  class="glob-input"
                  @keyup.enter="addExclude(r, i)"
                  @blur="addExclude(r, i)"
                />
              </div>
            </td>
            <td class="right">
              <button class="btn sm" :disabled="i === 0" @click="move(i, -1)">↑</button>
              <button class="btn sm" :disabled="i === rules.length - 1" @click="move(i, 1)">↓</button>
              <button class="btn sm danger" @click="removeRule(i)">删</button>
            </td>
          </tr>
          <tr v-if="!rules.length">
            <td colspan="8" class="wrap-empty">还没有规则。套一个模板，或者点「加一条」手工写。</td>
          </tr>
        </tbody>
      </table>

      <div class="bar foot">
        <span class="muted">
          <b>层</b> authoritative=服务端说了算、union=并集；
          <b>方式</b> mirror=整份覆盖、union=每个档案各一份、line-union=一行一项地合；
          <b>按账号</b> 勾上则每个游戏档案各存一份；<b>排除</b> 用 glob（如 <span class="mono">**/*.bak</span>）。
          <b>允许删除</b> 只有 <span class="mono">mods</span> 能开 —— 其它目录里既有模组运行时生成的文件，
          也有你在游戏里改出来的数据，删掉不可逆，所以固定为「可覆盖、可新增、不删除」。
        </span>
      </div>
    </div>

    <div class="panel">
      <div class="bar">
        <b style="font-size: 13.5px">生效后的样子</b>
        <span class="muted">后端把「每人一份 / 按项合并」展开之后实际使用的规则，只读</span>
        <span style="flex: 1"></span>
        <button class="btn sm" @click="showJson = !showJson">{{ showJson ? '收起' : '展开' }}</button>
      </div>
      <div v-if="showJson" style="padding: 10px 12px">
        <div class="note" style="margin-bottom: 8px">
          config.json 里原本写的 <b>{{ fromConfig.length }}</b> 条；下面是后端规范化后的 {{ normalized.length }} 条。
        </div>
        <pre class="mono" style="max-height: 320px; overflow: auto; margin: 0; font-size: 12px; line-height: 1.5">{{ jsonText }}</pre>
      </div>
    </div>

    <p class="note" style="margin-top: 10px">
      改完记得点「保存规则」—— 保存的规则存在数据目录里，优先于 <span class="mono">config.json</span>；
      「恢复 config.json 默认」会丢掉面板里的改动，回到配置文件原样。
      路径是相对仓库根的 POSIX 路径（如 <span class="mono">config/gtnh</span>），不能写绝对路径、不能带 <span class="mono">..</span>。
    </p>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { api } from '../api'
import { confirmBox, fail, ok, toMessage, warn } from '../ui'
import type { DirRule, PackPreset, RuleMode, RuleTier, RuleOwner } from '../types'

const rules = ref<DirRule[]>([])
const fromConfig = ref<DirRule[]>([])
const normalized = ref<DirRule[]>([])
const overridden = ref(false)
const presets = ref<PackPreset[]>([])
const presetId = ref('')
const errors = ref<string[]>([])
const warnings = ref<string[]>([])
const loading = ref(false)
const busy = ref(false)
const showJson = ref(false)
/** 保存前的快照，用来判断有没有改动 */
const snapshot = ref('')

const jsonText = computed(() => JSON.stringify(normalized.value, null, 2))
const dirty = computed(() => serialize(rules.value) !== snapshot.value)

function serialize(list: DirRule[]): string {
  return JSON.stringify(list.map((r) => ({ ...r, path: (r.path || '').trim() })))
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T
}

/** 后端规则里的 exclude 是 glob 数组；每行下面有个输入框，回车/失焦就把 glob 加进去 */
const excludeDraft = reactive<Record<number, string>>({})

function addExclude(r: DirRule, i: number): void {
  const v = (excludeDraft[i] ?? '').trim()
  if (!v) return
  // 允许一次贴多个（逗号或空格分隔）
  const parts = v
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (parts.length) {
    const cur = r.exclude ?? []
    const merged = [...cur]
    for (const p of parts) if (!merged.includes(p)) merged.push(p)
    r.exclude = merged
  }
  excludeDraft[i] = ''
}

function removeExclude(r: DirRule, gi: number): void {
  const cur = r.exclude ?? []
  const next = cur.filter((_, idx) => idx !== gi)
  if (next.length) r.exclude = next
  else delete r.exclude
}

/**
 * 三个开关的写入口径：默认值不落盘（保持 config.json 干净），
 * 只有偏离默认才写具体值。
 *  - 允许新增：默认 true，取消勾选才写 syncAdds:false
 *  - 允许删除：默认 true，取消勾选才写 syncRemoves:false
 *  - 只比顶层：默认 false，勾上才写 topLevelOnly:true
 */
function setSyncAdds(r: DirRule, on: boolean | string | number): void {
  if (on) delete r.syncAdds
  else r.syncAdds = false
}

function setSyncRemoves(r: DirRule, on: boolean | string | number): void {
  // 非 mods 目录不允许删除：勾了也当没勾（UI 上本来就是 disabled，这里再兜一层）
  if (on && r.path === 'mods') delete r.syncRemoves
  else r.syncRemoves = false
}

function setTopLevelOnly(r: DirRule, on: boolean | string | number): void {
  if (on) r.topLevelOnly = true
  else delete r.topLevelOnly
}

/** 后端回填：不触发自动校验，也不留旧的错误列表 */
function setRulesFrom(list: DirRule[] | undefined): void {
  suppressWatch = true
  rules.value = clone(list || [])
  for (const r of rules.value) {
    if (r.mode === 'line-union' && !r.keyStyle) r.keyStyle = 'option'
  }
  snapshot.value = serialize(rules.value)
  void nextTick(() => {
    suppressWatch = false
  })
}

async function load(): Promise<void> {
  loading.value = true
  try {
    const res = await api.rules()
    setRulesFrom(res.rules)
    fromConfig.value = clone(res.fromConfig || [])
    normalized.value = clone(res.rules || [])
    overridden.value = !!res.overridden
    presets.value = res.presets || []
    errors.value = []
    warnings.value = []
  } catch (e) {
    fail(toMessage(e))
  } finally {
    loading.value = false
  }
}

onMounted(load)

onBeforeUnmount(() => {
  if (validateTimer) clearTimeout(validateTimer)
})

function addRule(): void {
  rules.value.push({ path: '', tier: 'union' as RuleTier, owner: 'both' as RuleOwner, mode: 'union' as RuleMode })
}

function move(i: number, delta: number): void {
  const j = i + delta
  if (j < 0 || j >= rules.value.length) return
  const arr = rules.value
  const tmp = arr[i]
  arr[i] = arr[j]
  arr[j] = tmp
}

function removeRule(i: number): void {
  rules.value.splice(i, 1)
  delete excludeDraft[i]
  // 删掉一行之后，后面行的草稿索引要跟着挪，否则草稿会跟着串行
  const next: Record<number, string> = {}
  for (const [k, v] of Object.entries(excludeDraft)) {
    const n = Number(k)
    if (Number.isNaN(n)) continue
    if (n > i) next[n - 1] = v
    else next[n] = v
  }
  for (const k of Object.keys(excludeDraft)) delete excludeDraft[Number(k)]
  Object.assign(excludeDraft, next)
}

/** 保存前先让后端校验：PUT 校验失败只回 { error }，具体哪条错只有 validate 给 */
async function validate(quiet = false): Promise<boolean> {
  try {
    const res = await api.validateRules(rules.value)
    errors.value = res.errors || []
    warnings.value = res.warnings || []
    if (res.rules) normalized.value = clone(res.rules)
    return res.ok && !errors.value.length
  } catch (e) {
    // 自动校验失败（断网/后端没起来）不弹提示，免得边打字边刷屏；手动「检查」和保存才报
    if (!quiet) fail(toMessage(e))
    return false
  }
}

// 改一条就自动校验一次（攒 500ms，避免每敲一个字都打后端）；校验失败不弹窗，只更新红/黄列表
let validateTimer: ReturnType<typeof setTimeout> | null = null
/** 从后端整体回填 rules 时不该触发自动校验（那只是同步界面，不是用户改动） */
let suppressWatch = false
watch(
  rules,
  () => {
    if (suppressWatch || loading.value || busy.value) return
    if (validateTimer) clearTimeout(validateTimer)
    validateTimer = setTimeout(() => {
      validateTimer = null
      void validate(true)
    }, 500)
  },
  { deep: true },
)

/** 手动「检查」：有问题直接说清楚，没问题也给个正反馈 */
async function checkNow(): Promise<void> {
  busy.value = true
  try {
    const good = await validate()
    if (good) ok(warnings.value.length ? `检查通过，${warnings.value.length} 条提醒` : '检查通过，没有发现问题')
    else warn('还有问题需要改')
  } finally {
    busy.value = false
  }
}

/**
 * 保存前的兜底：非 mods 目录一律钉死 syncRemoves:false。
 * 后端 diffRule() 已经硬拦了，但让存下去的 config 也自解释，
 * 免得以后有人手改配置文件时以为那些目录真的会删。
 */
function forSave(list: DirRule[]): DirRule[] {
  return list.map((r) => {
    const path = (r.path || '').trim()
    if (path === 'mods') return { ...r, path }
    return { ...r, path, syncRemoves: false }
  })
}

async function save(): Promise<void> {
  busy.value = true
  try {
    const okToGo = await validate()
    if (!okToGo) {
      warn('规则还有问题，先按上面的提示改掉再保存')
      return
    }
    const res = await api.saveRules(forSave(rules.value))
    setRulesFrom(res.rules)
    normalized.value = clone(res.rules || [])
    overridden.value = !!res.overridden
    warnings.value = res.warnings || []
    errors.value = []
    ok('规则已保存')
  } catch (e) {
    fail(toMessage(e))
  } finally {
    busy.value = false
  }
}

async function resetToConfig(): Promise<void> {
  if (
    !(await confirmBox(
      '丢掉面板里保存的规则，回到 config.json 里写的原样？保存过的手工改动会丢失。',
      '恢复 config.json 默认',
      '恢复默认',
    ))
  ) {
    return
  }
  busy.value = true
  try {
    const res = await api.resetRules()
    setRulesFrom(res.rules)
    normalized.value = clone(res.rules || [])
    overridden.value = !!res.overridden
    errors.value = []
    warnings.value = []
    ok('已恢复 config.json 默认规则')
  } catch (e) {
    fail(toMessage(e))
  } finally {
    busy.value = false
  }
}

async function applyPreset(): Promise<void> {
  const id = presetId.value
  if (!id) return
  const hit = presets.value.find((p) => p.id === id)
  const name = hit?.name ?? id
  if (
    !(await confirmBox(
      `套用「${name}」模板会用它自带的目录规则整表替换现在的 ${rules.value.length} 条规则（同时会把整合包信息也改成模板里的）。继续？`,
      '套用模板',
      '套用',
    ))
  ) {
    return
  }
  busy.value = true
  try {
    const res = await api.applyPreset(id, true)
    setRulesFrom(res.rules)
    normalized.value = clone(res.rules || [])
    overridden.value = true // 模板会写进数据目录，从此就是面板覆盖态
    errors.value = []
    warnings.value = []
    ok(`已套用「${res.preset?.name ?? name}」模板，规则已保存`)
  } catch (e) {
    fail(toMessage(e))
  } finally {
    busy.value = false
  }
}
</script>
