<script setup>
// 从备份恢复: 先打开看里面有什么 (加密的要先填口令), 挑好恢复哪些, 点了"恢复"才换数据。
import { computed, ref } from 'vue'
import { api } from '../api'
import { useInventoryStore } from '../composables/useInventoryStore'
import { notify, reason } from '../composables/useToast'
import { clock, day } from '../composables/when'
import Icon from './Icon.vue'
import SecretField from './SecretField.vue'
import Sheet from './Sheet.vue'

const props = defineProps({
  title: { type: String, required: true },
  name: { type: String, default: '' },                  // 网盘上那一份的文件名; 空着就是从文件恢复
  targets: { type: Array, required: true },             // 服务端能恢复哪几样
})
const emit = defineEmits(['close', 'restored'])
const store = useInventoryStore()
store.loadAll().catch(() => {})                         // 只为了说一句现在有多少种, 读不到就不说

const TARGETS = { database: '物品、位置和全部记录', settings: '设置，包括各种密钥', logs: '系统日志', access: '登录口令和本地根证书' }
const file = ref(null)
const locked = ref(false), pass = ref('')
const inside = ref(null), picks = ref([])               // inside: 服务端说的里面有什么
const looking = ref(false), busy = ref(false), error = ref('')

const send = (dryRun) => (props.name
  ? api.restoreBackup(props.name, picks.value, pass.value, dryRun)
  : api.restoreBackupUpload(file.value, picks.value, pass.value, dryRun))

let turn = 0
async function look() {
  const mine = ++turn
  looking.value = true
  error.value = ''
  try {
    const got = await send(true)
    if (mine !== turn) return
    // 整机导出是拿来搬家的, 默认全恢复; 平常的备份默认只恢复库存
    picks.value = got.manifest.kind === 'full' ? [...got.available] : got.available.includes('database') ? ['database'] : []
    inside.value = got
  } catch (e) {
    if (mine !== turn) return
    const why = reason(e)
    if (!pass.value && why.includes('已加密')) locked.value = true      // 改过名字的加密包, 打开了才知道
    else error.value = why
  } finally { if (mine === turn) looking.value = false }
}
function open(name) {
  turn += 1                                             // 前一份还没看完的话不要了
  inside.value = null
  error.value = pass.value = ''
  locked.value = name.includes('.enc.')
  looking.value = false
  if (!locked.value) look()
}
function choose(e) {
  const picked = e.target.files[0]
  e.target.value = ''                                   // 同一个文件还能再选一次
  if (picked) { file.value = picked; open(picked.name) }
}
if (props.name) open(props.name)

async function restore() {
  busy.value = true
  error.value = ''
  try {
    const { restored } = await send(false)
    notify(`已恢复${restored.map((k) => TARGETS[k].split('，')[0]).join('、')}`)
    emit('restored', restored)
  } catch (e) { error.value = reason(e) } finally { busy.value = false }
}
function close() { if (!busy.value) emit('close') }     // 已经在换数据了, 停不下来

const has = (k) => inside.value.available.includes(k)
const note = computed(() => {
  const at = inside.value?.manifest.created_at
  const how = inside.value?.manifest.kind === 'full' ? '导出' : '备份'
  return [file.value?.name, file.value && at && `${day(at)} ${clock(at)} ${how}的`].filter(Boolean).join('，')
})
function about(k) {
  if (!has(k)) return '这份备份里没有'
  if (k === 'settings' && inside.value.manifest.source === 'miniprogram') return '小程序只存了模型和网盘这几项，其余的设置不动'
  if (k === 'access') return '换完要用原来那台的口令重新登录；根证书重启容器后生效'
  if (k !== 'database') return ''
  const { items, locations, transactions } = inside.value.counts, now = store.items.value.length
  return `备份里有 ${items} 种物品、${locations} 个位置、${transactions} 条取放记录${now ? `，现在的 ${now} 种会整个换掉` : ''}`
}
</script>

<template>
  <Sheet class="[overflow-wrap:anywhere]" :title="title" :note="note" @close="close">
    <p v-if="!name && !file" class="text-sm leading-6 text-slate-700">选好文件先给你看里面有什么，挑好恢复哪些，点了“恢复”才换。以前的备份可以直接用。</p>

    <template v-else-if="inside">
      <p class="mb-4 flex items-start gap-2 text-sm leading-6 text-amber-900"><Icon name="alert" :size="18" class="mt-[3px]" />选中的内容会换成备份里的。开始前服务端会先把现在的数据存一份。</p>
      <fieldset :disabled="busy">
        <legend class="field">恢复哪些</legend>
        <label v-for="k in ['database', 'settings', 'logs', 'access'].filter((x) => targets.includes(x) && (x !== 'access' || has(x)))" :key="k" :class="['check !items-start py-2', !has(k) && '!cursor-default !text-slate-500']">
          <input v-model="picks" type="checkbox" class="mt-px" :value="k" :disabled="!has(k)" />
          <span class="min-w-0"><span class="block leading-5">{{ TARGETS[k] }}</span><span v-if="about(k)" class="hint block">{{ about(k) }}</span></span>
        </label>
      </fieldset>
    </template>

    <form v-else-if="locked" id="open-backup" class="space-y-4" @submit.prevent="pass && look()">
      <p class="text-sm leading-6 text-slate-700">这份备份加了密，要填口令才能打开。</p>
      <SecretField v-model="pass" label="加密口令" placeholder="备份时设的那个口令" />
    </form>

    <div v-else-if="looking" class="space-y-3" aria-label="正在打开备份"><div v-for="n in 3" :key="n" class="skeleton h-9" /></div>

    <p v-if="error" class="mt-4 flex items-start gap-2 text-sm leading-6 text-red-700" role="alert">
      <Icon name="alert" :size="18" class="mt-[3px]" /><span class="min-w-0">{{ inside ? '没有恢复' : '打不开' }}，{{ error }}</span>
    </p>

    <template #actions>
      <button v-if="inside" type="button" class="btn btn-primary" :disabled="busy || !picks.length" @click="restore">{{ busy ? '正在恢复…' : '恢复' }}</button>
      <button v-else-if="locked" type="submit" form="open-backup" class="btn btn-primary" :disabled="looking || !pass">{{ looking ? '正在打开…' : '打开备份' }}</button>
      <button v-else-if="looking || name" type="button" class="btn btn-primary" :disabled="looking" @click="look">{{ looking ? '正在打开…' : '再试一次' }}</button>
      <button v-if="name" type="button" class="btn btn-ghost" :disabled="busy" @click="close">取消</button>
      <label v-else :class="['btn cursor-pointer focus-within:ring-2 focus-within:ring-indigo-500/40', inside || locked || looking ? 'btn-ghost' : 'btn-primary', busy && 'pointer-events-none opacity-45']">
        <Icon name="upload" :size="18" />{{ file ? '换个文件' : '选择文件' }}
        <input type="file" accept=".zip" class="sr-only" :disabled="busy" @change="choose" />
      </label>
    </template>
  </Sheet>
</template>
