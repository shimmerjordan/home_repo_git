<script setup>
// 设置: 左边选节, 右边改。几节共用一张表和一个保存入口 —— 底部那条, 有改动才出现, 换节不丢改动。
import { computed, nextTick, onActivated, ref, watch } from 'vue'
import BackupPanel from './BackupPanel.vue'
import SettingsAccount from './SettingsAccount.vue'
import DiagPanel from './DiagPanel.vue'
import SettingsAi from './SettingsAi.vue'
import SettingsBots from './SettingsBots.vue'
import SettingsHttps from './SettingsHttps.vue'
import SettingsVoice from './SettingsVoice.vue'
import Icon from './Icon.vue'
import { auth } from '../composables/useAuth'
import { useNav } from '../composables/useNav'
import { useSettingsForm } from '../composables/useSettingsForm'
import { notify, reason } from '../composables/useToast'

const emit = defineEmits(['saved'])
const { nav } = useNav()
const { ready, loadError, saving, savedAt, changed, load, save, discard } = useSettingsForm()

// parts: 这一节改的是哪几份设置。没有的(证书、诊断)不用等设置读完就能看
const SECTIONS = [
  { id: 'ai', label: 'AI 模型', icon: 'spark', page: SettingsAi, parts: ['llm', 'enrich'], note: '听懂你说的话、按需要推荐东西，都靠它。' },
  { id: 'voice', label: '语音', icon: 'mic', page: SettingsVoice, parts: ['voice'] },
  { id: 'bots', label: '群机器人', icon: 'robot', page: SettingsBots, parts: ['dingtalk', 'telegram', 'feishu'], note: '在群里说一句，和在这里说一样。' },
  { id: 'https', label: '证书', icon: 'shield', page: SettingsHttps, note: '手机和平板要用麦克风，得先信任这台服务器的证书。' },
  { id: 'backup', label: '备份', icon: 'cloud', page: BackupPanel, parts: ['webdav'] },
  { id: 'account', label: '账号', icon: 'lock', page: SettingsAccount, note: '登录账号是 admin。改了口令，别的设备要重新登录。' },
  { id: 'diag', label: '诊断', icon: 'pulse', page: DiagPanel, note: '哪里不通，一项一项试。' },
]
const sections = computed(() => SECTIONS.filter((s) => s.id !== 'account' || auth.required))
const current = computed(() => sections.value.find((s) => s.id === nav.view.settings) || sections.value[0])
const unsaved = computed(() => SECTIONS.filter((s) => s.parts?.some((p) => changed.value.includes(p))).map((s) => s.label).join('、'))

// 在别处或别的设备上改过的设置, 回到这页要看得见; 正改着的不动
onActivated(() => { if (!changed.value.length) load() })
watch(savedAt, () => emit('saved'))
async function submit() { if (await save()) notify('已保存') }

// 窄屏时小节横着排, 选中的要滚到看得见的地方
const tabs = ref(null)
watch(() => nav.view.settings, async () => {
  await nextTick()
  const el = tabs.value?.querySelector('[aria-current]')
  if (el) tabs.value.scrollLeft = el.offsetLeft - (tabs.value.clientWidth - el.offsetWidth) / 2
}, { immediate: true, flush: 'post' })
</script>

<template>
  <div class="mx-auto max-w-[58rem] md:grid md:grid-cols-[10.5rem_minmax(0,1fr)] md:items-start md:gap-8">
    <nav ref="tabs" aria-label="设置分类" class="no-scrollbar relative -mx-3 mb-3 flex gap-1 overflow-x-auto px-3 sm:-mx-4 sm:px-4 md:sticky md:top-[calc(var(--bar)+1rem)] md:m-0 md:flex-col md:p-0">
      <button v-for="s in sections" :key="s.id" type="button" :aria-current="s === current ? 'page' : undefined" @click="nav.view.settings = s.id"
              class="flex min-h-[var(--tap)] flex-none items-center gap-2.5 whitespace-nowrap rounded-lg px-3 text-sm font-medium transition-colors duration-150"
              :class="s === current ? 'bg-indigo-50 text-indigo-700' : 'text-slate-600 hover:bg-slate-200/60 hover:text-slate-900'">
        <Icon :name="s.icon" :size="18" class="max-md:hidden" />{{ s.label }}
      </button>
    </nav>

    <div class="min-w-0">
      <h2 class="text-lg font-semibold leading-7 text-slate-900 max-md:sr-only">{{ current.label }}</h2>
      <p v-if="current.note" class="text-sm leading-6 text-slate-600">{{ current.note }}</p>
      <div class="mt-3">
        <component :is="current.page" v-if="ready || !current.parts" />
        <div v-else-if="loadError" class="card flex flex-col items-center gap-3 px-6 py-14 text-center" role="alert">
          <Icon name="alert" :size="28" class="text-red-700" />
          <p class="max-w-sm break-words text-sm text-slate-700">设置读取失败：{{ reason(loadError) }}</p>
          <button type="button" class="btn btn-secondary" @click="load">再试一次</button>
        </div>
        <div v-else class="card space-y-3 p-5" aria-label="正在加载"><div v-for="i in 6" :key="i" class="skeleton h-9" /></div>
      </div>

      <div v-if="unsaved" class="savebar">
        <p class="min-w-0 flex-1 text-sm leading-5 text-slate-700" role="status">{{ unsaved }}有改动，还没保存</p>
        <button type="button" class="btn btn-ghost" :disabled="saving" @click="discard">放弃</button>
        <button type="button" class="btn btn-primary" :disabled="saving" @click="submit">{{ saving ? '保存中…' : '保存' }}</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.savebar {
  @apply sticky z-10 mt-4 flex items-center gap-2 rounded-xl border border-slate-300 bg-white py-2 pl-4 pr-2;
  bottom: calc(0.75rem + env(safe-area-inset-bottom));
  box-shadow: 0 8px 24px -6px rgb(27 26 25 / .22);
}
</style>
