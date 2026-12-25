<script setup>
// 自动补过什么: 一批一批往回列, 撤销一件或者整批, 点名字去改。
import { computed, ref, watch } from 'vue'
import { api } from '../api'
import { fail, notify, reason } from '../composables/useToast'
import { clock, day } from '../composables/when'
import Icon from './Icon.vue'
import Sheet from './Sheet.vue'

const props = defineProps({ refreshKey: { type: Number, default: 0 } })
const emit = defineEmits(['close', 'open', 'undone'])

const LABEL = { category: '分类', aliases: '别名', tags: '标签' }
const STATE = { undone: '已撤销', changed: '后来改过', gone: '已经删掉' }
const PAGE = 200, ALL = 1000           // 服务端一次最多给 1000 条

const rows = ref(null), limit = ref(PAGE), error = ref(''), busy = ref('')
async function load() {
  error.value = ''
  try { rows.value = await api.enrichHistory(limit.value) } catch (e) { error.value = reason(e) }
}
load()
watch(() => props.refreshKey, load)    // 撤销、改名、后台又补了几件, 都会走到这里

// 一件件登记的时候每件自成一批, 同一天里挨着的并成一段, 免得每件上面都顶着个时间
const groups = computed(() => {
  const batches = []
  for (const r of rows.value) {
    const last = batches[batches.length - 1]
    if (last?.batch === r.batch) last.rows.push(r)
    else batches.push({ batch: r.batch, day: day(r.at), rows: [r] })
  }
  const out = []
  for (const b of batches) {
    const last = out[out.length - 1], single = b.rows.length === 1
    if (single && last?.single && last.day === b.day) last.rows.push(...b.rows)
    else out.push({ ...b, single })
  }
  return out.map((g) => ({ ...g, title: g.single && g.rows.length > 1 ? g.day : `${g.day} ${clock(g.rows[0].at)}`, left: g.rows.filter((r) => r.state === 'on').length }))
})

async function undo(batch, row, n) {
  if (!row && !confirm(`撤销这一批，共 ${n} 种？\n填上的分类、别名和标签会清空，以后也不会再自动补回来。`)) return
  busy.value = batch
  try {
    const { undone, kept } = await api.enrichUndo(batch, row?.item_id)
    const names = `${kept.slice(0, 3).map((k) => `「${k}」`).join('')}${kept.length > 3 ? `等 ${kept.length} 种` : ''}`
    notify((row ? `「${row.name}」补上的已清空` : `撤销了 ${undone} 种`) + (kept.length ? `，${names}后来改过的没有动` : ''))
    emit('undone', undone)
  } catch (e) { fail('撤销失败', e) } finally { busy.value = '' }
}
</script>

<template>
  <Sheet title="自动补过的" note="只填空着的格子。补错了就撤销，或者点名字去改。" @close="emit('close')">
    <div v-if="!rows && error" class="flex flex-col items-center gap-3 py-10 text-center" role="alert">
      <Icon name="alert" :size="28" class="text-red-700" />
      <p class="break-words text-sm text-slate-700">读取失败：{{ error }}</p>
      <button type="button" class="btn btn-secondary" @click="load">再试一次</button>
    </div>
    <div v-else-if="!rows" class="space-y-3" aria-label="正在加载"><div v-for="n in 6" :key="n" class="skeleton h-9" /></div>
    <p v-else-if="!rows.length" class="py-10 text-center text-sm text-slate-600">还没有自动补过东西。</p>

    <template v-else>
      <section v-for="g in groups" :key="g.batch" class="group">
        <header>
          <h3 class="flex-1 text-[13px] font-medium text-slate-600">{{ g.title }}，{{ g.rows.length }} 种</h3>
          <button v-if="!g.single && g.left" type="button" class="btn btn-ghost -mr-3.5" :disabled="!!busy" @click="undo(g.batch, null, g.left)">{{ busy === g.batch ? '正在撤销…' : '整批撤销' }}</button>
        </header>
        <ul class="divide-y divide-slate-100 border-t border-slate-200">
          <li v-for="r in g.rows" :key="r.batch + r.item_id" class="flex items-center gap-2">
            <button type="button" class="thing" :disabled="r.state === 'gone'" @click="emit('open', r.item_id)">
              <span class="block text-[15px] leading-6 text-slate-900">{{ r.name }}</span>
              <span :class="['block text-[13px] leading-5 text-slate-600', r.state === 'undone' && 'line-through']">
                <template v-for="(v, k, i) in r.filled" :key="k">{{ i ? ' · ' : '' }}{{ LABEL[k] }} {{ v }}</template>
              </span>
            </button>
            <button v-if="r.state === 'on'" type="button" class="btn btn-ghost -mr-3.5" :disabled="!!busy" :aria-label="`撤销${r.name}`" @click="undo(r.batch, r)">撤销</button>
            <span v-else class="flex-none text-[13px] text-slate-500">{{ STATE[r.state] }}</span>
          </li>
        </ul>
      </section>
      <button v-if="rows.length >= limit && limit < ALL" type="button" class="btn btn-secondary mt-4 w-full" @click="limit = ALL; load()">再往前看</button>
    </template>
  </Sheet>
</template>

<style scoped>
.group + .group { @apply mt-5; }
.group > header { @apply flex items-center gap-2; min-height: var(--tap); }
.thing { @apply min-w-0 flex-1 py-2.5 text-left; overflow-wrap: anywhere; }
</style>
