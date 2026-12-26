<script setup>
import { ref, onMounted, onBeforeUnmount, defineAsyncComponent, h } from 'vue'
import Icon from './components/Icon.vue'
import Toast from './components/Toast.vue'
import VoicePanel from './components/VoicePanel.vue'
import Login from './components/Login.vue'
import { api } from './api'
import { auth, checkAuth } from './composables/useAuth'
import { useInventoryStore } from './composables/useInventoryStore'
import { TABS, useNav } from './composables/useNav'

const { revision } = useInventoryStore()
const { nav, go } = useNav()

// 除语音页外都按标签懒加载: 首屏只解析语音页要的代码, 旧设备 (如 iPad 2019) 打开快得多。
// 空间页还额外拖着 three.js + 2D 编辑器。<keep-alive> 让切回来的标签保留状态。
const lazyTab = (name, skeletonHeight) => defineAsyncComponent({
  loader: () => import(`./components/${name}.vue`),
  loadingComponent: () => h('div', { class: 'skeleton rounded-xl', style: { height: skeletonHeight } }),
  delay: 150,
})
const ItemList = lazyTab('ItemList', '60vh')
const BuildingPanel = lazyTab('BuildingPanel', '60vh')
const RecordsPanel = lazyTab('RecordsPanel', '40vh')
const SettingsPanel = lazyTab('SettingsPanel', '40vh')

const settings = ref(null)

async function loadSettings() {
  try { settings.value = await api.getSettings() } catch (e) { console.warn(e) }
}
onMounted(async () => {
  await checkAuth()
  if (!auth.locked && !auth.mustChange) loadSettings()
})

// Fullscreen toggle — modern API + iOS webkit fallback. iPad Safari < 16.4 has no
// real fullscreen, so on those devices we toggle a CSS class to hide the page chrome.
const isFullscreen = ref(false)
// Two-tap exit guard: once in fullscreen, the first tap on the toggle arms a
// 2-second window during which a second tap actually exits. Single mis-taps
// (very common on iPad where the button sits near the page edge) get absorbed.
const exitArmed = ref(false)
let exitArmTimer = null
function _fsElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || null
}
function syncFs() {
  isFullscreen.value = !!_fsElement() || document.documentElement.classList.contains('faux-fullscreen')
  if (!isFullscreen.value) {
    exitArmed.value = false
    if (exitArmTimer) { clearTimeout(exitArmTimer); exitArmTimer = null }
  }
}
async function _doExit() {
  const el = document.documentElement
  try {
    const ex = document.exitFullscreen || document.webkitExitFullscreen
    if (ex && _fsElement()) await ex.call(document)
  } catch {}
  el.classList.remove('faux-fullscreen')
  syncFs()
}
async function _doEnter() {
  const el = document.documentElement
  try {
    const rq = el.requestFullscreen || el.webkitRequestFullscreen
    if (rq) { await rq.call(el); return syncFs() }
    el.classList.add('faux-fullscreen')
  } catch {
    el.classList.add('faux-fullscreen')
  }
  syncFs()
}
async function toggleFullscreen() {
  if (!isFullscreen.value) { await _doEnter(); return }
  // In fullscreen: require two-tap to exit.
  if (!exitArmed.value) {
    exitArmed.value = true
    if (exitArmTimer) clearTimeout(exitArmTimer)
    exitArmTimer = setTimeout(() => { exitArmed.value = false; exitArmTimer = null }, 2000)
    return
  }
  if (exitArmTimer) { clearTimeout(exitArmTimer); exitArmTimer = null }
  await _doExit()
}
onMounted(() => {
  document.addEventListener('fullscreenchange', syncFs)
  document.addEventListener('webkitfullscreenchange', syncFs)
})
onBeforeUnmount(() => {
  document.removeEventListener('fullscreenchange', syncFs)
  document.removeEventListener('webkitfullscreenchange', syncFs)
})
</script>

<template>
  <Login v-if="auth.locked || auth.mustChange" />
  <div v-else-if="auth.checked" class="min-h-full bg-slate-100">
    <header class="sticky top-0 z-10 bg-white border-b border-slate-200" style="padding-top: env(safe-area-inset-top)">
      <div class="mx-auto w-full max-w-[1440px] h-14 px-1 sm:px-4 flex items-center gap-3">
        <div class="hidden md:flex items-center gap-2.5 shrink-0">
          <span class="grid place-items-center w-8 h-8 rounded-lg bg-slate-900 text-white"><Icon name="home" :size="18" /></span>
          <span class="font-semibold text-slate-900">语音仓储管家</span>
        </div>
        <nav class="flex-1 grid grid-cols-5 sm:flex sm:justify-center gap-1" aria-label="主导航">
          <button v-for="t in TABS" :key="t.id" type="button"
                  :class="['flex flex-col sm:flex-row items-center justify-center gap-0.5 sm:gap-2 h-12 sm:h-11 sm:px-4 rounded-lg',
                           'text-xs sm:text-sm font-medium transition-colors duration-150 select-none',
                           nav.tab === t.id ? 'bg-indigo-50 text-indigo-700' : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900']"
                  :aria-current="nav.tab === t.id ? 'page' : undefined" @click="go(t.id)">
            <Icon :name="t.icon" /><span>{{ t.label }}</span>
          </button>
        </nav>
        <button type="button" :class="['hidden sm:inline-flex btn shrink-0', exitArmed ? 'bg-amber-100 text-amber-900' : 'btn-ghost btn-icon']"
                :aria-label="isFullscreen ? '退出全屏，要点两下' : '全屏显示'"
                :title="isFullscreen ? '退出全屏，要点两下' : '全屏显示'" @click="toggleFullscreen">
          <span v-if="exitArmed">再点一次退出</span>
          <Icon v-else :name="isFullscreen ? 'shrink' : 'expand'" />
        </button>
      </div>
    </header>

    <main class="mx-auto w-full max-w-[1440px] p-3 sm:p-4" style="padding-bottom: calc(1rem + env(safe-area-inset-bottom))">
      <!-- v-if + keep-alive: 首次进入才挂载 (省掉开机几个面板并发拉数据),
           切走保留状态 (筛选条件、滚动位置、3D 相机)。 -->
      <keep-alive>
        <VoicePanel v-if="nav.tab === 'voice'" :settings="settings" :refresh-key="revision" @saved="loadSettings" />
        <ItemList v-else-if="nav.tab === 'items'" :refresh-key="revision" />
        <BuildingPanel v-else-if="nav.tab === 'space'" :refresh-key="revision" />
        <RecordsPanel v-else-if="nav.tab === 'records'" :refresh-key="revision" />
        <SettingsPanel v-else @saved="loadSettings" />
      </keep-alive>
    </main>
    <Toast />
  </div>
</template>
