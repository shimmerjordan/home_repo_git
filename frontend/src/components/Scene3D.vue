<script setup>
// 3D 视图。画面和手势都在 scene3d/ 里, 这里只接线: 数据进去、事件出来, 加上画面上的几个按钮。
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import Icon from './Icon.vue'
import { isTouch } from '../composables/device'
import { logEvent } from '../composables/useClientLog'
import { sceneCare } from '../composables/useScenePrefs'
import { notify } from '../composables/useToast'
import { createViewer } from '../scene3d/viewer'

const props = defineProps({
  locations: { type: Array, default: () => [] },
  items: { type: Array, default: () => [] },
  highlightItemId: { type: Number, default: null },
  // 多个优先于单个: 一句话找到好几样东西时一起亮
  highlightItemIds: { type: Array, default: () => [] },
  highlightLocationId: { type: Number, default: null },
  height: { type: [Number, String], default: 480 },      // 数字 = px, 字符串 = 任意 CSS 长度
  // true: 点一下只是选中, 双击才走近; false: 点哪个柜子就走近打开哪个。两种都会把点中的东西报出去
  selectable: { type: Boolean, default: false },
  editable: { type: Boolean, default: false },
  selectedLocationId: { type: Number, default: null },
  arrange: { type: Function, default: null },            // async (changes, step) → 存上没有。editable 时要给
  keys: { type: Boolean, default: true },                // 摆家具的快捷键归不归它管 (旁边还有平面图时让给那边)
  lowQuality: { type: Boolean, default: false },
  showItemsInRoomIds: { type: Array, default: () => [] },
  activeHomeId: { type: Number, default: null },
  cover: { type: Object, default: null },                // { right, bottom }: 被浮着的面板压住多少像素
  hasPlan: { type: Boolean, default: false },            // 旁边有平面图可以换过去
})
// drag: 开始拖、放下了。cancel: 从目录里拖进来的那件不要了。use-plan: 3D 画不了, 换成平面图
const emit = defineEmits(['select-location', 'select-item', 'duplicate', 'remove', 'drag', 'cancel', 'use-plan'])

const host = ref(null), tool = ref(null)
// boot: 正在准备 (或者让给另一页, 先收起来了) | on: 画着呢 | lost: 停了, 自己重来也不行
const phase = ref('boot')
const sizing = ref(false), snap = ref(true), topDown = ref(false)
const hover = ref(null)          // { name, x, y }
const peeking = ref(false)
let viewer = null, loading = null        // loading: 屋子还没搭好的那个, 搭好了才成为 viewer

const cssHeight = computed(() => (typeof props.height === 'number' ? `${props.height}px` : props.height))
const chosen = computed(() => (props.editable && props.selectedLocationId != null ? props.locations.find((l) => l.id === props.selectedLocationId) : null))
const isRoom = computed(() => chosen.value?.kind === 'room')
const inRoom = computed(() => !isRoom.value && props.locations.find((l) => l.id === chosen.value?.parent_id)?.kind === 'room')
const drawn = computed(() => isRoom.value && chosen.value.geometry?.polygon?.length >= 3)

// 用指纹字符串代替 deep watch: 刷新拿回同样的数据时不必重建。只含 3D 用到的字段。
const fingerprint = computed(() => [
  props.activeHomeId,
  ...(props.items || []).map((i) => [i.id, i.name, i.aliases, i.category, i.quantity, i.location_id, i.pos_x, i.pos_z].join(':')),
  ...(props.locations || []).map((l) => [l.id, l.parent_id, l.kind, l.name, JSON.stringify(l.geometry ?? null)].join(':')),
].join('|'))
let shown = null
function news() {
  shown = fingerprint.value
  return { locations: props.locations || [], items: props.items || [], activeHomeId: props.activeHomeId }
}
function sync() { if (viewer && shown !== fingerprint.value) viewer.setData(news()) }

const wanted = computed(() => {
  const ids = props.highlightItemIds?.length ? props.highlightItemIds : props.highlightItemId ? [props.highlightItemId] : []
  return ids.length ? `item:${ids.join(',')}` : props.highlightLocationId ? `location:${props.highlightLocationId}` : ''
})
function applyHighlight() {
  peeking.value = false
  const [kind, ids] = wanted.value.split(':')
  if (kind === 'item') focusItems(ids.split(',').map(Number))
  else if (kind === 'location') focusLocation(Number(ids))
  else if (ready(null)) viewer.clearHighlight()
}

// 最后一次要它带去看的。画面还没开的话开了再办; 收起来重开以后也靠它接着看。
// 刚从平面图切过来时画布可能还是 0×0, 先量一次再取景。
let doing = null
function ready(work) {
  doing = work
  if (!viewer) return false
  sync()
  viewer.resize()
  return true
}

function focusItems(ids) {
  if (!ready(() => focusItems(ids))) return
  // 已经用完的东西不在画面里, 退一步带去它原来的位置
  if (!ids.some((id) => viewer.stage.homeOfItem(id))) {
    const home = (props.items || []).find((i) => ids.includes(i.id) && i.location_id)?.location_id
    if (home) return viewer.focusLocation(home)
  }
  return viewer.focusItems(ids)
}
const focusItem = (id) => focusItems([id])
const focusLocation = (id) => { if (ready(() => focusLocation(id))) return viewer.focusLocation(id) }
function fitAll() {
  topDown.value = false
  spot = null
  if (!ready(null)) return
  if (peeking.value) { peeking.value = false; viewer.clearHighlight() }
  return viewer.fitAll(true)
}
function bringIn(id, closer) { if (ready(() => bringIn(id, closer))) viewer.bringIn(id, closer) }
function toggleTop() { if (!viewer) return; topDown.value = !topDown.value; viewer.lookDown(topDown.value) }

function onPick(hit) {
  if (!hit) return
  emit(hit.type === 'item' ? 'select-item' : 'select-location', hit.id)
  if (props.selectable) return
  peeking.value = true
  if (hit.type === 'item') focusItem(hit.id); else focusLocation(hit.id)
}
function onPointerMove(e) {
  if (!hover.value) return
  const r = host.value.getBoundingClientRect()
  hover.value = { ...hover.value, x: e.clientX - r.left, y: e.clientY - r.top }
}

// ---- 摆家具 ----
const turnRight = () => viewer?.arranger.spinBy(90)
// 从目录里拖进来的: 数据里先有了它 (编号是临时的), 从这里接着拖
const carry = (id, ev) => { sync(); return !!viewer?.arranger.carry(id, ev) }
const roomInView = () => viewer?.roomInView() ?? null

const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }
function onKey(e) {
  if (!viewer || !props.editable || !props.keys || !active || e.defaultPrevented || e.target?.closest?.('input, textarea, select, dialog, .menu')) return
  const a = viewer.arranger, plain = !e.metaKey && !e.ctrlKey && !e.altKey
  if (e.key === 'Escape') { if (a.cancel()) return e.preventDefault(); if (chosen.value) { e.preventDefault(); emit('select-location', null) } return }
  if (!chosen.value) return
  if (ARROWS[e.key] && plain) a.nudge(...ARROWS[e.key], e.shiftKey ? 0.1 : 0.01)
  else if (plain && e.key.toLowerCase() === 'r') a.spinBy(e.shiftKey ? -90 : 90)
  else if (plain && (e.key === 'Delete' || e.key === 'Backspace')) emit('remove')
  else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'd') emit('duplicate')
  else return
  e.preventDefault()
}

// ---- 打开、收起 ----
let active = true, care = null, again = 0
let spot = null                  // 收起来之前看着哪儿, 再打开时接着看: { home, view }
let drops = [], back = -Infinity // 最近一分钟里停过的时刻, 上次回到前台的时刻

async function open() {
  close()
  phase.value = 'boot'
  if (!active || document.hidden || !host.value?.clientWidth) return         // 这会儿看不见: 露出来的时候再开
  care = sceneCare.open(close)
  care.at('建画面')
  let v = null
  try {
    v = loading = createViewer(host.value, {
      lite: props.lowQuality,
      onPick,
      onSelect: (id) => emit('select-location', id),
      onArrange: (changes, step) => props.arrange(changes, step),
      onDrag: (on) => { if (on) hover.value = null; emit('drag', on) },
      onCancel: (id) => { viewer.select(props.selectedLocationId); emit('cancel', id) },
      onHover: (hit) => { hover.value = hit ? { name: hit.name, x: hover.value?.x ?? -999, y: hover.value?.y ?? -999 } : null },
      onDoubleClick: (hit) => { if (props.selectable && hit.type === 'location') focusLocation(hit.id) },
      onReady,
      onSettled: () => care.settled(),
      onLost,
      corner: () => (tool.value ? [tool.value.offsetWidth + 20, tool.value.offsetHeight + 20] : null),
    })
    v.setOpenRooms(props.showItemsInRoomIds || [])
    care.at('搭屋子')
    if (!await v.load(news()) || loading !== v) return
  } catch (e) {
    if (loading !== v) return
    close()
    care.stop()
    logEvent('warning', `3D 建不起来 (${props.lowQuality ? '省电' : '完整'}画质): ${e?.message || e}`)
    if (props.lowQuality) { phase.value = 'lost'; return }
    sceneCare.ease()                         // 没有 WebGL, 或者显卡正忙不过来: 省电画质用不着它。画质一变, 下面会照新的重开
    return notify('这台设备的显卡画不了 3D，换成了省电画质')
  }
  care.at('等第一张图')
  viewer = v; loading = null
  // 搭的这会儿里可能又改了什么, 都按眼下的来
  if (!active) viewer.setActive(false)
  viewer.arranger.setSnap(snap.value)
  viewer.setEditable(props.editable)
  viewer.setOpenRooms(props.showItemsInRoomIds || [])
  viewer.setCover(props.cover || {})
  sync()
  if (spot && spot.home === props.activeHomeId) viewer.setView(spot.view); else topDown.value = false
  if (props.selectedLocationId != null) viewer.select(props.selectedLocationId)
  if (doing) doing(); else if (wanted.value) applyHighlight()
}
function close() {
  clearTimeout(again); again = 0
  if (!viewer && !loading) return
  if (viewer) { const view = viewer.spot; spot = view && { home: props.activeHomeId, view } }
  (viewer || loading).dispose()
  viewer = loading = shown = null
  care.stop()
  phase.value = 'boot'
  hover.value = null; sizing.value = false
}
// 先让页面把别的画出来, 再去搭屋子
const wake = () => { if (!viewer && !loading && !again && phase.value === 'boot') again = setTimeout(open, 50) }
function restart() { close(); phase.value = 'boot'; wake() }
function onReady() {
  phase.value = 'on'
  care.drawn()
  if (sceneCare.eased) { sceneCare.eased = false; notify('上次打开 3D 时页面卡住了，这次换成了省电画质') }
}

// 画面停了 (画布被系统收走、算图的线程没了), 多半是内存不够。先把占着的都放掉, 再看要不要自己重来: 切到别的应用时
// 停的不算, 回来接着画; 眼前停的, 完整画质就换成省电的 (电脑上先照原样再试一次), 省电的也再试一次。还不行就等人点。
function onLost(why) {
  close()
  logEvent('warning', `3D 停了 (${props.lowQuality ? '省电' : '完整'}画质): ${why}`)
  const now = performance.now()
  if (document.hidden || !active) return
  if (now - back > 3000) {
    drops = [...drops.filter((t) => now - t < 60_000), now]
    if (!props.lowQuality && (isTouch() || drops.length > 1)) {
      drops = []
      sceneCare.ease()                       // 画质一变, 下面会照新的重开
      return notify('这台设备画 3D 有点吃力，换成了省电画质')
    }
    if (drops.length > 1) { phase.value = 'lost'; return }
  }
  again = setTimeout(open, 600)
}
function retry() { drops = []; restart() }

const onVisible = () => { if (!document.hidden) { back = performance.now(); wake() } }
const seen = new ResizeObserver(wake)                 // 从平面图切过来时, 大小从 0 变成有
onMounted(() => {
  window.addEventListener('keydown', onKey)
  document.addEventListener('visibilitychange', onVisible)
  seen.observe(host.value)
  wake()
})
onActivated(() => { active = true; if (viewer) viewer.setActive(true); else wake() })
onDeactivated(() => { active = false; viewer?.setActive(false) })
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey)
  document.removeEventListener('visibilitychange', onVisible)
  seen.disconnect()
  close()
})

watch(fingerprint, sync)
watch(wanted, applyHighlight)
watch(() => props.lowQuality, restart)                // 两种画质用的东西全不一样, 重建一个
watch(() => props.editable, (v) => { sizing.value = false; hover.value = null; viewer?.setEditable(v) })
watch(() => props.selectedLocationId, (v) => { if (v == null || drawn.value) sizing.value = false; sync(); viewer?.select(v) })
watch(() => (props.showItemsInRoomIds || []).join(','), () => viewer?.setOpenRooms(props.showItemsInRoomIds || []))
watch(() => props.cover, (v) => viewer?.setCover(v || {}))
watch(sizing, (v) => viewer?.arranger.setSizing(v))
watch(snap, (v) => viewer?.arranger.setSnap(v))

defineExpose({ focusItem, focusItems, focusLocation, fitAll, bringIn, carry, roomInView, host })
</script>

<template>
  <div class="scene relative overflow-hidden" :style="{ height: cssHeight }" @pointermove="onPointerMove">
    <div ref="host" class="absolute inset-0"></div>

    <div v-if="phase === 'lost'" class="absolute inset-0 grid place-items-center bg-[#e6e2da] p-6 text-center">
      <div class="max-w-xs text-sm leading-relaxed text-slate-600">
        <p class="font-medium text-slate-800">3D 画面停下来了</p>
        <p class="mt-1">可能是内存不够，被系统停掉了。别的功能照常能用。</p>
        <div class="mt-3 flex justify-center gap-2">
          <button type="button" class="btn btn-secondary" @click="retry">再试一次</button>
          <button v-if="hasPlan" type="button" class="btn btn-secondary" @click="emit('use-plan')">看平面图</button>
        </div>
      </div>
    </div>

    <template v-else>
      <p v-if="phase === 'boot'" class="booting" role="status">正在准备 3D 画面…</p>
      <div v-if="hover" class="scene-hint" :style="{ left: hover.x + 14 + 'px', top: hover.y + 14 + 'px' }">{{ hover.name }}</div>

      <div ref="tool" class="absolute right-3 top-3 flex gap-2">
        <button v-if="editable" type="button" class="scene-tool" :aria-pressed="snap" title="靠近墙和别的家具时自动贴齐。按住 Alt 拖可以临时关掉" @click="snap = !snap">
          <Icon name="magnet" /><span class="hidden sm:inline">吸附</span>
        </button>
        <button v-if="editable" type="button" class="scene-tool" :aria-pressed="topDown" @click="toggleTop">
          <Icon name="space" /><span class="hidden sm:inline">俯视</span>
        </button>
        <button type="button" class="scene-tool" @click="fitAll">
          <Icon name="frame" /><span class="hidden sm:inline">看全屋</span>
        </button>
        <slot name="tools" />
      </div>

      <div v-if="chosen" class="scene-bar" role="toolbar" :aria-label="`摆放「${chosen.name}」`">
        <button type="button" @click="turnRight"><Icon name="rotate" />转 90°</button>
        <button v-if="inRoom" type="button" @click="viewer?.arranger.backToWall()"><Icon name="wall" />靠墙</button>
        <button v-if="!drawn" type="button" :aria-pressed="sizing" @click="sizing = !sizing"><Icon name="scale" />尺寸</button>
        <button v-if="!isRoom" type="button" @click="emit('duplicate')"><Icon name="copy" />复制</button>
        <button type="button" @click="emit('remove')"><Icon name="trash" />删除</button>
        <button type="button" class="done" @click="emit('select-location', null)"><Icon name="check" />完成</button>
      </div>
      <slot />
    </template>
  </div>
</template>

<style scoped>
.scene { background: #e6e2da; }
/* 准备得快就不闪这一句 */
.booting { @apply pointer-events-none absolute inset-0 grid place-items-center text-sm text-slate-600; animation: booting .2s .5s both; }
@keyframes booting { from { opacity: 0; } }
.scene :deep(.scene-tool), .scene-tool {
  @apply inline-flex items-center justify-center gap-1.5 rounded-lg bg-white/95 px-3 text-sm font-medium text-slate-800 transition-colors duration-150 select-none hover:bg-white active:bg-slate-100;
  min-height: 44px;
  min-width: 44px;
  box-shadow: 0 1px 3px rgb(27 26 25 / .18);
}
.scene-tool[aria-pressed="true"] { @apply text-indigo-700; }
.scene-tool[aria-pressed="false"] { @apply text-slate-500; }
.scene-bar {
  /* --side / --dock: 全屏时浮在右边、底下的面板有多大 */
  @apply absolute flex gap-0.5 rounded-xl bg-white p-1;
  left: calc(50% - var(--side, 0px) / 2);
  bottom: calc(.75rem + var(--dock, 0px));
  max-width: calc(100% - 1rem - var(--side, 0px));
  transform: translateX(-50%);
  box-shadow: 0 2px 10px -2px rgb(27 26 25 / .3);
}
.scene-bar > button {
  @apply flex flex-col items-center justify-center gap-0.5 whitespace-nowrap rounded-lg px-2 text-xs font-medium text-slate-700 transition-colors duration-150 select-none hover:bg-slate-100 active:bg-slate-200 sm:px-3;
  min-height: 52px;
  min-width: 52px;
}
.scene-bar > button[aria-pressed="true"] { @apply bg-indigo-50 text-indigo-700; }
.scene-bar > .done { @apply bg-slate-900 text-white hover:bg-slate-700 active:bg-slate-950; }
.scene-hint {
  @apply pointer-events-none absolute z-10 whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-xs text-white;
}
</style>
