<script setup>
// 家具目录: 点一下就自动找地方放好, 也可以拖到画面里想放的位置。
// 窄屏上停在画面下方, 排成一条左右翻的 (strip), 往上一拖就进了画面; 宽屏在右侧, 上下翻, 往旁边拖。
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { CATALOG, holds } from '../composables/furnishing'
import Icon from './Icon.vue'

const props = defineProps({
  rooms: { type: Array, required: true },
  host: { type: Object, default: null },                 // 刚才选中的那件家具: 小件可以直接放进去
  strip: Boolean,
  busy: Boolean,                                         // 前一件还没存完
})
const room = defineModel('room', { type: Number, default: null })
// 两个都带着 (哪一样, 放在哪个位置里)。carry 之后由外面接着跟手
const emit = defineEmits(['add', 'carry', 'add-room', 'close'])

const HOLD_MS = 280
const FOLDER = `${import.meta.env.BASE_URL}furniture/`
const at = ref(0)
const list = ref(null)
const into = ref(true)
const host = computed(() => (props.host && ['box', 'plant'].some((k) => holds(props.host, k)) ? props.host : null))
const placeOf = (entry) => (into.value && host.value && holds(host.value, entry.kind) ? host.value.id : room.value)
const cm = (m) => Math.round(m * 100)
const sizeOf = ({ geometry: g }) => `${cm(g.w)}×${cm(g.d)}×${cm(g.h)}`

function show(i) { at.value = i; list.value?.scrollTo({ top: 0, left: 0 }) }

// ---- 点还是拖 ----
let press = null, carried = false                        // carried: 这一下已经拖出去了, 后面跟来的 click 不算
function down(entry, ev) {
  carried = false
  if (ev.button > 0 || !ev.isPrimary || props.busy) return
  press = { entry, ev, touch: ev.pointerType !== 'mouse' }
  if (press.touch) press.timer = setTimeout(() => begin(ev), HOLD_MS)
  window.addEventListener('pointermove', moved)
  window.addEventListener('pointerup', letGo)
  window.addEventListener('pointercancel', letGo)
}
function moved(ev) {
  if (ev.pointerId !== press.ev.pointerId) return
  const dx = Math.abs(ev.clientX - press.ev.clientX), dy = Math.abs(ev.clientY - press.ev.clientY)
  if (!press.touch) { if (Math.hypot(dx, dy) > 6) begin(ev) } else {
    // 手指: 顺着目录翻的方向是翻页, 横过来才是往外拿
    const [out, along] = props.strip ? [dy, dx] : [dx, dy]
    if (out > 10 && out > along) begin(ev); else if (along > 10) letGo()
  }
}
function begin(ev) {
  const { entry } = press
  letGo()
  carried = true
  emit('carry', entry, placeOf(entry), ev)
}
function letGo() {
  clearTimeout(press?.timer)
  press = null
  window.removeEventListener('pointermove', moved)
  window.removeEventListener('pointerup', letGo)
  window.removeEventListener('pointercancel', letGo)
}
function tap(entry) { if (!carried && !props.busy) emit('add', entry, placeOf(entry)) }
// 拿起来以后别再让页面跟着手指滚。iOS 只认触摸开始之前就挂好的监听
onMounted(() => {
  list.value.addEventListener('touchstart', () => { carried = false }, { passive: true })
  list.value.addEventListener('touchmove', (ev) => { if (carried && ev.cancelable) ev.preventDefault() }, { passive: false })
})
onBeforeUnmount(letGo)
</script>

<template>
  <section :class="['picker', strip && 'strip']" aria-labelledby="picker-title">
    <header class="flex items-center gap-2 py-2 pl-4 pr-2">
      <h2 id="picker-title" class="shrink-0 text-base font-semibold text-slate-900">添加家具</h2>
      <label class="ml-auto flex min-w-0 items-center gap-2 text-sm text-slate-600">
        <span class="shrink-0">放到</span>
        <select v-model="room" class="input !w-auto min-w-0 max-w-[9rem]">
          <option v-for="r in rooms" :key="r.id" :value="r.id">{{ r.name }}</option>
        </select>
      </label>
      <button type="button" class="btn btn-ghost btn-icon shrink-0" aria-label="加一个房间" title="加一个房间" @click="emit('add-room')"><Icon name="room" /></button>
      <button type="button" class="btn btn-ghost btn-icon shrink-0" aria-label="关闭家具目录" @click="emit('close')"><Icon name="close" /></button>
    </header>

    <div class="border-b border-slate-200 px-4 pb-3">
      <div class="seg !flex" role="group" aria-label="家具种类">
        <button v-for="(g, i) in CATALOG" :key="g.name" type="button" class="flex-1 !px-1" :aria-pressed="at === i" @click="show(i)">{{ g.name }}</button>
      </div>
      <label v-if="host" class="check mt-1 !min-h-[36px]"><input v-model="into" type="checkbox" />收纳箱这类小件放进「{{ host.name }}」</label>
    </div>

    <ul ref="list" class="list">
      <li v-for="e in CATALOG[at].items" :key="e.key">
        <button type="button" class="piece" @pointerdown="down(e, $event)" @click="tap(e)" @contextmenu.prevent>
          <img :src="`${FOLDER}${e.key}.webp`" alt="" width="320" height="240" draggable="false" />
          <span class="block truncate px-2 pt-1.5 text-sm font-medium text-slate-900">{{ e.name }}</span>
          <span class="block px-2 pb-2 text-xs tabular-nums text-slate-500"><span class="sr-only">宽深高 </span>{{ sizeOf(e) }}</span>
        </button>
      </li>
    </ul>
    <p class="hint px-4 pb-3 pt-1">点一下自动找地方放，也可以拖进画面里。</p>
  </section>
</template>

<style scoped>
.picker { @apply flex min-h-0 flex-col; }
.list { @apply grid min-h-0 flex-1 content-start gap-2 overflow-y-auto overscroll-contain p-4 pb-2; grid-template-columns: repeat(auto-fill, minmax(128px, 1fr)); }
.piece {
  @apply block w-full cursor-grab overflow-hidden rounded-lg border border-slate-200 bg-white text-left transition-colors duration-150 hover:border-slate-400 active:border-indigo-600;
  touch-action: pan-y;
  -webkit-touch-callout: none;
  -webkit-user-select: none;
  user-select: none;
}
.piece > img { @apply block h-auto w-full; pointer-events: none; }

.strip .list { @apply flex flex-none overflow-x-auto overflow-y-hidden; scroll-snap-type: x proximity; }
.strip .list > li { flex: 0 0 132px; scroll-snap-align: start; scroll-margin-left: 1rem; }
.strip .piece { touch-action: pan-x; }
</style>
