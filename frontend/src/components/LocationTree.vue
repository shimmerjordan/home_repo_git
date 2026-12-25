<script setup>
import { computed, nextTick, ref, watch } from 'vue'
import Icon from './Icon.vue'

const props = defineProps({
  locations: { type: Array, default: () => [] },
  selectedId: { type: Number, default: null },            // null = 全部, 0 = 未指定位置
  itemCounts: { type: Object, default: () => ({}) },      // 含下级; 0 号是未指定位置的
  extras: { type: Boolean, default: true },               // 顶上要不要"全部物品 / 未指定位置"
})
const emit = defineEmits(['select'])

const kids = computed(() => {
  const ids = new Set(props.locations.map((l) => l.id)), map = new Map()
  for (const l of props.locations) {
    const p = ids.has(l.parent_id) ? l.parent_id : 0
    if (!map.has(p)) map.set(p, [])
    map.get(p).push(l)
  }
  for (const list of map.values()) list.sort((a, b) => a.name.localeCompare(b.name, 'zh', { numeric: true }))
  return map
})
// 默认展开到家具这一级; 选中的位置一定看得见。flipped 记用户手动开合过的。
const flipped = ref(new Map())
const trail = computed(() => {
  const byId = new Map(props.locations.map((l) => [l.id, l])), set = new Set()
  for (let l = byId.get(byId.get(props.selectedId)?.parent_id); l && !set.has(l.id); l = byId.get(l.parent_id)) set.add(l.id)
  return set
})
const isOpen = (l) => flipped.value.get(l.id) ?? (l.kind === 'home' || l.kind === 'room' || trail.value.has(l.id))
function toggle(l) { flipped.value = new Map(flipped.value).set(l.id, !isOpen(l)) }

const rows = computed(() => {
  const out = []
  const walk = (id, depth) => {
    for (const l of kids.value.get(id) || []) {
      const branch = kids.value.has(l.id), open = branch && isOpen(l)
      out.push({ l, depth, branch, open })
      if (open) walk(l.id, depth + 1)
    }
  }
  walk(0, 0)
  return out
})
// 从别处选中的位置可能在滚动区外面
const root = ref(null)
watch(() => props.selectedId, () => nextTick(() => root.value?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' })), { flush: 'post' })
const count = (id) => props.itemCounts[id] || 0
const total = computed(() => (kids.value.get(0) || []).reduce((n, l) => n + count(l.id), count(0)))
</script>

<template>
  <nav ref="root" aria-label="位置">
    <template v-if="extras">
      <button class="row pl-3" :aria-current="selectedId === null" @click="emit('select', null)">
        <Icon name="items" :size="18" /><span class="name">全部物品</span><span class="num">{{ total }}</span>
      </button>
      <button v-if="count(0)" class="row pl-3" :aria-current="selectedId === 0" @click="emit('select', 0)">
        <Icon name="alert" :size="18" /><span class="name">未指定位置</span><span class="num">{{ count(0) }}</span>
      </button>
    </template>
    <div v-for="{ l, depth, branch, open } in rows" :key="l.id" class="flex" :style="{ paddingLeft: depth * 16 + 'px' }">
      <button v-if="branch" class="fold" :aria-expanded="open" :aria-label="(open ? '收起' : '展开') + l.name" @click="toggle(l)">
        <Icon name="right" :size="16" :class="['transition-transform', open && 'rotate-90']" />
      </button>
      <span v-else class="w-7 shrink-0"></span>
      <button class="row min-w-0 flex-1 pl-1.5" :aria-current="selectedId === l.id" @click="emit('select', l.id)">
        <Icon :name="l.shape || l.kind" :size="18" /><span class="name">{{ l.name }}</span><span v-if="count(l.id)" class="num">{{ count(l.id) }}</span>
      </button>
    </div>
  </nav>
</template>

<style scoped>
.row { @apply flex w-full items-center gap-2 rounded-lg pr-3 text-left text-sm text-slate-700 transition-colors hover:bg-slate-100; min-height: var(--tap); }
.row[aria-current='true'] { @apply bg-indigo-50 font-medium text-indigo-700; }
.row :deep(svg) { @apply shrink-0 text-slate-500; }
.row[aria-current='true'] :deep(svg) { @apply text-indigo-600; }
.fold { @apply grid w-7 shrink-0 place-items-center rounded-lg text-slate-500 hover:bg-slate-100; }
.name { @apply min-w-0 flex-1 truncate; }
.num { @apply text-xs tabular-nums text-slate-500; }
</style>
