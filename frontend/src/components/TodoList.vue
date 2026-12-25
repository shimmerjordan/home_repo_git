<script setup>
// 待处理: 取出来还没放回去的, 和已经用完该补的。没有就不出现。
import { computed, ref, watch } from 'vue'
import { api } from '../api'
import { shortPath } from '../composables/places'
import { useInventoryStore } from '../composables/useInventoryStore'
import { usePausablePoll } from '../composables/usePausablePoll'
import { fail, notify } from '../composables/useToast'
import MoreMenu from './MoreMenu.vue'

const FEW = 5
const props = defineProps({
  locations: { type: Array, default: () => [] },
  refreshKey: { type: [String, Number], default: 0 },
})
defineEmits(['locate'])          // 点了一行, 想看看在哪
const { invalidate } = useInventoryStore()

const rows = ref([])
const all = ref(false)
const busy = ref(0)
const shown = computed(() => (all.value || rows.value.length <= FEW + 1 ? rows.value : rows.value.slice(0, FEW)))

async function load() {
  try {
    const [out, gone] = await Promise.all([api.pendingReturns(), api.depletedItems()])
    const waiting = new Set(out.map((o) => o.item_id))
    rows.value = [
      ...out.map((o) => ({ id: o.item_id, name: o.item_name, away: o.pending_quantity, since: o.last_take_at, placeId: o.return_location_id, place: o.return_location_path })),
      ...gone.filter((i) => !waiting.has(i.id)).map((i) => ({ id: i.id, name: i.name, away: 0, placeId: i.location_id, place: i.location_path })),
    ]
  } catch {}                     // 定时在刷, 断网那一下不用打扰
}
load()
usePausablePoll(load, 30_000)
watch(() => props.refreshKey, () => load())

const relative = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' })
function ago(at) {
  const minutes = Math.round((new Date(at) - Date.now()) / 60_000)
  if (minutes > -60) return relative.format(minutes, 'minute')
  return minutes > -1440 ? relative.format(Math.round(minutes / 60), 'hour') : relative.format(Math.round(minutes / 1440), 'day')
}
const about = (r) => {
  const place = r.placeId ? shortPath(r.place, props.locations) : ''
  if (r.away) return [`${ago(r.since)}取出 ${r.away} 件`, place && `原来在 ${place}`].filter(Boolean).join(' · ')
  return ['已用完', place && `原来在 ${place}`].filter(Boolean).join(' · ')
}

async function record(r, text, place, ...steps) {
  busy.value = r.id
  const done = []
  try {
    for (const [action, quantity, note] of steps) done.unshift(await api.recordTx(r.id, { item_id: r.id, action, quantity, note, location_id: place ?? null }))
    notify(text, { action: { label: '撤销', run: () => undo(done) } })
  } catch (e) {
    for (const tx of done) await api.undoTx(tx.id).catch(() => {})       // 做了一半的退回去
    fail('没记上', e)
  } finally { busy.value = 0; invalidate() }
}
async function undo(done) {
  try { for (const tx of done) await api.undoTx(tx.id); notify('已撤销') } catch (e) { fail('撤销失败', e) }
  invalidate()
}
const putBack = (r) => record(r, `已放回「${r.name}」${r.away} 件`, r.placeId, ['put_in', r.away, '手动标记已归位'])
// 取出时库存已经减过了, 直接记"用完"会再减一次, 所以先放回再用完。不带位置: 剩下的可能已经挪了地方。
const usedUp = (r) => record(r, `「${r.name}」${r.away} 件记为用完`, null, ['put_in', r.away, '手动标记用完'], ['consume', r.away, '手动标记用完'])
function restock(r) {
  const n = Number.parseInt(prompt(`「${r.name}」补了几件？`, '1'), 10)
  if (n > 0) record(r, `「${r.name}」补了 ${n} 件`, r.placeId, ['put_in', n, '手动补充'])
}
async function remove(r) {
  if (!confirm(`删除「${r.name}」？这件物品和它的取放记录都会消失。`)) return
  try { await api.deleteItem(r.id); notify(`已删除「${r.name}」`) } catch (e) { fail('删除失败', e) }
  invalidate()
}
</script>

<template>
  <section v-if="rows.length" class="card p-2">
    <h2 class="px-2 pb-1 pt-2 text-base font-semibold text-slate-900">待处理<span class="ml-1.5 text-sm font-normal text-slate-500">{{ rows.length }}</span></h2>
    <ul>
      <li v-for="r in shown" :key="r.id" class="flex items-center gap-1">
        <button type="button" class="min-w-0 flex-1 rounded-lg px-2 py-2 text-left transition-colors duration-150 hover:bg-slate-100 active:bg-slate-200" @click="$emit('locate', r)">
          <span class="block break-words text-sm font-medium text-slate-900">{{ r.name }}</span>
          <span class="hint block">{{ about(r) }}</span>
        </button>
        <button type="button" class="btn btn-secondary flex-none" :disabled="busy === r.id" @click="r.away ? putBack(r) : restock(r)">{{ r.away ? '放回' : '补货' }}</button>
        <MoreMenu :label="`${r.name}的更多操作`">
          <button v-if="r.away" type="button" @click="usedUp(r)">用完了，不放回</button>
          <button v-else type="button" class="!text-red-700" @click="remove(r)">不再需要，删除</button>
        </MoreMenu>
      </li>
    </ul>
    <button v-if="shown.length < rows.length" type="button" class="btn btn-ghost w-full" @click="all = true">还有 {{ rows.length - shown.length }} 件</button>
  </section>
</template>
