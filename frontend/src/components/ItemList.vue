<script setup>
// 物品页: 左边挑位置, 右边是那里的东西。点一行改资料, 行尾的 − + 直接记取放。
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, ref, watch } from 'vue'
import { api } from '../api'
import { actionLabel } from '../composables/actions'
import { resolveLayout } from '../composables/autoLayout'
import { countItems, shortPath } from '../composables/places'
import { useInventoryStore } from '../composables/useInventoryStore'
import { useLocationEdits } from '../composables/useLocationEdits'
import { useNav } from '../composables/useNav'
import { fail, notify, reason } from '../composables/useToast'
import EnrichLine from './EnrichLine.vue'
import EnrichLog from './EnrichLog.vue'
import Icon from './Icon.vue'
import ImportSheet from './ImportSheet.vue'
import ItemEditor from './ItemEditor.vue'
import LocationForm from './LocationForm.vue'
import LocationTree from './LocationTree.vue'
import MoreMenu from './MoreMenu.vue'
import Sheet from './Sheet.vue'

const props = defineProps({ refreshKey: { type: Number, default: 0 } })
const store = useInventoryStore()
const { nav, go, takeTarget } = useNav()

const locations = ref([]), items = ref([]), ready = ref(false), failed = ref('')
let loaded = null
function load() {
  loaded = Promise.all([
    store.loadAll().then(([locs, its]) => { locations.value = locs; items.value = its; ready.value = true }),
    search(),
  ]).then(() => { failed.value = '' }).catch((e) => { failed.value = reason(e); if (ready.value) fail('读取失败', e) })
}
onActivated(() => { if (failed.value) load() })
async function reload() { store.invalidate(); await nextTick(); await loaded }
const edits = useLocationEdits(locations, items, reload)
const laidOut = computed(() => resolveLayout(locations.value))
const counts = computed(() => countItems(locations.value, items.value))

// ---- 搜索: 交给服务端, 和语音用同一套匹配 (名称、别名、分类、标签) ----
const q = ref(''), hits = ref(null)               // null = 没在搜
let seq = 0, timer = 0
async function search() {
  const text = q.value.trim(), mine = ++seq
  if (!text) { hits.value = null; return }
  const rows = await api.listItems({ q: text, limit: 1000, include_depleted: true })
  if (mine === seq) hits.value = rows
}
watch(q, () => {
  clearTimeout(timer)
  if (q.value.trim()) timer = setTimeout(() => search().catch((e) => fail('搜索失败', e)), 250)
  else search()
})

load()
watch(() => props.refreshKey, () => load())

// ---- 看哪个位置 ----
const picked = ref(null)                          // null = 全部, 0 = 未指定位置
const choosing = ref(false)                       // 窄屏: 位置树放在面板里
const loc = computed(() => locations.value.find((l) => l.id === picked.value) || null)
const title = computed(() => (picked.value === null ? '全部物品' : loc.value?.name || '未指定位置'))
const trail = computed(() => (loc.value ? loc.value.full_path.split(' / ').slice(0, -1).join(' / ') : ''))
watch(locations, () => { if (picked.value && !loc.value) picked.value = null })       // 刚被删掉
function pick(id) { picked.value = id; choosing.value = false; window.scrollTo({ top: 0 }) }

const below = computed(() => {
  const ids = new Set([picked.value])
  for (let grew = true; grew;) {
    grew = false
    for (const l of locations.value) if (ids.has(l.parent_id) && !ids.has(l.id)) { ids.add(l.id); grew = true }
  }
  return ids
})
const rows = computed(() => (hits.value || items.value).filter((i) =>
  picked.value === null || (picked.value === 0 ? !i.location_id : below.value.has(i.location_id))))

// 搜的也可能是个位置("药箱"): 服务端只比物品, 这里把名字对得上的位置一并列出来
const places = computed(() => (hits.value ? laidOut.value.filter((l) => l.id !== picked.value && l.name.includes(q.value.trim())).slice(0, 6) : []))
function openPlace(id) { q.value = ''; pick(id) }

const SORTS = [['place', '按位置'], ['recent', '最近改过的在前'], ['few', '数量少的在前']]
const sort = ref('place')
const byText = (a, b) => a.localeCompare(b, 'zh', { numeric: true })
const groups = computed(() => {
  if (hits.value) return [{ id: 'hits', items: rows.value }]
  if (sort.value === 'recent') return [{ id: 'recent', items: rows.value }]           // 服务端就是这个顺序
  if (sort.value === 'few') return [{ id: 'few', items: [...rows.value].sort((a, b) => a.quantity - b.quantity || byText(a.name, b.name)) }]
  const map = new Map()
  for (const i of rows.value) {
    const id = i.location_id || 0
    if (!map.has(id)) map.set(id, [])
    map.get(id).push(i)
  }
  return [...map].map(([id, list]) => ({
    id,
    path: id === picked.value ? '' : shortPath(list[0].location_path, locations.value, loc.value?.full_path),
    items: list.sort((a, b) => byText(a.name, b.name)),
  })).sort((a, b) => !a.id - !b.id || byText(a.path, b.path))            // 未指定位置的排最后
})
const about = (i) => [groups.value[0].path === undefined && (i.location_path || '未指定位置'), i.category, i.note].filter(Boolean).join(' · ')

// ---- 行尾的 − +: 连着点几下合成一条, 停手才记, 免得记录里是一串"取出 1 件" ----
const waiting = ref({}), sending = ref({})        // { 物品 id: 增减多少 }
const timers = new Map()
const qty = (i) => i.quantity + (waiting.value[i.id] || 0) + (sending.value[i.id] || 0)
const shift = (map, id, n) => { map.value = { ...map.value, [id]: (map.value[id] || 0) + n } }
function bump(i, n) {
  if (qty(i) + n < 0) return
  shift(waiting, i.id, n)
  clearTimeout(timers.get(i.id)?.timer)
  timers.set(i.id, { i, timer: setTimeout(() => record(i), 600) })
}
async function record(i) {
  clearTimeout(timers.get(i.id)?.timer)
  timers.delete(i.id)
  const n = waiting.value[i.id]
  if (!n) return
  shift(waiting, i.id, -n); shift(sending, i.id, n)
  const action = n < 0 ? 'take_out' : 'put_in', quantity = Math.abs(n)
  try {
    const tx = await api.recordTx(i.id, { item_id: i.id, action, quantity })
    notify(`${actionLabel(action)}「${i.name}」${quantity} 件`, { action: { label: '撤销', run: () => undo(tx.id) } })
  } catch (e) { fail('没记上', e) }
  await reload()
  shift(sending, i.id, -n)
}
async function undo(id) {
  try { await api.undoTx(id); notify('已撤销') } catch (e) { fail('撤销失败', e) }
  store.invalidate()
}
const flush = () => { for (const { i } of [...timers.values()]) record(i) }
onDeactivated(flush)
onBeforeUnmount(flush)

// ---- 新增、修改 ----
const editing = ref(null)                         // null | { item, counting } ; item 为空就是新增, counting 是直接改数量
function saved(item, again) { if (!again) editing.value = null; reload() }
function add() { editing.value = { item: null } }

// ---- 位置 ----
const placing = ref(false), placeForm = ref(null)
function closePlace() { if (!placeForm.value?.dirty || confirm('改动还没保存，要放弃吗？')) placing.value = false }
async function addPlace(parent) {
  const made = await edits.addUnder(parent)
  if (made) pick(made.id)
}
async function savePlace(changes) {
  const { name } = loc.value, ok = await edits.change(changes)
  if (ok) { placing.value = false; edits.undoable(`「${changes[0].name || name}」已保存`) }
  return ok
}
async function removePlace() {
  const up = loc.value.parent_id
  if (await edits.remove(loc.value.id)) { placing.value = false; picked.value = up ?? null }
}

const importing = ref(false)

// ---- 自动补全 ----
const enrich = ref(null), reviewing = ref(false)
function undone(n) { enrich.value.undone(n); reload() }
function openItem(id) {
  const item = items.value.find((i) => i.id === id)
  if (item) editing.value = { item }
}

// 从别的页面跳过来看某件物品或某个位置。一律重读: 记录页上那条可能是群机器人刚记的, 这里还不知道
watch(() => nav.target, async (t) => {
  if (!t || nav.tab !== 'items') return
  const { itemId, locationId } = takeTarget()
  try { [locations.value, items.value] = await store.loadAll(true) } catch { return }      // 读不到的话 load 会说
  q.value = ''
  if (locationId) pick(locationId)
  const item = items.value.find((i) => i.id === itemId)
  if (item) { picked.value = item.location_id ?? 0; editing.value = { item } }
  else if (itemId) notify('这件物品已经不在了')
}, { immediate: true })
</script>

<template>
  <div class="page">
    <aside class="card side">
      <header class="flex items-center gap-2 pl-4 pr-1 pt-1">
        <h2 class="flex-1 text-sm font-semibold text-slate-900">位置</h2>
        <button type="button" class="btn btn-ghost" @click="addPlace(null)"><Icon name="plus" />加房间</button>
      </header>
      <LocationTree class="p-2" :locations="laidOut" :selected-id="picked" :item-counts="counts" @select="pick" />
    </aside>

    <section class="min-w-0">
      <div class="bar">
        <label class="relative min-w-[8.5rem] flex-1">
          <Icon name="search" class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" :size="18" />
          <input v-model="q" type="search" class="input pl-10" :placeholder="loc ? `在${loc.name}里找` : '找物品'" aria-label="找物品" />
        </label>
        <button type="button" class="btn btn-primary" @click="add"><Icon name="plus" />新增物品</button>
        <MoreMenu>
          <button type="button" @click="importing = true"><Icon name="upload" />导入表格</button>
          <a :href="api.exportItemsUrl()" download><Icon name="download" />导出表格</a>
          <button type="button" @click="reviewing = true"><Icon name="spark" />看自动补了什么</button>
        </MoreMenu>
      </div>

      <header class="flex flex-wrap items-center gap-x-2 gap-y-1 pb-3 pt-2">
        <div class="min-w-0 flex-1">
          <h2 class="break-words text-lg font-semibold leading-7 text-slate-900 max-md:hidden">{{ title }}</h2>
          <button type="button" class="btn btn-ghost -ml-3 max-w-full !text-lg !font-semibold !text-slate-900 md:hidden" aria-haspopup="dialog" @click="choosing = true">
            <span class="truncate">{{ title }}</span><Icon name="down" :size="18" class="shrink-0" />
          </button>
          <p v-if="ready" class="hint"><template v-if="trail">{{ trail }} · </template>{{ hits ? `找到 ${rows.length} 种` : `${rows.length} 种` }}</p>
        </div>
        <template v-if="loc">
          <button type="button" class="btn btn-ghost" @click="placing = true"><Icon name="edit" />编辑位置</button>
          <button type="button" class="btn btn-ghost" @click="addPlace(loc)"><Icon name="plus" />{{ loc.kind === 'home' ? '加一个房间' : '里面加个位置' }}</button>
          <button type="button" class="btn btn-ghost" @click="go('space', { locationId: loc.id })"><Icon name="cube" />在空间里看</button>
        </template>
        <select v-if="!hits && rows.length > 1" v-model="sort" class="input !w-auto" aria-label="排列顺序">
          <option v-for="[id, text] in SORTS" :key="id" :value="id">{{ text }}</option>
        </select>
      </header>

      <EnrichLine ref="enrich" :refresh-key="refreshKey" :shown="ready && picked === null && !hits" @changed="reload" @review="reviewing = true" />

      <div v-if="places.length" class="flex flex-wrap items-center gap-2 pb-3">
        <button v-for="l in places" :key="l.id" type="button" class="btn btn-secondary max-w-full" @click="openPlace(l.id)">
          <Icon :name="l.shape || l.kind" :size="18" class="shrink-0 text-slate-500" /><span class="truncate">看{{ l.name }}里的 {{ counts[l.id] || 0 }} 种</span>
        </button>
      </div>

      <div v-if="!ready && failed" class="card flex flex-col items-center gap-3 px-6 py-14 text-center" role="alert">
        <Icon name="alert" :size="28" class="text-red-700" />
        <p class="max-w-sm break-words text-sm text-slate-700">读取失败：{{ failed }}</p>
        <button type="button" class="btn btn-secondary" @click="load">再试一次</button>
      </div>
      <div v-else-if="!ready" class="card space-y-3 p-4" aria-label="正在加载"><div v-for="n in 7" :key="n" class="skeleton h-9"></div></div>

      <div v-else-if="rows.length" class="card overflow-hidden">
        <section v-for="g in groups" :key="g.id" class="group">
          <button v-if="g.path" type="button" class="group-head" @click="pick(g.id)">{{ g.path }}</button>
          <div v-for="i in g.items" :key="i.id" class="row">
            <button type="button" class="open" @click="editing = { item: i }">
              <span class="break-words text-slate-900">{{ i.name }}</span>
              <span v-if="i.aliases" class="ml-2 text-[13px] text-slate-500">{{ i.aliases }}</span>
              <span v-if="about(i)" class="block text-[13px] leading-5 text-slate-500">{{ about(i) }}</span>
            </button>
            <button type="button" class="btn btn-ghost btn-icon" :disabled="!qty(i)" :aria-label="`取出一件${i.name}`" @click="bump(i, -1)"><Icon name="minus" :size="18" /></button>
            <button type="button" :class="['count', qty(i) ? 'text-base text-slate-900' : 'text-[13px] text-amber-800']" title="直接改数量" @click="editing = { item: i, counting: true }"><span aria-live="polite">{{ qty(i) || '用完了' }}</span></button>
            <button type="button" class="btn btn-ghost btn-icon" :aria-label="`放入一件${i.name}`" @click="bump(i, 1)"><Icon name="plus" :size="18" /></button>
          </div>
        </section>
      </div>

      <div v-else class="card flex flex-col items-center gap-3 px-6 py-14 text-center">
        <Icon :name="hits ? 'search' : 'items'" :size="28" class="text-slate-400" />
        <template v-if="hits">
          <p class="max-w-sm text-sm text-slate-600">{{ picked === null ? '' : `${title}里` }}没有叫「{{ q.trim() }}」的东西。</p>
          <button v-if="picked !== null" type="button" class="btn btn-secondary" @click="picked = null">在全部物品里找</button>
          <button v-else type="button" class="btn btn-secondary" @click="q = ''">看全部物品</button>
        </template>
        <template v-else>
          <p class="max-w-sm text-sm text-slate-600">{{ picked === null ? '还没有登记物品。可以一件件添加，也可以把整理好的表格导进来，或者到语音页说“把剪刀放进客厅抽屉”。' : `${title}里还没有东西。` }}</p>
          <div class="flex flex-wrap justify-center gap-2">
            <button type="button" class="btn btn-secondary" @click="add"><Icon name="plus" />新增物品</button>
            <button v-if="picked === null" type="button" class="btn btn-ghost" @click="importing = true"><Icon name="upload" />导入表格</button>
          </div>
        </template>
      </div>
    </section>

    <EnrichLog v-if="reviewing" :refresh-key="refreshKey" @close="reviewing = false" @open="openItem" @undone="undone" />

    <ItemEditor v-if="editing" :item="editing.item" :items="items" :locations="locations" :location-id="picked || null" :counting="editing.counting"
                @close="editing = null" @saved="saved" @removed="saved" />

    <Sheet v-if="choosing" title="看哪里的东西" @close="choosing = false">
      <LocationTree class="-mx-2" :locations="laidOut" :selected-id="picked" :item-counts="counts" @select="pick" />
      <template #actions><button type="button" class="btn btn-secondary" @click="addPlace(null)"><Icon name="plus" />加房间</button></template>
    </Sheet>

    <Sheet v-if="placing && loc" title="编辑位置" :note="loc.full_path" @close="closePlace">
      <LocationForm ref="placeForm" :key="loc.id" :loc="loc" :locations="locations" :save="savePlace" @remove="removePlace" />
    </Sheet>

    <ImportSheet v-if="importing" :locations="locations" @close="importing = false" @done="reload" />
  </div>
</template>

<style scoped>
.page { @apply grid gap-4; }
.side { @apply hidden; }
@media (min-width: 768px) {
  .page { grid-template-columns: 236px minmax(0, 1fr); }
  .side { @apply sticky block self-start overflow-y-auto overscroll-contain; top: calc(var(--bar) + 1rem); max-height: var(--page); }
}
@media (min-width: 1024px) { .page { grid-template-columns: 284px minmax(0, 1fr); } }
/* 搜索和新增一直够得着: 粘在顶栏下面, 底色盖住滚过去的行 */
.bar { @apply sticky z-10 -mx-1 flex items-center gap-2 bg-slate-100 px-1 pb-2 pt-3 sm:pt-4 -mt-3 sm:-mt-4; top: var(--bar); }
.group + .group { @apply border-t border-slate-200; }
.group-head { @apply block w-full px-4 pb-0.5 pt-3 text-left text-[13px] font-medium text-slate-500 transition-colors duration-150 hover:text-slate-900; }
.row { @apply flex items-center pr-1.5; }
.row + .row { @apply border-t border-slate-100; }
.count { @apply w-12 self-stretch text-center transition-colors duration-150 hover:bg-slate-50 active:bg-slate-100; }
.open { @apply min-w-0 flex-1 self-stretch py-2 pl-4 pr-2 text-left text-[15px] leading-6 transition-colors duration-150 hover:bg-slate-50 active:bg-slate-100; min-height: calc(var(--tap) + 8px); }
</style>
