<template>
  <section>
    <!-- 当前发布 -->
    <div class="panel">
      <div class="bar">
        <b style="font-size: 13.5px">当前发布的 agent 包</b>
        <span class="muted">—— 客户端启动时会自己比对这里，版本不一样就自动换</span>
        <span style="flex: 1"></span>
        <button class="btn sm" :disabled="loading" @click="load">刷新</button>
        <button v-if="latest" class="btn sm" :disabled="downloading" @click="downloadJar">
          {{ downloading ? '取回中…' : '下载 jar' }}
        </button>
      </div>
      <div v-if="latest" class="agent-card">
        <div class="agent-ver">
          <span class="muted">版本</span>
          <b>{{ latest.version }}</b>
        </div>
        <div class="agent-meta">
          <span class="muted">大小</span>
          <span class="mono">{{ fmtBytes(latest.size) }}</span>
          <span class="muted">发布于</span>
          <span>{{ fmtTime(latest.uploadedAt) }}</span>
          <span class="muted">校验 sha256</span>
          <span class="mono small">{{ shortSha }}</span>
        </div>
      </div>
      <div v-else-if="!loading" class="empty-box">
        还没发布过 agent 包。在下面传一个 jar，客户端下次启动就会去拉。
      </div>
      <div v-else class="empty-box">加载中…</div>
    </div>

    <!-- 装到客户端 // 安装命令 / 预启动脚本 -->
    <div class="panel">
      <div class="bar">
        <b style="font-size: 13.5px">装到客户端</b>
        <span class="muted">—— 下面的脚本走预启动命令这条路；要「退出时上交」得改用 -javaagent，见页尾说明</span>
        <span style="flex: 1"></span>
        <el-radio-group v-model="os" size="small">
          <el-radio-button value="windows">Windows</el-radio-button>
          <el-radio-button value="linux">Linux</el-radio-button>
        </el-radio-group>
        <button class="btn sm" :disabled="scriptLoading" @click="loadScript">{{ scriptLoading ? '获取中…' : '重新获取' }}</button>
      </div>

      <el-tabs v-model="tab" style="padding: 0 12px 10px">
        <el-tab-pane label="一键接入（推荐）" name="install">
          <p class="note" style="margin: 4px 0 8px">
            下载一个安装器，拷到目标机器上<b>双击</b>即可：它自己找 Prism 的整合包实例、弹窗让你选一个，
            把 agent 和配置装进该实例的 <span class="mono">.minecraft\.mcsync</span>，
            再把 <span class="mono">-javaagent</span> 写进这个实例的启动参数。<b>不用命令行</b>，也不用改启动器设置。
          </p>
          <div class="row" style="margin-bottom: 8px">
            <button class="btn sm primary" @click="downloadSetup">下载一键接入器（.cmd）</button>
            <span class="muted">目标机器上要先把 Prism 完全退出；安装器会自己检查。</span>
          </div>
          <p class="note" style="margin: 0 0 8px">
            Windows 若提示「已保护你的电脑」或被杀软拦，点「更多信息 → 仍要运行」。
            安装器只做三件事：下载 agent、写 <span class="mono">agent-config.json</span>、改
            <span class="mono">instance.cfg</span>（改前自动备份）。
          </p>

          <el-collapse>
            <el-collapse-item name="manual" title="高级：只要脚本、自己装（命令行）">
              <p class="note">
                这条路只对齐、不上交，也不会去改 <span class="mono">instance.cfg</span>。
                下载后放到任意目录，执行时把 <code>-InstanceDir</code> 指到实例里的
                <span class="mono">.minecraft</span> 目录（这一级里能看到 <span class="mono">mods</span> 文件夹）。
              </p>
              <div class="row" style="margin-bottom: 6px">
                <code class="mono" style="font-size: 12px">{{ runHint }}</code>
                <span style="flex: 1"></span>
                <button class="btn sm" @click="copy(scriptText, '安装脚本')">复制脚本</button>
                <button class="btn sm" @click="downloadScript">下载为文件</button>
              </div>
              <pre class="script-box mono">{{ scriptText || (scriptLoading ? '获取中…' : '（没有拿到脚本内容）') }}</pre>
            </el-collapse-item>
          </el-collapse>
        </el-tab-pane>

        <el-tab-pane label="预启动脚本" name="prelaunch">
          <p class="note" style="margin: 4px 0 8px">
            只要一个预启动脚本时用这个：游戏启动前跑一次增量同步。脚本<b>不会挡住游戏启动</b>——
            同步失败也会照常进游戏。这条接法只拉不推，退出游戏时不会把按键、地图、存档传回服务端。
          </p>
          <div class="row" style="margin-bottom: 6px">
            <span class="muted">放到实例目录（.minecraft 同级或里面都行）后由启动器调用。</span>
            <span style="flex: 1"></span>
            <button class="btn sm" @click="copy(prelaunchText, '预启动脚本')">复制</button>
            <button class="btn sm" @click="downloadPrelaunch">下载为文件</button>
          </div>
          <pre class="script-box mono">{{ prelaunchText || (prelaunchLoading ? '获取中…' : '（没有拿到脚本内容）') }}</pre>
        </el-tab-pane>
      </el-tabs>
    </div>

    <!-- 上传发布 -->
    <div class="panel">
      <div class="bar">
        <b style="font-size: 13.5px">上传新包（上传即发布）</b>
        <span class="muted">—— 版本号填错，客户端就会在新旧之间来回换，别填错</span>
      </div>
      <div class="upload-row">
        <div class="field" style="flex: 1; min-width: 260px">
          <label>jar 文件</label>
          <input ref="fileInput" type="file" accept=".jar,application/java-archive" style="width: 100%" @change="onFile" />
        </div>
        <div class="field" style="width: 160px">
          <label>版本号（可留空）</label>
          <el-input v-model="version" placeholder="自动从 jar 读取" />
        </div>
        <div class="field" style="width: auto">
          <label>&nbsp;</label>
          <button class="btn primary" :disabled="!file || publishing" @click="publish">
            {{ publishing ? '上传中…' : '上传并发布' }}
          </button>
        </div>
      </div>
      <p class="note" style="margin: 2px 0 0">
        版本号留空就从 jar 的 MANIFEST 里读（`Implementation-Version`），文件名里带 1.2.3 也会自动填。上传完各客户端的自更新壳下一次启动就会换过去，
        不用手动拷。想先只让某台试，就先别传——传了就是全服。
      </p>
    </div>

    <!-- 客户端 -->
    <div class="panel">
      <div class="bar">
        <b style="font-size: 13.5px">客户端</b>
        <span class="muted">—— {{ clients.length }} 台 · 每次同步会上报机器名/档案/版本</span>
        <span style="flex: 1"></span>
        <span v-if="outdatedCount" class="pill amber">{{ outdatedCount }} 台版本旧了</span>
        <button class="btn sm" :disabled="loading" @click="load">刷新</button>
      </div>
      <table>
        <thead>
          <tr>
            <th>机器</th>
            <th>档案</th>
            <th>平台</th>
            <th>整合包</th>
            <th>agent 版本</th>
            <th>最后在线</th>
            <th class="right">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="c in clients" :key="c.machine">
            <td class="mono">{{ c.machine }}</td>
            <td>
              <span v-if="c.profile" class="pill gray">{{ c.profile }}</span>
              <span v-else class="muted">—</span>
            </td>
            <td>
              <span v-if="c.platform" class="mono small">{{ c.platform }}</span>
              <span v-else class="muted">—</span>
            </td>
            <td>
              <span v-if="c.packName" class="muted">{{ c.packName }}</span>
              <span v-else class="muted">—</span>
            </td>
            <td>
              <span class="pill" :class="verMeta(c).cls">{{ verMeta(c).label }}</span>
            </td>
            <td>
              {{ fmtTime(c.lastSeen) }}
              <span v-if="isStale(c)" class="muted">· {{ ago(c.lastSeen) }}没上线</span>
            </td>
            <td class="right">
              <button class="btn sm danger" @click="removeClient(c)">删掉记录</button>
            </td>
          </tr>
          <tr v-if="!loading && !clients.length">
            <td colspan="7" class="wrap-empty">还没有客户端上报过（装好 agent 跑一次同步就会出来）</td>
          </tr>
          <tr v-if="loading">
            <td colspan="7" class="wrap-empty">加载中…</td>
          </tr>
        </tbody>
      </table>
    </div>

    <p class="note" style="margin-top: 10px">
      客户端那边只需要一个自更新壳：它启动时看 <span class="mono">/agent/version</span>，跟自己手上的 jar 不一样就从
      <span class="mono">/agent/latest.jar</span> 拉新的再起游戏。所以「换 agent」这事的唯一入口就是上面这张上传表。
      「删掉记录」只是清掉这一台的上报记录（换机器/重装前后收尾用），<b>不会</b>影响它机器上的文件。
    </p>

    <p class="note" style="margin-top: 10px">
      想让客户端在退出游戏时上交按键、地图、存档，只有 <span class="mono">-javaagent</span> 这条路：
      在启动器的实例设置 → 设置 → Java → JVM 参数里加
      <span class="mono">-javaagent:&lt;agent jar 路径&gt;=&lt;agent-config.json 路径&gt;</span>，
      并勾掉「使用全局参数」。这条接法挂在游戏 JVM 上，启动前对齐、JVM 退出时上交，
      生命周期跟着游戏进程走，不依赖启动器是否执行预启动命令。本页生成的脚本不会替你做这一步。
    </p>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { api, saveBlob, type AgentOs } from '../api'
import { fmtBytes, fmtTime } from '../format'
import { confirmBox, fail, ok, toMessage, warn } from '../ui'
import type { AgentClient, AgentLatest, TimeLike } from '../types'

const loading = ref(false)
const latest = ref<AgentLatest | null>(null)
const clients = ref<AgentClient[]>([])

const fileInput = ref<HTMLInputElement | null>(null)
const file = ref<File | null>(null)
const version = ref('')
const publishing = ref(false)
const downloading = ref(false)

// ---- 安装命令 / 预启动脚本 ----
const os = ref<AgentOs>('windows')
const tab = ref<'install' | 'prelaunch'>('install')
const scriptText = ref('')
const prelaunchText = ref('')
const scriptLoading = ref(false)
const prelaunchLoading = ref(false)

const runHint = computed(() =>
  os.value === 'windows'
    ? 'powershell -ExecutionPolicy Bypass -File "<下载目录>\\install-agent.ps1" -InstanceDir "<实例目录>\\.minecraft"'
    : 'sh install-agent.sh "<实例目录>/.minecraft"',
)

/** 一键接入器：带令牌，必须已登录才能下；用 a[download] 保证浏览器存成文件而不是打开 */
function downloadSetup(): void {
  const a = document.createElement('a')
  a.href = '/api/agent/setup.cmd'
  a.download = 'mcsync-setup.cmd'
  document.body.appendChild(a)
  a.click()
  a.remove()
}

const shortSha = computed(() => {
  const s = latest.value?.sha256 ?? ''
  return s ? `${s.slice(0, 12)}…` : '—'
})

/** 后端直接给 outdated，比前端自己比版本准（没有发布包时后端一律 false） */
const outdatedCount = computed(() => clients.value.filter((c) => c.outdated).length)

async function load(): Promise<void> {
  loading.value = true
  try {
    const res = await api.agent()
    latest.value = res.latest ?? null
    clients.value = res.clients ?? []
  } catch (e) {
    fail(toMessage(e))
  } finally {
    loading.value = false
  }
}

async function loadScript(): Promise<void> {
  scriptLoading.value = true
  try {
    scriptText.value = await api.agentInstall(os.value)
  } catch (e) {
    scriptText.value = ''
    fail(toMessage(e))
  } finally {
    scriptLoading.value = false
  }
}

async function loadPrelaunch(): Promise<void> {
  prelaunchLoading.value = true
  try {
    prelaunchText.value = await api.agentPrelaunch(os.value)
  } catch (e) {
    prelaunchText.value = ''
    fail(toMessage(e))
  } finally {
    prelaunchLoading.value = false
  }
}

/** 切系统时两份脚本都作废，按需重取 */
async function reloadScripts(): Promise<void> {
  scriptText.value = ''
  prelaunchText.value = ''
  await Promise.all([loadScript(), loadPrelaunch()])
}

onMounted(async () => {
  await load()
  await reloadScripts()
})

// 切 Windows / Linux 时两份脚本都作废，重新取
watch(os, () => {
  void reloadScripts()
})

async function copy(text: string, what: string): Promise<void> {
  if (!text) {
    warn(`${what}还没取到`)
    return
  }
  try {
    await navigator.clipboard.writeText(text)
    ok(`${what}已复制到剪贴板`)
  } catch {
    // 非 HTTPS / 浏览器不给剪贴板权限时的退路
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const done = document.execCommand('copy')
    document.body.removeChild(ta)
    done ? ok(`${what}已复制`) : fail('浏览器不让复制，请手动选中下面的文本')
  }
}

function downloadScript(): void {
  if (!scriptText.value) {
    warn('安装命令还没取到')
    return
  }
  const name = os.value === 'windows' ? 'install-agent.ps1' : 'install-agent.sh'
  saveBlob(new Blob([scriptText.value], { type: 'text/plain;charset=utf-8' }), name)
}

function downloadPrelaunch(): void {
  if (!prelaunchText.value) {
    warn('预启动脚本还没取到')
    return
  }
  const name = os.value === 'windows' ? 'prelaunch-agent.cmd' : 'prelaunch-agent.sh'
  saveBlob(new Blob([prelaunchText.value], { type: 'text/plain;charset=utf-8' }), name)
}

function onFile(e: Event): void {
  const input = e.target as HTMLInputElement
  file.value = input.files && input.files[0] ? input.files[0] : null
  if (!file.value) return
  // 文件名里通常带版本号（gtnh-sync-agent-0.4.0.jar）→ 自动填。
  // 没带就留空，交给服务端从 MANIFEST 读；别再拿上一次发布的版本号糊上去。
  const m = /(\d+\.\d+\.\d+)/.exec(file.value.name)
  version.value = m ? m[1] : ''
}

async function publish(): Promise<void> {
  if (!file.value) {
    warn('先选一个 jar')
    return
  }
  const v = version.value.trim()
  // 版本号可以留空：服务端会从 jar 的 MANIFEST 里读，读不到才退成 0.0.0。
  if (v && !/^\d+\.\d+\.\d+/.test(v)) {
    warn('版本号得像 0.3.2 这样，或者干脆留空')
    return
  }
  if (!(await confirmBox(`发布给所有客户端？它们下次启动会自动换成这个包。`, '发布 agent 包', '发布'))) return
  publishing.value = true
  try {
    const fd = new FormData()
    if (v) fd.append('version', v)
    fd.append('file', file.value)
    const res = await api.uploadAgent(fd)
    latest.value = res.latest
    ok(`已发布 ${res.latest.version}`)
    file.value = null
    if (fileInput.value) fileInput.value.value = ''
    await load()
  } catch (e) {
    fail(toMessage(e))
  } finally {
    publishing.value = false
  }
}

async function downloadJar(): Promise<void> {
  if (downloading.value) return
  downloading.value = true
  try {
    // 走统一封装：未登录会跳登录页，而不是弹出裸 JSON
    const blob = await api.agentJar()
    saveBlob(blob, `gtnh-sync-agent-${latest.value?.version ?? 'latest'}.jar`)
  } catch (e) {
    fail(toMessage(e))
  } finally {
    downloading.value = false
  }
}

async function removeClient(c: AgentClient): Promise<void> {
  if (
    !(await confirmBox(
      `删掉「${c.machine}」这条上报记录？下次它再同步会重新出现；只是清记录，不碰它机器上的文件。`,
      '删掉客户端记录',
      '删掉',
    ))
  ) {
    return
  }
  try {
    await api.deleteAgentClient(c.machine)
    ok('已删掉记录')
    await load()
  } catch (e) {
    fail(toMessage(e))
  }
}

function verMeta(c: AgentClient): { cls: string; label: string } {
  const v = c.agentVersion ?? ''
  if (!v || v === '?') return { cls: 'gray', label: '未知' }
  if (!latest.value) return { cls: 'gray', label: v }
  // 后端给了 outdated 就用它，没有就自己比
  const old = typeof c.outdated === 'boolean' ? c.outdated : v !== latest.value.version
  return old ? { cls: 'amber', label: `${v} 旧版` } : { cls: 'green', label: `${v} 最新` }
}

function hoursSince(v: TimeLike): number {
  const s = String(v ?? '')
  if (!s) return 0
  const t = /^\d+$/.test(s) ? Number(s) : Date.parse(s)
  const ms = /^\d+$/.test(s) ? (t < 1e12 ? t * 1000 : t) : t
  if (!ms || Number.isNaN(ms)) return 0
  return (Date.now() - ms) / 3.6e6
}

function isStale(c: AgentClient): boolean {
  return hoursSince(c.lastSeen) > 48
}

function ago(v: TimeLike): string {
  const h = hoursSince(v)
  if (h < 1) return '不到 1 小时'
  if (h < 48) return `${Math.floor(h)} 小时`
  return `${Math.floor(h / 24)} 天`
}
</script>
