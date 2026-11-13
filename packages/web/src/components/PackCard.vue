<template>
  <div class="packcard">
    <template v-if="pack && pack.name">
      <b style="font-size: 13px">{{ pack.name }}</b>
      <span v-if="pack.mcVersion" class="pill blue">MC {{ pack.mcVersion }}</span>
      <span v-if="pack.loader" class="pill gray">{{ loaderLabel(pack.loader) }}{{ pack.loaderVersion ? ` ${pack.loaderVersion}` : '' }}</span>
      <span v-if="pack.notes" class="muted desc" :title="pack.notes">{{ pack.notes }}</span>
      <span style="flex: 1"></span>
      <button class="btn sm" @click="openEdit">改整合包信息</button>
    </template>
    <template v-else>
      <b style="font-size: 13px">整合包信息</b>
      <span class="muted">还没填。填上之后 Agent 上报、页面标题都会用它；也可以直接套一个模板。</span>
      <span style="flex: 1"></span>
      <button class="btn sm primary" @click="openEdit">填写 / 套用模板</button>
    </template>

    <el-dialog v-model="dlg" title="整合包信息" width="560px">
      <div class="note" style="margin-bottom: 10px">
        这些只是「这个服跑的是什么包」的描述信息，不影响同步规则本身。
        换包或者想一次性把<b>同步规则也换成配套模板</b>，用下面的「套用模板」。
      </div>
      <div class="field">
        <label>整合包名字</label>
        <el-input v-model="form.name" maxlength="120" placeholder="例如 GTNH 2.7.0" />
      </div>
      <div class="grid2" style="grid-template-columns: 1fr 1fr; gap: 10px; display: grid">
        <div class="field">
          <label>MC 版本</label>
          <el-input v-model="form.mcVersion" maxlength="40" placeholder="例如 1.7.10" />
        </div>
        <div class="field">
          <label>加载器版本</label>
          <el-input v-model="form.loaderVersion" maxlength="60" placeholder="例如 14.23.5.2860" />
        </div>
      </div>
      <div class="field">
        <label>加载器</label>
        <el-select v-model="form.loader" style="width: 100%" placeholder="选择加载器">
          <el-option v-for="o in LOADER_OPTIONS" :key="o.value" :label="o.label" :value="o.value" />
        </el-select>
      </div>
      <div class="field">
        <label>备注</label>
        <el-input v-model="form.notes" type="textarea" :rows="2" maxlength="2000" placeholder="例如给谁玩的、装了哪些大改" />
      </div>

      <div style="border-top: 1px solid #eef1f4; margin-top: 12px; padding-top: 10px">
        <label class="muted" style="font-size: 12.5px">套用整合包模板（会同时改写同步规则，慎用）</label>
        <div class="row" style="margin-top: 6px">
          <el-select v-model="presetId" style="flex: 1" placeholder="选一个模板">
            <el-option v-for="p in presets" :key="p.id" :label="`${p.name} —— ${p.description}`" :value="p.id" />
          </el-select>
          <button class="btn sm" :disabled="!presetId || busy" @click="applyPreset">套用</button>
        </div>
        <div v-if="!presets.length" class="note" style="margin: 6px 0 0">
          后端没有提供模板列表（GET /api/pack 的 presets 为空），只能手填上面的字段。
        </div>
      </div>

      <template #footer>
        <button class="btn" @click="dlg = false">取消</button>
        <button class="btn primary" :disabled="busy" @click="save">{{ busy ? '保存中…' : '保存' }}</button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import { api } from '../api'
import { confirmBox, fail, ok, toMessage } from '../ui'
import type { LoaderKind, PackInfo, PackPreset } from '../types'

const emit = defineEmits<{ changed: [] }>()

const LOADER_OPTIONS: Array<{ value: LoaderKind; label: string }> = [
  { value: 'forge', label: 'Forge' },
  { value: 'neoforge', label: 'NeoForge' },
  { value: 'fabric', label: 'Fabric' },
  { value: 'quilt', label: 'Quilt' },
  { value: 'vanilla', label: '原版（不加加载器）' },
  { value: 'other', label: '其它' },
]

const pack = ref<PackInfo | null>(null)
const presets = ref<PackPreset[]>([])
const dlg = ref(false)
const busy = ref(false)
const presetId = ref('')
const form = reactive<PackInfo>({ name: '', mcVersion: '', loader: undefined, loaderVersion: '', notes: '' })

function loaderLabel(l: LoaderKind): string {
  return LOADER_OPTIONS.find((o) => o.value === l)?.label ?? l
}

async function load(): Promise<void> {
  try {
    const res = await api.pack()
    pack.value = res.pack ?? null
    presets.value = res.presets ?? []
  } catch (e) {
    fail(toMessage(e))
  }
}

onMounted(load)

function openEdit(): void {
  const p = pack.value ?? {}
  form.name = p.name ?? ''
  form.mcVersion = p.mcVersion ?? ''
  form.loader = p.loader
  form.loaderVersion = p.loaderVersion ?? ''
  form.notes = p.notes ?? ''
  presetId.value = ''
  dlg.value = true
}

async function save(): Promise<void> {
  busy.value = true
  try {
    const body: PackInfo = {
      name: (form.name ?? '').trim(),
      mcVersion: (form.mcVersion ?? '').trim(),
      loaderVersion: (form.loaderVersion ?? '').trim(),
      notes: (form.notes ?? '').trim(),
    }
    if (form.loader) body.loader = form.loader
    const res = await api.savePack(body)
    pack.value = res.pack ?? null
    dlg.value = false
    ok('整合包信息已保存')
    emit('changed')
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
      `套用「${name}」模板会同时做两件事：① 把整合包信息改成模板里的；② 用模板的目录规则替换现在的同步规则（面板里自己改过的规则会被覆盖）。继续？`,
      '套用整合包模板',
      '套用',
    ))
  ) {
    return
  }
  busy.value = true
  try {
    const res = await api.applyPreset(id, true)
    pack.value = res.pack ?? null
    dlg.value = false
    ok(`已套用「${res.preset?.name ?? name}」模板，同步规则也一起换好了`)
    emit('changed')
  } catch (e) {
    fail(toMessage(e))
  } finally {
    busy.value = false
  }
}

defineExpose({ reload: load })
</script>
