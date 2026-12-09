<template>
  <div class="app-shell">
    <aside class="rail">
      <div class="logo">
        GTNH 同步
        <small>客户端与服务器文件同步</small>
      </div>
      <nav class="nav">
        <router-link :class="{ on: route.name === 'overview' }" :to="{ name: 'overview' }">
          <span class="ic">▦</span>总览
        </router-link>
        <router-link :class="{ on: route.name === 'mods' }" :to="{ name: 'mods' }">
          <span class="ic">▤</span>Mods
          <span v-if="overview" class="cnt">{{ modsTotal }}</span>
        </router-link>
        <router-link :class="{ on: route.name === 'config' }" :to="{ name: 'config' }">
          <span class="ic">▥</span>同步设置
          <span v-if="overview" class="cnt">{{ whitelistCount }}</span>
        </router-link>
        <router-link :class="{ on: route.name === 'system' }" :to="{ name: 'system' }">
          <span class="ic">⚙</span>系统
        </router-link>
      </nav>
      <div class="foot">
        服务端<br />
        <b>{{ serverLabel }}</b>
        <br />
        库版本 <b>{{ overview ? overview.version : '—' }}</b>
        <template v-if="overview && overview.updatedAt">
          <br />
          更新 <b>{{ fmtTime(overview.updatedAt) }}</b>
        </template>
      </div>
    </aside>

    <div class="main">
      <header class="top">
        <span class="crumb"><b>{{ pageTitle }}</b></span>
        <span class="pill" :class="statusCls"><i class="dot"></i>{{ statusText }}</span>
        <span class="sp"></span>
        <button class="btn" :disabled="refreshing" @click="refresh">
          {{ refreshing ? '刷新中…' : '刷新' }}
        </button>
        <button class="btn" @click="logout">退出</button>
      </header>

      <div class="page-body">
        <router-view :key="refreshKey" />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { api } from '../api'
import { fmtTime } from '../format'
import { markAuthed } from '../router'
import { overviewState, refreshOverview } from '../store'
import { confirmBox, ok, toMessage, warn } from '../ui'

const route = useRoute()
const router = useRouter()
const refreshKey = ref(0)
const refreshing = ref(false)

const overview = computed(() => overviewState.data)
const modsTotal = computed(() => overview.value?.modsTotal ?? overview.value?.mods ?? 0)
const whitelistCount = computed(() => overview.value?.configWhitelist ?? 0)
const serverLabel = computed(() => {
  const o = overview.value
  if (!o) return '—'
  return o.instance?.configured ? '实例已配置' : '实例未配置'
})

const PAGE_TITLES: Record<string, string> = {
  overview: '总览',
  mods: 'Mods',
  config: '同步设置',
  system: '系统',
}
const pageTitle = computed(() => PAGE_TITLES[String(route.name || '')] || '管理台')

const statusCls = computed(() => {
  if (overviewState.error) return 'bad'
  if (!overview.value) return ''
  return 'ok'
})
const statusText = computed(() => {
  if (overviewState.error) return '连不上服务端'
  if (!overview.value) return '加载中…'
  return '服务正常'
})

onMounted(() => {
  void refreshOverview()
})

async function refresh(): Promise<void> {
  refreshing.value = true
  try {
    await refreshOverview()
    if (overviewState.error) warn(overviewState.error)
    refreshKey.value += 1
  } finally {
    refreshing.value = false
  }
}

async function logout(): Promise<void> {
  if (!(await confirmBox('退出后需要重新输入口令才能进入管理台。', '退出登录', '退出'))) return
  try {
    await api.logout()
  } catch (e) {
    warn(toMessage(e))
  }
  markAuthed(false)
  ok('已退出')
  void router.replace({ name: 'login' })
}
</script>
