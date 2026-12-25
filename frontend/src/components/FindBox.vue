<script setup>
// 空间页的搜索框: 物品和位置一起找, 点一条就带过去。
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import Icon from './Icon.vue'

const props = defineProps({
  items: { type: Array, default: () => [] },
  locations: { type: Array, default: () => [] },
})
const emit = defineEmits(['pick'])          // ('item' | 'location', id)

const q = ref('')
const open = ref(false)
const root = ref(null)
const groups = computed(() => {
  const k = q.value.trim().toLowerCase()
  if (!k) return []
  const has = (...fields) => fields.some((s) => (s || '').toLowerCase().includes(k))
  return [
    ['item', '物品', props.items.filter((i) => has(i.name, i.aliases, i.category)).slice(0, 12)
      .map((i) => ({ id: i.id, name: i.name, note: (i.quantity ? '' : '已用完 · ') + (i.location_path || '未指定位置') }))],
    ['location', '位置', props.locations.filter((l) => has(l.name)).slice(0, 8).map((l) => ({ id: l.id, name: l.name, note: l.full_path }))],
  ].filter((g) => g[2].length)
})

function pick(kind, id) { q.value = ''; open.value = false; emit('pick', kind, id) }
function first() { const g = groups.value[0]; if (g) pick(g[0], g[2][0].id) }
const outside = (e) => { if (!root.value?.contains(e.target)) open.value = false }
onMounted(() => document.addEventListener('pointerdown', outside, true))
onBeforeUnmount(() => document.removeEventListener('pointerdown', outside, true))
</script>

<template>
  <div ref="root" class="relative">
    <Icon name="search" :size="18" class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
    <input v-model="q" type="search" class="input !pl-10" placeholder="找物品或位置" aria-label="找物品或位置"
           @focus="open = true" @input="open = true" @keydown.enter="first" @keydown.esc="q = ''" />
    <div v-if="open && q.trim()" class="absolute inset-x-0 top-full z-20 mt-1 max-h-[60vh] overflow-y-auto rounded-xl border border-slate-200 bg-white p-1 shadow-lg">
      <p v-if="!groups.length" class="px-3 py-4 text-sm text-slate-600">没有叫「{{ q.trim() }}」的物品或位置</p>
      <template v-for="[kind, title, rows] in groups" :key="kind">
        <p class="px-3 pb-1 pt-2 text-xs font-medium text-slate-500">{{ title }}</p>
        <button v-for="r in rows" :key="r.id" type="button" class="w-full rounded-lg px-3 py-2 text-left hover:bg-slate-100 active:bg-slate-200" @click="pick(kind, r.id)">
          <span class="block text-sm text-slate-900">{{ r.name }}</span>
          <span class="block truncate text-xs text-slate-500">{{ r.note }}</span>
        </button>
      </template>
    </div>
  </div>
</template>
