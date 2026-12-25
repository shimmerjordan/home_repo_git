<script setup>
// 记录。"取放"是东西的进出, 可以撤销; "改动"是物品和位置的资料被改过什么。两种共用一排筛选。
import { computed, onMounted, ref, watch } from 'vue'
import { api } from '../api'
import { actionLabel, actionOptions, actionTone } from '../composables/actions'
import { saveFile } from '../composables/browser'
import { shortPath } from '../composables/places'
import { FRONTS, kindLabel } from '../composables/sceneLayout'
import { useInventoryStore } from '../composables/useInventoryStore'
import { useNav } from '../composables/useNav'
import { fail, notify } from '../composables/useToast'
import { zh } from '../composables/zh'
import Icon from './Icon.vue'
import MoreMenu from './MoreMenu.vue'

const props = defineProps({ refreshKey: Number })

const PAGE = 100
const { nav, go } = useNav()
const store = useInventoryStore()
const moves = computed(() => nav.view.records !== 'changes')

const blank = () => ({ q: '', action: '', location_id: '', entity_type: '', since: '', until: '' })
const filters = ref(blank())
const active = computed(() => Object.entries(filters.value).filter(([k, v]) => v && !(moves.value ? k === 'entity_type' : k === 'location_id')).map(([k]) => k))
const filtered = computed(() => active.value.length > 0)
const sifting = ref(false)             // 动作、位置、日期平时收着
const rows = ref(null)                 // null = 第一次还没拿到
const limit = ref(PAGE)
const more = ref(false)
const busy = ref(false)

let turnNo = 0
async function load() {
  const mine = ++turnNo, f = filters.value
  busy.value = true
  try {
    // 服务端按本地时间记, 所以这里也直接给本地时间, 不转成 UTC
    const params = { q: f.q.trim(), action: f.action, since: f.since && `${f.since}T00:00:00`, until: f.until && `${f.until}T23:59:59.999`, limit: limit.value + 1 }
    const got = await (moves.value ? api.searchTx({ ...params, location_id: f.location_id }) : api.listAudit({ ...params, entity_type: f.entity_type }))
    if (mine !== turnNo) return
    more.value = got.length > limit.value && limit.value < 1900
    rows.value = got.slice(0, limit.value)
  } catch (e) {
    if (mine === turnNo) { rows.value ||= []; fail('没能取到记录', e) }
  } finally { if (mine === turnNo) busy.value = false }
}

onMounted(() => { store.loadLocations(); load() })
watch(() => props.refreshKey, () => { store.loadLocations(); load() })
watch(moves, () => { filters.value.action = ''; rows.value = null; opened.value = new Set() })
let wait
watch([filters, moves], () => { limit.value = PAGE; clearTimeout(wait); wait = setTimeout(load, 220) }, { deep: true })
function showMore() { limit.value += PAGE * 2; load() }

// ---- 按天分组 ----
const pad = (n) => String(n).padStart(2, '0')
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const clock = (iso) => { const d = new Date(iso); return `${pad(d.getHours())}:${pad(d.getMinutes())}` }
function dayName(d) {
  const today = new Date(), y = new Date(today); y.setDate(y.getDate() - 1)
  const date = `${d.getFullYear() === today.getFullYear() ? '' : `${d.getFullYear()}年`}${d.getMonth() + 1}月${d.getDate()}日 周${'日一二三四五六'[d.getDay()]}`
  return dayKey(d) === dayKey(today) ? `今天 ${date}` : dayKey(d) === dayKey(y) ? `昨天 ${date}` : date
}
const days = computed(() => {
  const out = []
  for (const r of rows.value || []) {
    const d = new Date(r.created_at || r.ts), key = dayKey(d)
    if (out[out.length - 1]?.key !== key) out.push({ key, name: dayName(d), rows: [] })
    out[out.length - 1].rows.push(r)
  }
  return out
})

// ---- 取放 ----
const undoing = ref(0)
async function undo(t) {
  if (undoing.value || !confirm(`撤销「${actionLabel(t.action)} ${t.item_name} ×${t.quantity}」？\n${t.action === 'move' ? '位置' : '库存'}会恢复到这一步之前。${t.action === 'put_in' ? '\n如果这件东西就是那时新建的，会连它一起删掉。' : ''}`)) return
  undoing.value = t.id
  try { notify(zh((await api.undoTx(t.id)).message)); store.invalidate() } catch (e) { fail('没能撤销', e) } finally { undoing.value = 0 }
}
function exportCsv() {
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`
  const table = [['时间', '动作', '物品', '数量', '位置', '备注'], ...rows.value.map((t) => [
    `${dayKey(new Date(t.created_at))} ${clock(t.created_at)}`, actionLabel(t.action), t.item_name, t.quantity, [t.from_location_path, t.location_path].filter(Boolean).join(' → '), t.note])]
  saveFile(new Blob(['﻿' + table.map((r) => r.map(cell).join(',')).join('\n')], { type: 'text/csv;charset=utf-8' }), `取放记录-${dayKey(new Date())}.csv`)
}

// ---- 改动 ----
const opened = ref(new Set())
function toggle(id) { const s = new Set(opened.value); s.delete(id) || s.add(id); opened.value = s }

const THING = { location: '位置', item: '物品', transaction: '取放' }
const FIELD = {
  name: '名字', aliases: '别名', category: '分类', tags: '标签', quantity: '数量', price: '单价', note: '备注', location_id: '位置',
  description: '说明', kind: '类型', parent_id: '上级', pos_x: '柜内左右', pos_z: '柜内前后', action: '动作', item_id: '物品编号', qty: '数量', remaining: '剩下',
  'geometry.x': '左右', 'geometry.z': '前后', 'geometry.y': '离地', 'geometry.w': '宽', 'geometry.d': '深', 'geometry.h': '高', 'geometry.rot': '朝向',
  'geometry.color': '颜色', 'geometry.levels': '层数', 'geometry.tiers': '每层（自下而上）', 'geometry.level': '第几层', 'geometry.slot': '第几格', 'geometry.polygon': '墙角',
}
const HIDDEN = new Set(['id', 'uuid', 'created_at', 'updated_at', 'location_path', 'full_path', 'location_name', 'geometry.plain', 'geometry.faced'])
const places = computed(() => new Map(store.locations.value.map((l) => [l.id, l.full_path || l.name])))
function show(key, v) {
  if (v == null || v === '') return key === 'geometry.tiers' ? '平均分' : '（空）'
  if (key === 'location_id' || key === 'parent_id') return places.value.get(v) || `已删除的位置 #${v}`
  if (key === 'kind') return kindLabel(v)
  if (key === 'action') return actionLabel(v)
  if (key === 'geometry.polygon') return `${v.length} 个墙角`
  if (key === 'geometry.tiers') return v.map?.((t) => `${Math.round(t.h * 100)} 厘米${FRONTS[t.front] || ''}${t.cols > 1 ? ` ${t.cols} 格` : ''}`).join('、')
  if (key === 'geometry.rot') return `${Math.round(v)}°`
  if (/^geometry\.[xyzwhd]$/.test(key)) return `${Math.round(v * 1000) / 10} 厘米`
  return typeof v === 'object' ? JSON.stringify(v) : String(v)
}
const empty = (v) => v == null || v === '' || v === 0
const fieldsOf = (r) => Object.entries(r.changes || {})
  .filter(([k, v]) => Array.isArray(v) && !HIDDEN.has(k) && !(r.action !== 'update' && empty(v[0]) && empty(v[1])))
  .map(([k, [before, after]]) => ({ key: k, label: FIELD[k] || k, before: show(k, before), after: show(k, after) }))
  .sort((a, b) => a.key.startsWith('geometry.') - b.key.startsWith('geometry.'))
function gist(r) {
  if (r.action !== 'update') return ''
  const names = fieldsOf(r).map((f) => f.label)
  return names.slice(0, 4).join('、') + (names.length > 4 ? ` 等 ${names.length} 项` : '')
}
</script>

<template>
  <div class="mx-auto max-w-[1040px]">
    <div class="flex flex-wrap items-center gap-2">
      <div class="seg" role="group" aria-label="看哪种记录">
        <button type="button" :aria-pressed="moves" @click="nav.view.records = 'moves'">取放</button>
        <button type="button" :aria-pressed="!moves" @click="nav.view.records = 'changes'">改动</button>
      </div>
      <label class="relative min-w-[8.5rem] flex-1">
        <Icon name="search" class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" :size="18" />
        <input v-model="filters.q" type="search" class="input pl-10" :placeholder="moves ? '找一件物品的记录' : '找一件物品或一个位置'" aria-label="搜索记录" />
      </label>
      <button type="button" class="btn btn-secondary" :aria-expanded="sifting" @click="sifting = !sifting">
        筛选<span v-if="active.some((k) => k !== 'q')" class="tag bg-indigo-50 text-indigo-700">{{ active.filter((k) => k !== 'q').length }}</span>
        <Icon name="down" :size="16" :class="['transition-transform duration-150', sifting && 'rotate-180']" />
      </button>
      <MoreMenu>
        <button type="button" @click="load"><Icon name="refresh" />刷新</button>
        <button v-if="moves" type="button" :disabled="!rows?.length" @click="exportCsv"><Icon name="download" />把这些导出成表格</button>
      </MoreMenu>
    </div>
    <div v-if="sifting" class="mt-2 flex flex-wrap items-center gap-2">
      <select v-model="filters.action" class="input w-auto" aria-label="动作">
        <option value="">所有动作</option>
        <option v-for="o in moves ? actionOptions('take_out', 'put_in', 'move', 'consume', 'adjust') : [...actionOptions('create', 'update', 'delete'), { value: 'restore', label: '撤销' }]" :key="o.value" :value="o.value">{{ o.label }}</option>
      </select>
      <select v-if="moves" v-model="filters.location_id" class="input w-auto max-w-[260px]" aria-label="位置">
        <option value="">所有位置</option>
        <option v-for="l in store.locations.value" :key="l.id" :value="l.id">{{ l.full_path }}</option>
      </select>
      <select v-else v-model="filters.entity_type" class="input w-auto" aria-label="改的是什么">
        <option value="">物品和位置</option>
        <option v-for="(name, k) in THING" :key="k" :value="k">{{ name }}</option>
      </select>
      <div class="flex items-center gap-1.5">
        <input v-model="filters.since" type="date" class="input w-[9.5rem]" aria-label="从哪天开始" :max="filters.until || undefined" />
        <span class="text-sm text-slate-500">到</span>
        <input v-model="filters.until" type="date" class="input w-[9.5rem]" aria-label="到哪天为止" :min="filters.since || undefined" />
      </div>
      <button v-if="filtered" type="button" class="btn btn-ghost" @click="filters = blank()">清空</button>
    </div>

    <div v-if="!rows" class="card mt-4 space-y-3 p-4" aria-label="正在加载"><div v-for="i in 6" :key="i" class="skeleton h-9" /></div>

    <div v-else-if="!rows.length" class="card mt-4 flex flex-col items-center gap-3 px-6 py-14 text-center">
      <Icon name="history" :size="28" class="text-slate-400" />
      <p v-if="filtered" class="text-sm text-slate-600">没有符合条件的记录</p>
      <p v-else class="max-w-sm text-sm text-slate-600">{{ moves ? '还没有取放记录。对着语音页说“我拿了剪刀”，这里就会记下一条。' : '还没有改动记录。新建、修改或删除物品和位置后，会在这里留下痕迹。' }}</p>
      <button v-if="filtered" type="button" class="btn btn-secondary" @click="filters = blank()">清空筛选</button>
      <button v-else type="button" class="btn btn-secondary" @click="go(moves ? 'voice' : 'items')">{{ moves ? '去说一句' : '去看物品' }}</button>
    </div>

    <div v-else :class="['transition-opacity duration-150', busy && 'opacity-60']">
      <section v-for="d in days" :key="d.key">
        <h2 class="day">{{ d.name }}</h2>
        <ul class="card divide-y divide-slate-100">
          <template v-if="moves">
            <li v-for="t in d.rows" :key="t.id" class="move">
              <time class="when" :datetime="t.created_at">{{ clock(t.created_at) }}</time>
              <span :class="['tag', actionTone(t.action)]">{{ actionLabel(t.action) }}</span>
              <button type="button" class="what" @click="go('items', { itemId: t.item_id })">{{ t.item_name }}<span class="text-slate-500"> ×{{ t.quantity }}</span></button>
              <span class="where"><template v-if="t.from_location_path">{{ shortPath(t.from_location_path, store.locations.value) }} → </template>{{ shortPath(t.location_path, store.locations.value) }}<template v-if="t.note"> · {{ t.note }}</template></span>
              <button v-if="t.undoable" type="button" class="btn btn-ghost undo" :disabled="!!undoing" @click="undo(t)">{{ undoing === t.id ? '撤销中…' : '撤销' }}</button>
              <span v-else class="undo" />
            </li>
          </template>
          <template v-else>
            <li v-for="r in d.rows" :key="r.id">
              <button type="button" class="change" :aria-expanded="opened.has(r.id)" @click="toggle(r.id)">
                <time class="when" :datetime="r.ts">{{ clock(r.ts) }}</time>
                <span :class="['tag', actionTone(r.action)]">{{ r.action === 'restore' ? '撤销' : actionLabel(r.action) }}</span>
                <span class="truncate">{{ r.entity_name || `#${r.entity_id}` }}</span>
                <span class="where">{{ [THING[r.entity_type] || r.entity_type, gist(r)].filter(Boolean).join(' · ') }}</span>
                <Icon name="right" :size="18" :class="['text-slate-500 transition-transform duration-150', opened.has(r.id) && 'rotate-90']" />
              </button>
              <dl v-if="opened.has(r.id)" class="diff">
                <template v-for="f in fieldsOf(r)" :key="f.key">
                  <dt>{{ f.label }}</dt>
                  <dd v-if="r.action === 'create'">{{ f.after }}</dd>
                  <dd v-else-if="r.action === 'delete'">{{ f.before }}</dd>
                  <dd v-else><span class="text-slate-500 line-through decoration-slate-400">{{ f.before }}</span><Icon name="right" :size="14" class="mx-1.5 inline text-slate-400" /><span>{{ f.after }}</span></dd>
                </template>
                <dt v-if="!fieldsOf(r).length" class="col-span-2">{{ r.summary || '没有记下具体改了什么' }}</dt>
              </dl>
            </li>
          </template>
        </ul>
      </section>
      <div v-if="more" class="mt-4 text-center"><button type="button" class="btn btn-secondary" :disabled="busy" @click="showMore">再往前看</button></div>
    </div>
  </div>
</template>

<style scoped>
.day { @apply mb-2 mt-5 text-sm font-medium text-slate-600; }
.move { @apply grid items-center gap-x-3 px-4 text-sm; grid-template-columns: 3rem auto minmax(8rem, 1fr) minmax(0, 1.4fr) 4.5rem; min-height: 48px; }
.when { @apply tabular-nums text-slate-500; }
.what { @apply truncate py-2 text-left text-slate-900 hover:underline; }
.where { @apply min-w-0 truncate text-slate-600; }
.undo { @apply justify-self-end px-2.5 text-slate-700; }
.change { @apply grid w-full items-center gap-x-3 px-4 text-left text-sm text-slate-900 transition-colors duration-150 hover:bg-slate-50; grid-template-columns: 3rem auto minmax(8rem, 1fr) minmax(0, 1.4fr) auto; min-height: 48px; }
.diff { @apply grid gap-x-4 gap-y-1.5 border-t border-slate-100 bg-slate-50 py-3 pl-[4.75rem] pr-4 text-sm text-slate-900; grid-template-columns: 6rem minmax(0, 1fr); }
.diff dt { @apply text-slate-600; }
.diff dd { overflow-wrap: anywhere; }
@media (max-width: 640px) {
  .move, .change { @apply py-2; grid-template-columns: 3rem auto minmax(0, 1fr) auto; }
  .where { grid-column: 3 / 5; grid-row: 2; }
  .diff { @apply pl-4; }
}
</style>
