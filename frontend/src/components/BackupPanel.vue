<script setup>
// 备份: 上面是"现在备份一份"和已有的备份, 下面是备份到哪、备份什么、多久一次。
// 测试和备份用的都是已保存的设置, 所以有改动时先保存再做。
import { computed, ref, watch } from 'vue'
import Icon from './Icon.vue'
import MoreMenu from './MoreMenu.vue'
import RestoreSheet from './RestoreSheet.vue'
import SecretField from './SecretField.vue'
import { api } from '../api'
import { saveFile } from '../composables/browser'
import { lock } from '../composables/useAuth'
import { useInventoryStore } from '../composables/useInventoryStore'
import { useSettingsForm } from '../composables/useSettingsForm'
import { fail, notify, reason } from '../composables/useToast'
import { zh } from '../composables/zh'

const store = useInventoryStore()
const { form, saved, secrets, backup, changed, saving, savedAt, load: loadSettings, save } = useSettingsForm()
const dav = computed(() => form.webdav)
const configured = computed(() => !!saved.webdav.url)
const dirty = computed(() => changed.value.length > 0)

// ---- 已有的备份 ----
const rows = ref(null)
const listError = ref('')
const showAll = ref(false)
const shown = computed(() => (showAll.value || rows.value.length <= 10 ? rows.value : rows.value.slice(0, 8)))
async function loadRows() {
  if (!configured.value) { rows.value = []; return }
  listError.value = ''
  try { rows.value = await api.listBackups() } catch (e) { rows.value = []; listError.value = reason(e) }
}
loadRows()
function reread() { rows.value = null; loadRows() }
watch(savedAt, reread)                // 网盘地址可能刚改过

// 时间写在文件名里: backup-20261223-030000.enc.zip
function when(name) {
  const m = name.match(/(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)/)
  if (!m) return name
  const year = m[1] === String(new Date().getFullYear()) ? '' : `${m[1]}年`
  return `${year}${+m[2]}月${+m[3]}日 ${m[4]}:${m[5]}`
}
const locked = (name) => name.includes('.enc.')
function size(n) {
  const units = ['B', 'KB', 'MB', 'GB']
  let i = 0
  while (n >= 1024 && i < 3) { n /= 1024; i += 1 }
  return `${i ? n.toFixed(1) : n} ${units[i]}`
}

const running = ref(false)
async function run() {
  running.value = true
  try {
    if (dirty.value && !(await save())) return
    const r = await api.runBackup()
    notify(`已备份，${size(r.size)}${r.deleted?.length ? `，清理了 ${r.deleted.length} 份过期的` : ''}`)
    await loadRows()
  } catch (e) { fail('备份失败', e) } finally { running.value = false }
}
async function download(row) {
  notify('正在从网盘取，取到就会开始下载')
  try { saveFile(await api.downloadBackup(row.name), row.name) } catch (e) { fail('下载失败', e) }
}
async function remove(row) {
  if (!confirm(`删除 ${when(row.name)} 的备份？删了找不回来。`)) return
  try { await api.deleteBackup(row.name); notify('已删除'); await loadRows() } catch (e) { fail('删除失败', e) }
}

const testing = ref(false)
const tested = ref(null)              // { ok, text }
async function test() {
  testing.value = true
  tested.value = null
  try {
    if (dirty.value && !(await save())) return
    tested.value = { ok: true, text: zh((await api.testBackup()).message) }
    loadRows()
  } catch (e) {
    const why = reason(e)
    tested.value = { ok: false, text: /\b40[13]\b/.test(why) ? '连上了，但账号或密码不对' : why }
  } finally { testing.value = false }
}

// ---- 换服务器 ----
const exporting = ref(false)
async function exportAll() {
  exporting.value = true
  try {
    const { blob, name } = await api.exportAll()
    saveFile(blob, name)
    notify(`已导出 ${size(blob.size)}。里面有密钥和登录信息，搬完记得删掉`)
  } catch (e) { fail('导出失败', e) } finally { exporting.value = false }
}

// ---- 恢复 ----
const restoring = ref(null)           // { row } 或 { row: null }(从文件); full = 从「导入全部数据」打开的
async function restored(kinds) {
  restoring.value = null
  store.invalidate()
  if (kinds.includes('access')) {     // 口令和会话密钥都换了, 这边的登录已经作废
    notify('登录口令换成原来那台的了，请重新登录')
    lock()
    return
  }
  if (kinds.includes('settings')) { await loadSettings(); savedAt.value += 1 } else loadRows()
}

// ---- 表单 ----
const PARTS = {
  inventory: ['物品、位置和全部记录', '恢复库存要靠它，建议一直勾着'],
  settings: ['设置', '里面有模型和机器人的密钥'],
  transactions: ['存取流水', '另存一份能直接打开看的 JSON'],
  audit: ['改动记录', '另存一份能直接打开看的 JSON'],
  logs: ['系统日志', ''],
}
const has = (key) => dav.value.components.includes(key)
function toggle(key) {                // 按固定顺序重排, 勾掉再勾上不算改动
  const next = new Set(dav.value.components)
  if (!next.delete(key)) next.add(key)
  const order = [...new Set([...saved.webdav.components, ...backup.components.map((c) => c.key)])]
  form.webdav.components = order.filter((k) => next.has(k))
}
const encrypted = computed(() => dav.value.encrypt && (secrets['webdav.passphrase'] || dav.value.passphrase))

// 后端分"启用"和"多久一次"两个字段, 选"不自动"就等于没启用
const auto = computed({
  get: () => (dav.value.enabled ? dav.value.schedule : 'manual'),
  set(v) { form.webdav.enabled = v !== 'manual'; form.webdav.schedule = v },
})
</script>

<template>
  <div class="space-y-4">
    <p v-if="!backup.webdav" class="flex items-start gap-2 text-sm leading-6 text-red-700" role="alert"><Icon name="alert" :size="18" class="mt-[3px] flex-none" />服务端缺 webdav4 这个库，备份用不了。</p>

    <section class="card">
      <div class="flex flex-wrap items-center gap-2 p-4 sm:px-5">
        <div class="min-w-[9rem] flex-1">
          <h3 class="text-sm font-semibold text-slate-900">已有的备份</h3>
          <p class="hint">{{ !configured ? '还没设置备份到哪' : !rows ? '正在读取' : rows.length ? `共 ${rows.length} 份，最近一份 ${when(rows[0].name)}` : '还没有备份' }}</p>
        </div>
        <button v-if="configured" type="button" class="btn btn-ghost btn-icon" aria-label="重新读取列表" :disabled="!rows" @click="reread"><Icon name="refresh" :size="18" /></button>
        <button type="button" class="btn btn-ghost" @click="restoring = { row: null }"><Icon name="upload" :size="18" />从文件恢复</button>
        <button v-if="configured" type="button" class="btn btn-secondary" :disabled="running || saving || !backup.webdav" @click="run">
          {{ running ? '正在备份…' : dirty ? '保存并备份' : '现在备份' }}
        </button>
      </div>
      <p v-if="listError" class="flex items-start gap-2 break-words border-t border-slate-200 p-4 text-sm leading-6 text-red-700 sm:px-5" role="alert">
        <Icon name="alert" :size="18" class="mt-[3px] flex-none" /><span class="min-w-0 flex-1">读不到备份列表：{{ listError }}</span>
        <button type="button" class="link flex-none !text-red-700 !decoration-red-300" @click="loadRows">再试一次</button>
      </p>
      <div v-else-if="!rows" class="space-y-3 border-t border-slate-200 p-4 sm:px-5" aria-label="正在加载"><div v-for="i in 3" :key="i" class="skeleton h-7" /></div>
      <ul v-else-if="rows.length" class="divide-y divide-slate-100 border-t border-slate-200">
        <li v-for="row in shown" :key="row.name" class="flex items-center gap-3 py-0.5 pl-4 pr-2 text-sm sm:pl-5 sm:pr-3">
          <span class="min-w-0 flex-1 text-slate-900">{{ when(row.name) }}</span>
          <span v-if="locked(row.name)" class="tag"><Icon name="lock" :size="12" />加密</span>
          <span class="w-16 flex-none text-right text-slate-600">{{ size(row.size) }}</span>
          <MoreMenu :label="`${when(row.name)}的更多操作`">
            <button type="button" @click="download(row)"><Icon name="download" :size="18" />下载</button>
            <button type="button" @click="restoring = { row }"><Icon name="undo" :size="18" />恢复到这一份</button>
            <button type="button" class="!text-red-700" @click="remove(row)"><Icon name="trash" :size="18" />删除</button>
          </MoreMenu>
        </li>
      </ul>
      <button v-if="rows && rows.length > shown.length" type="button" class="btn btn-ghost w-full border-t border-slate-200 !rounded-t-none" @click="showAll = true">显示全部 {{ rows.length }} 份</button>
    </section>

    <section class="card flex flex-wrap items-center gap-2 p-4 sm:px-5">
      <div class="min-w-[12rem] flex-1">
        <h3 class="text-sm font-semibold text-slate-900">换服务器</h3>
        <p class="hint">整台的数据打成一个文件：库存、设置和密钥、登录口令、本地根证书。文件里有密钥，搬完记得删掉。</p>
      </div>
      <button type="button" class="btn btn-ghost" @click="restoring = { row: null, full: true }"><Icon name="upload" :size="18" />导入全部数据</button>
      <button type="button" class="btn btn-secondary" :disabled="exporting" @click="exportAll">
        <Icon name="download" :size="18" />{{ exporting ? '正在打包…' : '导出全部数据' }}
      </button>
    </section>

    <div class="card divide-y divide-slate-200">
      <section class="space-y-4 p-4 sm:p-5">
        <div>
          <h3 class="text-sm font-semibold text-slate-900">备份到哪</h3>
          <p class="hint mt-0.5">任何支持 WebDAV 的网盘都行，例如坚果云、Nextcloud、群晖、InfiniCLOUD。</p>
        </div>
        <label class="block"><span class="field">WebDAV 地址</span><input v-model="dav.url" type="url" class="input" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://dav.jianguoyun.com/dav/" /></label>
        <div class="grid gap-4 sm:grid-cols-2">
          <label class="block"><span class="field">账号</span><input v-model="dav.username" class="input" autocomplete="off" autocapitalize="off" spellcheck="false" /></label>
          <SecretField v-model="dav.password" label="密码" :is-set="secrets['webdav.password']" placeholder="坚果云填应用授权密码" />
        </div>
        <label class="block"><span class="field">放在哪个文件夹</span><input v-model="dav.remote_dir" class="input" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="voice-storage-backups" /></label>
        <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
          <button type="button" class="btn btn-secondary" :disabled="testing || saving || !dav.url || !backup.webdav" @click="test">{{ testing ? '正在连…' : dirty ? '保存并测试' : '测试连接' }}</button>
          <p v-if="tested" class="flex min-w-0 flex-1 items-start gap-2 break-words text-sm leading-6" :class="tested.ok ? 'text-emerald-800' : 'text-red-700'" role="status">
            <Icon :name="tested.ok ? 'check' : 'alert'" :size="18" class="mt-[3px] flex-none" /><span class="min-w-0">{{ tested.text }}</span>
          </p>
        </div>
      </section>

      <section class="p-4 sm:p-5">
        <h3 class="mb-2 text-sm font-semibold text-slate-900">备份什么</h3>
        <label v-for="c in backup.components" :key="c.key" class="check !items-start py-2">
          <input type="checkbox" class="mt-px" :checked="has(c.key)" @change="toggle(c.key)" />
          <span class="min-w-0"><span class="block leading-5">{{ PARTS[c.key]?.[0] || c.label }}</span><span v-if="PARTS[c.key]?.[1]" class="hint block">{{ PARTS[c.key][1] }}</span></span>
        </label>
        <p v-if="!has('inventory')" class="mt-1 text-[13px] leading-relaxed text-amber-800">这样的备份恢复不了库存。</p>

        <div class="mt-3 border-t border-slate-200 pt-3">
          <label class="check"><input v-model="dav.encrypt" type="checkbox" :disabled="!backup.encryption" />加密备份</label>
          <p v-if="!backup.encryption" class="text-[13px] leading-relaxed text-red-700">服务端缺 cryptography 这个库，加密用不了。</p>
          <SecretField v-else-if="dav.encrypt" v-model="dav.passphrase" class="mt-1 max-w-sm" label="加密口令" :is-set="secrets['webdav.passphrase']">
            <span class="hint mt-1 block">口令要自己记好，忘了就打不开这些备份。</span>
          </SecretField>
          <p v-if="!encrypted" class="mt-1 text-[13px] leading-relaxed text-amber-800">
            {{ dav.encrypt ? '还没设口令，备份不会加密' : '备份不加密' }}{{ has('settings') ? '，设置里的密钥会原样传到网盘' : '' }}。
          </p>
        </div>
      </section>

      <section class="space-y-4 p-4 sm:p-5">
        <h3 class="text-sm font-semibold text-slate-900">自动备份</h3>
        <div class="grid gap-4 sm:grid-cols-2">
          <label class="block">
            <span class="field">多久一次</span>
            <select v-model="auto" class="input"><option value="manual">不自动备份</option><option value="hourly">每小时</option><option value="daily">每天</option><option value="weekly">每周一</option></select>
          </label>
          <label v-if="auto === 'daily' || auto === 'weekly'" class="block">
            <span class="field">几点</span>
            <select v-model.number="dav.hour" class="input"><option v-for="h in 24" :key="h" :value="h - 1">{{ h - 1 }}:00</option></select>
          </label>
        </div>
        <fieldset>
          <legend class="field">旧的留多久</legend>
          <div class="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm text-slate-800">
            <label class="flex items-center gap-2">最近<input v-model.number="dav.keep_daily" type="number" min="0" max="365" inputmode="numeric" class="input !w-16 text-center" />天，每天一份</label>
            <label class="flex items-center gap-2">最近<input v-model.number="dav.keep_weekly" type="number" min="0" max="520" inputmode="numeric" class="input !w-16 text-center" />周，每周一份</label>
            <label class="flex items-center gap-2">最近<input v-model.number="dav.keep_monthly" type="number" min="0" max="120" inputmode="numeric" class="input !w-16 text-center" />个月，每月一份</label>
          </div>
          <p class="hint mt-1.5">每次备份完按这个清理，手动备份的也算在内。</p>
        </fieldset>
      </section>
    </div>

    <RestoreSheet v-if="restoring" :title="restoring.row ? `恢复到 ${when(restoring.row.name)}` : restoring.full ? '导入全部数据' : '从备份文件恢复'" :name="restoring.row?.name" :targets="backup.targets" @close="restoring = null" @restored="restored" />
  </div>
</template>
