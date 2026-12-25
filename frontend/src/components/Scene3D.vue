<script setup>
// 3D 视图。画面和手势都在 scene3d/ 里, 这里只接线: 数据进去、事件出来, 加上画面上的几个按钮。
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import Icon from './Icon.vue'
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
})
// drag: 开始拖、放下了。cancel: 从目录里拖进来的那件不要了
const emit = defineEmits(['select-location', 'select-item', 'duplicate', 'remove', 'drag', 'cancel'])

const host = ref(null), tool = ref(null)
const failed = ref(false)
const sizing = ref(false), snap = ref(true), topDown = ref(false)
const hover = ref(null)          // { name, x, y }
const peeking = ref(false)
let viewer = null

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
function sync() {
  if (!viewer || shown === fingerprint.value) return
  shown = fingerprint.value
  viewer.setData({ locations: props.locations || [], items: props.items || [], activeHomeId: props.activeHomeId })
}

const wanted = computed(() => {
  const ids = props.highlightItemIds?.length ? props.highlightItemIds : props.highlightItemId ? [props.highlightItemId] : []
  return ids.length ? `item:${ids.join(',')}` : props.highlightLocationId ? `location:${props.highlightLocationId}` : ''
})
function applyHighlight() {
  if (!viewer) return
  sync()
  peeking.value = false
  const [kind, ids] = wanted.value.split(':')
  if (kind === 'item') focusItems(ids.split(',').map(Number))
  else if (kind === 'location') focusLocation(Number(ids))
  else viewer.clearHighlight()
}

// 刚从平面图切过来时画布可能还是 0×0, 先量一次再取景。
function ready() { sync(); viewer?.resize() }

function focusItems(ids) {
  ready()
  // 已经用完的东西不在画面里, 退一步带去它原来的位置
  if (!ids.some((id) => viewer.stage.homeOfItem(id))) {
    const home = (props.items || []).find((i) => ids.includes(i.id) && i.location_id)?.location_id
    if (home) return viewer.focusLocation(home)
  }
  return viewer.focusItems(ids)
}
const focusItem = (id) => focusItems([id])
const focusLocation = (id) => { ready(); return viewer?.focusLocation(id) }
function fitAll() {
  ready()
  topDown.value = false
  if (peeking.value) { peeking.value = false; viewer?.clearHighlight() }
  return viewer?.fitAll(true)
}
function bringIn(id, closer) { ready(); viewer?.bringIn(id, closer) }
function toggleTop() { topDown.value = !topDown.value; viewer.lookDown(topDown.value) }

function onPick(hit) {
  if (!hit) return
  emit(hit.type === 'item' ? 'select-item' : 'select-location', hit.id)
  if (props.selectable) return
  peeking.value = true
  if (hit.type === 'item') viewer.focusItems([hit.id]); else viewer.focusLocation(hit.id)
}
function onPointerMove(e) {
  if (!hover.value) return
  const r = host.value.getBoundingClientRect()
  hover.value = { ...hover.value, x: e.clientX - r.left, y: e.clientY - r.top }
}

// ---- 摆家具 ----
const turnRight = () => viewer.arranger.spinBy(90)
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

let active = true
onMounted(() => {
  window.addEventListener('keydown', onKey)
  try {
    viewer = createViewer(host.value, {
      onPick,
      onSelect: (id) => emit('select-location', id),
      onArrange: (changes, step) => props.arrange(changes, step),
      onDrag: (on) => { if (on) hover.value = null; emit('drag', on) },
      onCancel: (id) => { viewer.select(props.selectedLocationId); emit('cancel', id) },
      onHover: (hit) => { hover.value = hit ? { name: hit.name, x: hover.value?.x ?? -999, y: hover.value?.y ?? -999 } : null },
      onDoubleClick: (hit) => { if (props.selectable && hit.type === 'location') viewer.focusLocation(hit.id) },
      corner: () => (tool.value ? [tool.value.offsetWidth + 20, tool.value.offsetHeight + 20] : null),
    })
  } catch (e) {
    console.warn('3D 画面启动失败', e)
    failed.value = true
    return
  }
  viewer.setQuality(props.lowQuality)
  viewer.setEditable(props.editable)
  viewer.setOpenRooms(props.showItemsInRoomIds || [])
  viewer.setCover(props.cover || {})
  sync()
  if (props.selectedLocationId != null) viewer.select(props.selectedLocationId)
  if (wanted.value) applyHighlight()
})
onActivated(() => { active = true; viewer?.setActive(true) })
onDeactivated(() => { active = false; viewer?.setActive(false) })
onBeforeUnmount(() => { window.removeEventListener('keydown', onKey); viewer?.dispose(); viewer = null })

watch(fingerprint, sync)
watch(wanted, applyHighlight)
watch(() => props.lowQuality, (v) => viewer?.setQuality(v))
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

    <div v-if="failed" class="absolute inset-0 grid place-items-center p-6 text-center">
      <div class="max-w-xs text-sm leading-relaxed text-slate-600">
        <p class="font-medium text-slate-800">这台设备打不开 3D 画面</p>
        <p class="mt-1">浏览器没有启用 WebGL。换一个浏览器，或在「空间」页用平面图查看。</p>
      </div>
    </div>

    <template v-else>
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
        <button v-if="inRoom" type="button" @click="viewer.arranger.backToWall()"><Icon name="wall" />靠墙</button>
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
