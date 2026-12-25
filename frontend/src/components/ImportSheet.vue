<script setup>
// 导入表格: 选文件 → 先看会改什么 → 点了"导入"才写进库。换个并法就重新看一遍。
import { computed, ref, watch } from 'vue'
import { api } from '../api'
import { shortPath } from '../composables/places'
import { fail, reason } from '../composables/useToast'
import { zh } from '../composables/zh'
import Icon from './Icon.vue'
import Sheet from './Sheet.vue'

const props = defineProps({ locations: { type: Array, default: () => [] } })
const emit = defineEmits(['close', 'done'])

const MODES = {
  upsert: ['合并', '同名的照表格改，没有的新增。'],
  append: ['全部追加', '每一行都当成新物品，重名也照样加。'],
  replace: ['清空后导入', '先清空现有的物品和取放记录，再按表格重建。'],
}
const mode = ref('upsert'), clearEmpty = ref(false)
const file = ref(null)                 // { name, body }
const plan = ref(null), looking = ref(false), error = ref('')
const busy = ref(false), done = ref(null)

async function choose(e) {
  const picked = e.target.files[0]
  e.target.value = ''                  // 同一个文件改完还能再选一次
  if (!picked) return
  plan.value = done.value = null
  // 整份读进来再说: 预览过的和真导进去的必须是同一份, 哪怕中途又在 Excel 里存了一次
  try { file.value = { name: picked.name, body: new Blob([await new Response(picked).arrayBuffer()]) } }
  catch { file.value = null; return fail('没有导入', new Error('这个文件读不出来')) }
  look()
}
const send = (dryRun) => api.importItems([file.value.body, file.value.name], {
  mode: mode.value, clearEmpty: mode.value === 'upsert' && clearEmpty.value, dryRun,
})
let turn = 0
async function look() {
  const mine = ++turn
  looking.value = true
  error.value = ''
  try {
    const got = await send(true)
    if (mine === turn) plan.value = got
  } catch (e) {
    if (mine === turn) { plan.value = null; error.value = reason(e) }
  } finally { if (mine === turn) looking.value = false }
}
watch([mode, clearEmpty], () => { if (file.value) look() })

const doomed = computed(() => (plan.value?.removed?.items || plan.value?.removed?.transactions ? plan.value.removed : null))
async function run() {
  if (doomed.value && !confirm(`现有的 ${doomed.value.items} 种物品和 ${doomed.value.transactions} 条取放记录都会删掉，换成「${file.value.name}」里的 ${plan.value.created} 种。确定吗？`)) return
  busy.value = true
  try { done.value = await send(false); emit('done') } catch (e) { fail('没有导入', e) } finally { busy.value = false }
}
function close() { if (!busy.value) emit('close') }          // 已经在写库了, 停不下来

// ---- 把结果排成一节一节的 ----
const FIELD = { quantity: '数量', location_path: '位置', aliases: '别名', category: '分类', tags: '标签', price: '单价', note: '备注', pos_x: '柜内左右', pos_z: '柜内前后' }
const NONE = '空着'
const where = (path) => shortPath(path, props.locations)
function show(key, v) {
  if (key === 'location_path') return where(v)
  if (v == null || v === '' || (key === 'price' && !v)) return NONE
  if (key === 'price') return `${Math.round(v * 100) / 100} 元`
  return key.startsWith('pos_') ? `${Math.round(v * 1000) / 10} 厘米` : String(v)
}
const diffs = (changes) => Object.keys(FIELD).filter((k) => changes[k]).map((k) => ({ label: FIELD[k], before: show(k, changes[k][0]), after: show(k, changes[k][1]) }))
const said = (rows) => rows.map((r) => ({ head: r.name || zh(r.reason), side: `第 ${r.line} 行`, note: r.name && zh(r.reason) }))

const report = computed(() => done.value || plan.value)
const sections = computed(() => {
  const r = report.value, past = done.value ? '了' : ''
  const rows = (action) => r.rows.filter((x) => x.action === action)
  return [
    { id: 'create', title: `新增${past} ${r.created} 种`, rows: rows('create').map((x) => ({ head: x.name, count: x.quantity, side: where(x.location_path) })) },
    { id: 'update', title: `改${past} ${r.updated} 种`, rows: rows('update').map((x) => ({ head: x.name, diffs: diffs(x.changes) })) },
    { id: 'skipped', title: `跳过${past} ${r.skipped.length} 行`, open: true, rows: said(r.skipped) },
    { id: 'warnings', title: `有 ${r.warnings.length} 处要留意`, open: true, rows: said(r.warnings) },
    { id: 'places', title: `${done.value ? '新建了' : '会新建'} ${r.new_locations.length} 个位置`, rows: r.new_locations.map(where).sort((a, b) => a.localeCompare(b, 'zh', { numeric: true })).map((head) => ({ head })) },
  ].filter((s) => s.rows.length)
})
const FEW = 100                        // 一节先列这么多
const full = ref(new Set())
const some = (s) => (full.value.has(s.id) ? s.rows : s.rows.slice(0, FEW))

const nothing = computed(() => {
  const r = plan.value
  if (!r || r.created || r.updated || (r.new_locations.length && r.mode !== 'replace')) return ''
  if (!r.unchanged) return '没有一行能导入。'
  return `${r.skipped.length ? '能用的几行' : ''}和现在的一模一样，不用导入。`
})
const kept = computed(() => done.value?.snapshot.split('/').pop())
</script>

<template>
  <Sheet class="[overflow-wrap:anywhere]" :title="done ? '导入好了' : '导入表格'" :note="file?.name || 'CSV 文件，用 Excel 或 Numbers 都能打开编辑'" @close="close">
    <div v-if="!file" class="space-y-3">
      <p class="text-sm leading-6 text-slate-700">选好文件先给你看会新增哪些、改哪些，点了“导入”才写进去。以前导出的表格可以直接用。</p>
      <p class="hint">第一次用？<a class="link" :href="api.importTemplateUrl()" download>下载模板</a>，里面写好了每一列怎么填，还附着现有的位置名单。</p>
    </div>

    <template v-else>
      <fieldset v-if="!done && (!error || mode === 'replace')" class="mb-4" :disabled="busy">
        <legend class="field">表格里的内容怎么并进来</legend>
        <div class="seg">
          <button v-for="([name], id) in MODES" :key="id" type="button" :aria-pressed="mode === id" @click="mode = id">{{ name }}</button>
        </div>
        <p class="hint mt-1.5">{{ MODES[mode][1] }}</p>
        <div v-if="mode === 'upsert'" class="mt-1">
          <label class="check"><input v-model="clearEmpty" type="checkbox" />空格子也照着清空</label>
          <p class="hint pl-7">勾上的话，表格里空着的格子会把原来填的内容清掉；不勾就留着。</p>
        </div>
      </fieldset>

      <template v-if="error">
        <p class="flex items-start gap-2 text-sm leading-6 text-red-700" role="alert">
          <Icon name="alert" :size="18" class="mt-[3px]" /><span class="min-w-0">看不了这份表格：{{ error }}</span>
        </p>
        <p class="hint mt-3"><a class="link" :href="api.importTemplateUrl()" download>下载模板</a>，里面写好了每一列怎么填。</p>
      </template>
      <div v-else-if="!report" class="space-y-3" aria-label="正在看表格"><div v-for="n in 4" :key="n" class="skeleton h-9" /></div>
      <div v-else :class="['transition-opacity duration-150', looking && 'opacity-60']" aria-live="polite" :aria-busy="looking">
        <p v-if="doomed && !done" class="mb-3 flex items-start gap-2 text-sm font-medium leading-6 text-red-700">
          <Icon name="alert" :size="18" class="mt-[3px]" /><span class="min-w-0">现有的 {{ doomed.items }} 种物品和 {{ doomed.transactions }} 条取放记录会先删掉。</span>
        </p>
        <p v-if="nothing && !done" class="mb-3 text-sm leading-6 text-slate-800">{{ nothing }}</p>

        <div :class="['divide-y divide-slate-200 border-b border-slate-200', done ? '-mt-3' : 'border-t']">
          <details v-for="s in sections" :key="s.id" class="fold" :open="s.open">
            <summary :class="s.open && '!text-amber-800'">{{ s.title }}<Icon name="down" :size="16" /></summary>
            <ul class="space-y-2.5 pb-4 text-sm leading-5 text-slate-900">
              <li v-for="(row, i) in some(s)" :key="i">
                <p class="flex gap-3">
                  <span class="min-w-0 flex-1">{{ row.head }}<span v-if="row.count != null" class="text-slate-500"> ×{{ row.count }}</span></span>
                  <span v-if="row.side" class="max-w-[60%] break-keep text-right text-[13px] text-slate-500">{{ row.side }}</span>
                </p>
                <p v-if="row.note" class="hint">{{ row.note }}</p>
                <dl v-if="row.diffs" class="diff">
                  <template v-for="d in row.diffs" :key="d.label">
                    <dt>{{ d.label }}</dt>
                    <dd><span :class="['text-slate-500', d.before !== NONE && 'line-through decoration-slate-400']">{{ d.before }}</span><Icon name="right" :size="14" class="mx-1 inline text-slate-400" /><span class="sr-only">改成</span><span :class="d.after === NONE && 'text-slate-500'">{{ d.after }}</span></dd>
                  </template>
                </dl>
              </li>
              <li v-if="some(s).length < s.rows.length"><button type="button" class="btn btn-ghost -ml-3.5" @click="full = new Set(full).add(s.id)">再看剩下的 {{ s.rows.length - FEW }} 条</button></li>
            </ul>
          </details>
          <p v-if="report.unchanged" class="flex items-center text-sm text-slate-600" style="min-height: calc(var(--tap) + 8px)">{{ report.unchanged }} 种没有变化</p>
          <p v-if="report.unused_columns.length" class="hint py-3">这几列认不出来，没有用上：{{ report.unused_columns.join('、') }}</p>
        </div>
        <p v-if="kept" class="hint mt-4">导入前的数据留了一份，在服务器的 data/{{ kept }} 里。</p>
      </div>
    </template>

    <template #actions>
      <button v-if="done" type="button" class="btn btn-primary" @click="close">完成</button>
      <template v-else>
        <button v-if="file && !error" type="button" class="btn btn-primary" :disabled="busy || looking || !plan || !!nothing" @click="run">{{ busy ? '正在导入…' : doomed ? '清空并导入' : '导入' }}</button>
        <label :class="['btn cursor-pointer focus-within:ring-2 focus-within:ring-indigo-500/40', file && !error ? 'btn-ghost' : 'btn-primary', busy && 'pointer-events-none opacity-45']">
          <Icon name="upload" :size="18" />{{ file ? '换个文件' : '选择文件' }}
          <input type="file" accept=".csv,.tsv,.txt,text/csv,text/comma-separated-values" class="sr-only" :disabled="busy" @change="choose" />
        </label>
      </template>
    </template>
  </Sheet>
</template>

<style scoped>
.diff { @apply mt-1 grid gap-x-3 gap-y-1 text-[13px]; grid-template-columns: 3.75rem minmax(0, 1fr); }
.diff dt { @apply text-slate-600; }
</style>
