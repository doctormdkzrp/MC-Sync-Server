<template>
  <div class="app-shell">
    <header class="top">
      <div class="row between">
        <div class="row">
          <h1>文件柜管理台</h1>
          <span class="pill" :class="conn.cls">{{ conn.label }}</span>
          <span v-if="ov" class="muted">
            权威库版本 <b>{{ ov.version }}</b> · mods {{ ov.mods }} 个 · config {{ ov.configFiles }} 个 ·
            最后上交 {{ lastSubmitText }}
          </span>
          <span v-else class="muted">总览加载中…</span>
        </div>
        <div class="row">
          <button class="btn" :disabled="busy" @click="refreshManifest">刷新清单</button>
          <button class="btn" :disabled="busy" @click="logout">退出</button>
        </div>
      </div>
    </header>

    <nav class="tabs">
      <router-link class="tab" active-class="on" to="/mods">Mods</router-link>
      <router-link class="tab" active-class="on" to="/config">Config</router-link>
      <router-link class="tab" active-class="on" to="/rules">同步规则</router-link>
      <router-link class="tab" active-class="on" to="/other">其它目录</router-link>
      <router-link class="tab" active-class="on" to="/agent">Agent 包</router-link>
      <router-link class="tab" active-class="on" to="/recycle">
        回收站 <span class="pill gray">{{ recycleCount }}</span>
      </router-link>
    </nav>

    <main>
      <!-- 库被外部改动：启动自检发现内容指纹对不上，版本号已自动 +1（WO-03） -->
      <div v-if="drift" class="banner warn-banner">
        <div>
          <b>检测到库被外部改动，版本已自动 +1（{{ fmtTime(drift.detectedAt) }}）</b>
          <span class="muted">{{ drift.note }}。若是你手工改的，忽略即可。</span>
        </div>
        <span style="flex: 1"></span>
        <button class="btn sm" @click="dismissDrift">知道了</button>
      </div>

      <!-- 首次使用引导：没填整合包信息，或者规则还没成型（dirsCount 为 0） -->
      <div v-if="guide.show" class="banner">
        <div>
          <b>看起来是第一次用</b>
          <span class="muted">{{ guide.why }}。建议先做两件事：套用一个整合包模板（会顺便把目录规则配好），然后到「同步规则」页确认一遍。</span>
        </div>
        <span style="flex: 1"></span>
        <button class="btn sm primary" :disabled="guideBusy" @click="applyFirstPreset">套用模板</button>
        <button class="btn sm" @click="openRules">去同步规则页</button>
        <button class="btn sm" @click="dismissGuide">知道了</button>
      </div>

      <!-- 整合包信息卡：放在总览条下面，任何标签页都能看到当前是哪个包 -->
      <div class="panel">
        <PackCard ref="packCard" @changed="onPackChanged" />
      </div>

      <p v-if="overviewState.error" class="warn" style="margin-bottom: 12px">
        总览获取失败：{{ overviewState.error }}
      </p>
      <router-view />
    </main>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { api } from '../api'
import { markAuthed } from '../router'
import { refreshOverview, overviewState } from '../store'
import { fmtTime } from '../format'
import { confirmBox, fail, ok, toMessage, warn } from '../ui'
import PackCard from '../components/PackCard.vue'
import type { PackPreset, SystemInfo } from '../types'

const router = useRouter()
const busy = ref(false)
const packCard = ref<{ reload: () => Promise<void> } | null>(null)

const GUIDE_KEY = 'mcsync.guide.dismissed'

const ov = computed(() => overviewState.data)
const recycleCount = computed(() => ov.value?.recycle?.count ?? 0)

const conn = computed<{ cls: string; label: string }>(() => {
  const inst = ov.value?.instance
  if (inst?.configured === false) return { cls: 'gray', label: '未配置实例' }
  if (inst?.running === true) return { cls: 'green', label: '服务端实例运行中' }
  if (inst?.running === false) return { cls: 'red', label: '服务端实例未运行' }
  return { cls: 'gray', label: '状态未知' }
})

const lastSubmitText = computed(() => {
  const ls = ov.value?.lastSubmit
  if (!ls || !ls.at) return '还没人上交'
  const who = ls.profile ? `（${ls.profile}）` : ''
  return `${fmtTime(ls.at)}${who}`
})

// ---- 首次使用引导 ----
const dismissed = ref(localStorage.getItem(GUIDE_KEY) === '1')
const guideBusy = ref(false)
const presets = ref<PackPreset[]>([])
/** GET /api/system 的结果：用来判断「还没配规则」（dirsCount === 0） */
const sys = ref<SystemInfo | null>(null)

/**
 * 库被外部改动的提示（WO-03）。存的是「已关掉哪一次漂移」的时间戳：
 * 同一份漂移不再打扰，换了新的（detectedAt 变了）就再提示一次。
 */
const DRIFT_KEY = 'mcsync.drift.dismissed'
const driftSeenAt = ref(localStorage.getItem(DRIFT_KEY) ?? '')
const drift = computed(() => {
  const w = sys.value?.driftWarning
  if (!w) return null
  if (driftSeenAt.value === w.detectedAt) return null
  return w
})

function dismissDrift(): void {
  const at = sys.value?.driftWarning?.detectedAt ?? ''
  driftSeenAt.value = at
  localStorage.setItem(DRIFT_KEY, at)
}

const guide = computed(() => {
  const o = ov.value
  const blankPack = !(o?.pack?.name ?? sys.value?.pack?.name)
  const hasStuff = (o?.mods ?? 0) + (o?.configFiles ?? 0) > 0
  const noRules = sys.value ? sys.value.dirsCount === 0 : false
  const why = blankPack
    ? `这个文件柜里已经有 ${o?.mods ?? 0} 个 mod、${o?.configFiles ?? 0} 个 config，但还没填整合包信息`
    : `这个文件柜里已经有 ${o?.mods ?? 0} 个 mod、${o?.configFiles ?? 0} 个 config，但同步规则还是空的`
  return {
    show: !dismissed.value && (blankPack || noRules) && hasStuff,
    why,
  }
})

function dismissGuide(): void {
  dismissed.value = true
  localStorage.setItem(GUIDE_KEY, '1')
}

function openRules(): void {
  void router.push({ name: 'rules' })
}

async function applyFirstPreset(): Promise<void> {
  if (!presets.value.length) {
    try {
      presets.value = (await api.pack()).presets ?? []
    } catch (e) {
      fail(toMessage(e))
      return
    }
  }
  if (!presets.value.length) {
    warn('后端没有提供整合包模板，请到「同步规则」页手动配置')
    return
  }
  // 就一个模板就直接问，多个就让用户去规则页挑（这里不做二级选择弹窗，避免两套入口）
  if (presets.value.length > 1) {
    dismissGuide()
    openRules()
    ok('请在弹出的模板列表里选一个')
    return
  }
  const p = presets.value[0]
  if (!(await confirmBox(`套用「${p.name}」模板？会同时改写整合包信息和同步规则。`, '套用模板', '套用'))) return
  guideBusy.value = true
  try {
    await api.applyPreset(p.id, true)
    dismissed.value = true
    localStorage.setItem(GUIDE_KEY, '1')
    ok(`已套用「${p.name}」`)
    await refreshOverview()
    await packCard.value?.reload()
    void router.push({ name: 'rules' })
  } catch (e) {
    fail(toMessage(e))
  } finally {
    guideBusy.value = false
  }
}

async function onPackChanged(): Promise<void> {
  await refreshOverview()
}

onMounted(() => {
  void refreshOverview()
  void loadSystem()
})

async function loadSystem(): Promise<void> {
  try {
    sys.value = await api.system()
  } catch {
    // 系统信息只用于引导判断，取不到就当不知道，不打扰用户
    sys.value = null
  }
}

async function refreshManifest(): Promise<void> {
  busy.value = true
  try {
    const res = await api.manifestRefresh()
    ok(`清单已刷新：版本 ${res.version}`)
    await refreshOverview()
  } catch (e) {
    fail(toMessage(e))
  } finally {
    busy.value = false
  }
}

async function logout(): Promise<void> {
  if (!(await confirmBox('确定退出登录？', '退出'))) return
  try {
    await api.logout()
  } catch {
    /* 忽略：无论后端是否报错都跳登录页 */
  }
  markAuthed(false)
  void router.replace({ name: 'login' })
}
</script>
