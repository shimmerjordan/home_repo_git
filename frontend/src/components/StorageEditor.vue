<script setup>
// 柜子里面怎么分: 一张正面图。点一层, 改它多高、隔成几格、装什么门面; 拖层板直接挪。
import { computed, ref, watch } from 'vue'
import { FRONTS, MAX_COLS, MAX_TIERS } from '../composables/sceneLayout'
import { MIN_TIER, dropTier, evenly, moveBoard, setCount, setHeight, splitTier } from '../composables/tiers'
import Icon from './Icon.vue'

const props = defineProps({
  tiers: { type: Array, required: true },               // 自下而上 [{ h: 米, cols, front }]
  width: { type: Number, required: true },              // 柜子多宽 (米): 决定图的比例和最多隔几格
})
// (tiers, { step, level }) step: 连着的同一种小改动合成一步撤销; level: 原来第几层的东西现在算第几层
const emit = defineEmits(['change'])

const draft = ref(null)                                 // 正拖着层板时的样子
const list = computed(() => draft.value || props.tiers)
const total = computed(() => list.value.reduce((n, t) => n + t.h, 0))
const at = ref(0)                                       // 选中第几层 (从 0 起)
watch(() => props.tiers.length, (n) => { at.value = Math.min(at.value, n - 1) })
const now = computed(() => list.value[Math.min(at.value, list.value.length - 1)])
const most = computed(() => Math.max(1, Math.min(MAX_COLS, Math.floor(props.width / 0.12))))
const even = computed(() => list.value.every((t) => Math.abs(t.h - total.value / list.value.length) < 0.002))
const cm = (m) => Math.round(m * 1000) / 10
const floors = computed(() => { let y = 0; return list.value.map((t) => (y += t.h)) })        // 每层的顶离柜底多高
const leaves = (t) => (t.front === 'open' || t.front === 'drawer' || props.width / t.cols <= 0.62 ? 1 : 2)

const put = (tiers, more) => emit('change', tiers, more)
const patch = (key, value, step = '') => put(props.tiers.map((t, k) => (k === at.value ? { ...t, [key]: value } : t)), { step })
function count(n) { put(setCount(props.tiers, n), { step: 'count' }); at.value = n - 1 }
function height(ev) {
  const h = parseFloat(ev.target.value) / 100
  if (h > 0) put(setHeight(props.tiers, at.value, h), { step: 'height' })
  ev.target.value = cm(now.value.h)
}
function split() { const { tiers, level } = splitTier(props.tiers, at.value); put(tiers, { level }) }
function drop() { const { tiers, level } = dropTier(props.tiers, at.value); put(tiers, { level }); at.value = Math.max(0, at.value - 1) }

// ---- 拖层板 ----
const box = ref(null)
function grab(i, ev) {
  if (ev.button > 0) return
  ev.preventDefault()
  const el = ev.currentTarget, r = box.value.getBoundingClientRect(), from = props.tiers, high = (e) => (r.bottom - e.clientY) / r.height * total.value
  const off = high(ev) - floors.value[i]
  el.setPointerCapture(ev.pointerId)
  const move = (e) => { draft.value = moveBoard(from, i, Math.round((high(e) - off) * 100) / 100) }
  const done = (e) => {
    el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', done); el.removeEventListener('pointercancel', done)
    if (draft.value && e.type === 'pointerup') put(draft.value, { step: '' })
    draft.value = null
  }
  el.addEventListener('pointermove', move); el.addEventListener('pointerup', done); el.addEventListener('pointercancel', done)
}
function nudge(i, ev) {
  const by = { ArrowUp: 0.01, ArrowDown: -0.01 }[ev.key]
  if (!by) return
  ev.preventDefault()
  put(moveBoard(props.tiers, i, floors.value[i] + by), { step: `board${i}` })
}
</script>

<template>
  <div class="space-y-3">
    <div ref="box" class="case" :style="{ width: `min(100%, ${Math.round(230 * width / total)}px)`, aspectRatio: `${width} / ${total}`, minHeight: `${list.length * 28}px` }">
      <button v-for="(t, i) in list" :key="i" type="button" :class="['tier', t.front]" :style="{ flexGrow: t.h }" :aria-pressed="i === at"
              :aria-label="`第 ${i + 1} 层，高 ${cm(t.h)} 厘米，${FRONTS[t.front]}${t.cols > 1 ? `，隔成 ${t.cols} 格` : ''}`" @click="at = i">
        <span v-for="c in t.cols" :key="c" class="cell"><i v-for="n in leaves(t)" :key="n" :class="{ flip: leaves(t) > 1 ? n === 2 : c % 2 === 0 }"></i></span>
        <b>{{ cm(t.h) }}</b>
      </button>
      <span v-for="i in list.length - 1" :key="i" class="board" role="slider" tabindex="0" :style="{ bottom: `${floors[i - 1] / total * 100}%` }"
            aria-orientation="vertical" :aria-label="`第 ${i} 层和第 ${i + 1} 层之间的层板`" :aria-valuenow="cm(floors[i - 1])" :aria-valuemin="0" :aria-valuemax="cm(total)"
            :aria-valuetext="`离柜底 ${cm(floors[i - 1])} 厘米`" @pointerdown="grab(i - 1, $event)" @keydown="nudge(i - 1, $event)"></span>
    </div>

    <div class="flex items-center gap-2">
      <div class="step" role="group" aria-label="层数">
        <button type="button" aria-label="减一层" :disabled="list.length < 2" @click="count(list.length - 1)"><Icon name="minus" :size="18" /></button>
        <output aria-live="polite">{{ list.length }} 层</output>
        <button type="button" aria-label="加一层" :disabled="list.length >= MAX_TIERS || total / (list.length + 1) < MIN_TIER" @click="count(list.length + 1)"><Icon name="plus" :size="18" /></button>
      </div>
      <button v-if="list.length > 1" type="button" class="btn btn-ghost ml-auto" :disabled="even" @click="put(evenly(tiers))">平均分</button>
    </div>

    <div class="space-y-2.5 border-t border-slate-200 pt-3" role="group" :aria-label="`第 ${at + 1} 层`">
      <div class="flex items-center gap-2 text-sm">
        <span class="shrink-0 font-medium text-slate-900">第 {{ at + 1 }} 层</span>
        <label v-if="list.length > 1" class="relative ml-auto block w-[96px]">
          <span class="pointer-events-none absolute inset-y-0 left-3 flex items-center text-slate-500">高</span>
          <input class="input pl-8 tabular-nums" type="number" inputmode="decimal" min="5" step="any" :value="cm(now.h)" @change.stop="height" @keydown.enter.prevent="$event.target.blur()" />
        </label>
        <div :class="['step', list.length < 2 && 'ml-auto']" role="group" aria-label="竖着隔成几格">
          <button type="button" aria-label="少隔一格" :disabled="now.cols < 2" @click="patch('cols', now.cols - 1, 'cols')"><Icon name="minus" :size="18" /></button>
          <output aria-live="polite">{{ now.cols }} 格</output>
          <button type="button" aria-label="多隔一格" :disabled="now.cols >= most" @click="patch('cols', now.cols + 1, 'cols')"><Icon name="plus" :size="18" /></button>
        </div>
      </div>
      <div class="seg !flex" role="group" aria-label="门面">
        <button v-for="(label, key) in FRONTS" :key="key" type="button" class="flex-1 !px-1" :aria-pressed="now.front === key" @click="patch('front', key)">{{ label }}</button>
      </div>
      <div class="flex flex-wrap gap-x-4 gap-y-1 text-sm">
        <button type="button" class="link py-1 disabled:pointer-events-none disabled:opacity-45" :disabled="list.length >= MAX_TIERS || now.h < MIN_TIER * 2" @click="split">上下分成两层</button>
        <button type="button" class="link py-1 disabled:pointer-events-none disabled:opacity-45" :disabled="list.length < 2" @click="drop">删掉这一层</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.case { @apply relative mx-auto flex flex-col-reverse rounded-md border-2 border-slate-600 bg-slate-600; }
.tier { @apply relative flex min-h-0 basis-0 items-stretch bg-white text-slate-900 transition-colors duration-150; }
.tier + .tier { box-shadow: inset 0 -2px 0 theme('colors.slate.600'); }
.tier:hover { @apply bg-slate-50; }
.tier.open { background: theme('colors.slate.200'); }
.tier.glass { background: linear-gradient(115deg, transparent 34%, #fff 34.5% 42%, transparent 42.5% 47%, #fff 47.5% 50%, transparent 50.5%) theme('colors.slate.100'); }
.tier[aria-pressed='true'] { @apply z-[1] outline outline-2 -outline-offset-1 outline-indigo-600; }
.tier[aria-pressed='true'].door, .tier[aria-pressed='true'].drawer { @apply bg-indigo-50; }
.tier > b { @apply pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded bg-white/90 px-1.5 text-xs font-medium leading-5 tabular-nums; }
.cell { @apply relative flex flex-1; }
.cell + .cell { @apply border-l-2 border-slate-600; }
/* 门: 一扇一根竖拉手; 抽屉: 上沿一根横拉手 */
.cell > i { @apply relative flex-1; }
.cell > i + i { @apply border-l border-slate-400; }
.door i::after, .glass i::after { content: ''; position: absolute; right: 5px; top: 50%; width: 2px; height: min(16px, 60%); transform: translateY(-50%); background: theme('colors.slate.500'); }
.door i.flip::after, .glass i.flip::after { right: auto; left: 5px; }
.drawer i::after { content: ''; position: absolute; left: 50%; top: 5px; width: min(22px, 50%); height: 2px; transform: translateX(-50%); background: theme('colors.slate.500'); }
/* 层板: 看着是一条线, 上下各多出一截好按 */
.board { @apply absolute inset-x-0 z-[2] cursor-ns-resize touch-none; height: 22px; margin-bottom: -12px; }
.board::after { content: ''; position: absolute; left: 50%; top: 50%; width: 26px; height: 6px; transform: translate(-50%, -50%); border-radius: 3px; background: #fff; box-shadow: 0 0 0 1.5px theme('colors.slate.600'); opacity: 0; transition: opacity .15s; }
.case:hover .board::after, .board:focus-visible::after, .board:active::after { opacity: 1; }
@media (pointer: coarse) { .board::after { opacity: 1; } }
.step { @apply inline-flex items-center rounded-lg border border-slate-300 bg-white; }
.step > button { @apply grid place-items-center rounded-lg text-slate-700 transition-colors duration-150 hover:bg-slate-100 active:bg-slate-200 disabled:pointer-events-none disabled:opacity-40; width: var(--tap); min-height: calc(var(--tap) - 2px); }
.step > output { @apply min-w-[40px] text-center text-sm tabular-nums text-slate-900; }
</style>
