<script setup>
// 空间页: 3D 和平面图看的是同一份数据, 旁边一栏跟着点中的东西走 —— 没选时是位置列表,
// 选中位置就列出里面的东西, 选中物品就能直接取放。
// 平时只能看; 点了"调整布局"才能拖, 免得在平板上一碰就把柜子挪走。调整的时候旁边这一栏是家具目录
// 或者选中那件的属性, 改一样存一样, 靠撤销反悔。
// 全屏时画面铺满, 这一栏浮在画面上, 没有要看的就收起来。
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { resolveLayout } from '../composables/autoLayout'
import { DRAFT, copyOf, holds, newPiece } from '../composables/furnishing'
import { countItems } from '../composables/places'
import { useInventoryStore } from '../composables/useInventoryStore'
import { useLocationEdits } from '../composables/useLocationEdits'
import { useNav } from '../composables/useNav'
import { Scene3D, useScene } from '../composables/useScene'
import { useScenePrefs } from '../composables/useScenePrefs'
import { fail, notify } from '../composables/useToast'
import FindBox from './FindBox.vue'
import FurniturePicker from './FurniturePicker.vue'
import Icon from './Icon.vue'
import ItemQuickActions from './ItemQuickActions.vue'
import LocationForm from './LocationForm.vue'
import LocationTree from './LocationTree.vue'
import MoreMenu from './MoreMenu.vue'
import PlanEditor from './PlanEditor.vue'

const props = defineProps({ refreshKey: Number })
const store = useInventoryStore()
const { nav, go, takeTarget } = useNav()

// ---- 数据 ----
const locations = ref([])
const items = ref([])
const ready = ref(false)
let loaded = null, turn = 0
function load() {
  const mine = ++turn
  loaded = store.loadAll()
    .then(([locs, its]) => { if (mine === turn) { locations.value = locs; items.value = its; ready.value = true } })
    .catch((e) => fail('读取失败', e))
}
load()
watch(() => props.refreshKey, () => load())
// 改完等新数据回来再继续, 画面不会先跳回旧样子
async function reload() {
  store.invalidate()
  await nextTick()
  for (let last; last !== loaded;) { last = loaded; await last }      // 等的时候又来一次, 就接着等那次
}

const edits = useLocationEdits(locations, items, reload)
const { lowQuality, held, autoScene, openAll, openRoomIds, homes, canPickHome, activeHomeId, pickHome, homeOf, reveal } = useScenePrefs(locations)
const laidOut = computed(() => resolveLayout(locations.value))
const counts = computed(() => countItems(locations.value, items.value))

// ---- 看哪种画面 ----
const MODES = [['3d', 'cube', '3D'], ['2d', 'space', '平面图'], ['both', 'split', '分屏']]
const FOLDER = `${import.meta.env.BASE_URL}furniture/`
// 旧设备先看平面图, 想看 3D 自己切, 切过一次就记住
const FIRST = autoScene ? '3d' : '2d'
const mode = ref(FIRST)
try { mode.value = localStorage.getItem('storage.space.mode') || FIRST } catch {}
const wide = window.matchMedia('(min-width: 1280px)')
if (!MODES.some((m) => m[0] === mode.value) || (mode.value === 'both' && !wide.matches)) mode.value = FIRST
if (held.value && mode.value !== '2d') { mode.value = '2d'; notify('上次打开 3D 时页面卡住了，这次先用平面图') }
watch(mode, (m) => { try { localStorage.setItem('storage.space.mode', m) } catch {} })
// 第一次用到才建, 之后只是藏起来, 镜头和缩放都还在
const opened = ref({})
watch(mode, (m) => { opened.value = { ...opened.value, ...(m !== '2d' && { scene: true }), ...(m !== '3d' && { plan: true }) } }, { immediate: true })

const arranging = ref(false)
const adding = ref(false)           // 旁边开着家具目录
const empty = computed(() => ready.value && !locations.value.some((l) => l.kind === 'room'))

// ---- 选中了什么 ----
const picked = ref(null)            // { kind: 'location' | 'item', id }
const { scene, holdScene, withScene } = useScene()          // 3D 还没打开过的话, 打开时直接带到最后要看的那样
const sceneBox = ref(null)
const plan = ref(null), planBox = ref(null)
const side = ref(null)
const item = computed(() => (picked.value?.kind === 'item' ? items.value.find((i) => i.id === picked.value.id) : null))
const loc = computed(() => (picked.value?.kind === 'location' ? locations.value.find((l) => l.id === picked.value.id) : null))
const iconOf = (id) => { const l = laidOut.value.find((x) => x.id === id); return l?.shape || l?.kind || 'pin' }

function select(kind, id) {
  if (id === DRAFT) return
  if (id != null) adding.value = false            // 点空地只是放下手里这件, 目录还开着
  if (picked.value?.id !== id || picked.value?.kind !== kind) side.value?.scrollTo({ top: 0 })
  picked.value = id == null ? null : { kind, id }
}
// 从列表或搜索里点的: 除了选中, 还要把画面带过去
async function show(kind, id) {
  const at = kind === 'item' ? items.value.find((i) => i.id === id)?.location_id : id
  if (at) reveal([at])
  if (arranging.value) {
    select('location', at ?? null)
    await nextTick()
    return at && scene.value?.bringIn(at, true)
  }
  select(kind, id)
  // 平面图上看不到单件东西, 换到 3D 去指。旧设备不硬切: 平面图会标出它放在哪件家具里
  if (mode.value === '2d' && kind === 'item' && (autoScene || opened.value.scene)) mode.value = '3d'
  await nextTick()
  if (kind === 'item') withScene((s) => s.focusItem(id))
  else if (loc.value?.kind === 'home') withScene((s) => s.fitAll())
  else withScene((s) => s.focusLocation(id))
}
// 画面里点的。调整布局时点到柜子里的东西, 也算点中那个柜子
function pickItem(id) {
  if (arranging.value) select('location', items.value.find((i) => i.id === id)?.location_id ?? null)
  else select('item', id)
}
function back() { select('location', null); if (!arranging.value) withScene((s) => s.fitAll()) }

// 选中位置里的东西, 按放在哪一层、哪个盒子分组
const inside = computed(() => {
  if (!loc.value) return []
  const groups = []
  const walk = (l, path) => {
    const here = items.value.filter((i) => i.location_id === l.id)
    if (here.length) groups.push({ id: l.id, path, items: here })
    for (const k of locations.value) if (k.parent_id === l.id) walk(k, path ? `${path} / ${k.name}` : k.name)
  }
  walk(loc.value, '')
  return groups
})

// 别的页面跳过来时指定了要看的东西
watch(() => nav.target, async (t) => {
  if (!t || nav.tab !== 'space') return
  const { itemId, locationId } = takeTarget()
  await loaded
  if (itemId) show('item', itemId); else if (locationId) show('location', locationId)
}, { immediate: true })

// ---- 改布局 ----
async function addRoom() {
  const made = await edits.addUnder(homes.value.find((h) => h.id === activeHomeId.value) || homes.value[0] || null)
  if (made && adding.value) room.value = made.id; else if (made) select('location', made.id)
}
async function addInside() {
  const made = await edits.addUnder(loc.value)
  if (made) show('location', made.id)
}
async function drawRoom() {
  arranging.value = true; mode.value = '2d'; select('location', null)
  await nextTick()
  plan.value?.draw('room')
}
async function removePicked() { if (await edits.remove(loc.value.id)) select('location', null) }
function toggleArranging() {
  arranging.value = !arranging.value
  if (!arranging.value) { adding.value = false; select('location', null) }
}
// 新添的一件: 选中它, 旁边换成它的属性, 画面里看不见就挪过去。closer: 地方是程序找的, 太小看不清就走近
async function settleIn(made, closer = false) {
  if (!made) return
  select('location', made.id)
  await nextTick()
  scene.value?.bringIn(made.id, closer)
}
const duplicate = async () => { const { id } = loc.value; await settleIn(await edits.create(copyOf(locations.value, id))) }

// ---- 家具目录 ----
const byId = computed(() => new Map(laidOut.value.map((l) => [l.id, l])))
function upFrom(id, fits) {
  for (let l = byId.value.get(id), n = 0; l && n < 50; l = byId.value.get(l.parent_id), n++) if (fits(l)) return l
  return null
}
const rooms = computed(() => locations.value.filter((l) => l.kind === 'room' && (activeHomeId.value == null || homeOf(l.id) === activeHomeId.value)))
const room = ref(null)              // 往哪间房里添
const hostId = ref(null)            // 打开目录时选中的那件家具: 小件可以直接放进它里面
const placing = ref(false)
// 没说往哪间放, 就先当是家具最多的那间, 一样多就挑大的
const fullest = () => {
  const score = ({ id, geometry: g }) => locations.value.filter((l) => l.parent_id === id).length + (g?.w || 0) * (g?.d || 0) / 1000
  return rooms.value.reduce((a, b) => (a && score(a) >= score(b) ? a : b), null)?.id ?? null
}
async function openCatalog() {
  if (adding.value) { adding.value = false; return }
  const here = loc.value?.id ?? item.value?.location_id, has = (id) => rooms.value.some((r) => r.id === id)
  const near = upFrom(here, (l) => l.kind === 'room')?.id ?? (mode.value === '2d' ? null : scene.value?.roomInView())
  room.value = has(near) ? near : has(room.value) ? room.value : fullest()
  hostId.value = upFrom(here, (l) => l.kind === 'room' || holds(l, 'box') || holds(l, 'plant'))?.id ?? null
  if (item.value) select('location', null)
  arranging.value = adding.value = true
  await nextTick()
  if (docked.value && !full.value) side.value?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
}
async function add(entry, into) {
  if (placing.value) return
  placing.value = true
  try { await settleIn(await edits.create(newPiece(locations.value, entry, into)), true) } finally { placing.value = false }
}

// 从目录里拖出来: 进画面之前是跟着手指的一张小图。进了 3D 就变成一件真的家具 (还没存, 编号是 DRAFT),
// 由 3D 那边接着拖; 平面图上一直是这里跟手, 松开才放下。
const ghost = ref(null)             // { entry, into, x, y, seen: 平面图上已经画着它了 }
const draft = ref(null)
let grip = null                     // 是哪根手指
const HOLDS = [['pointermove', follow], ['pointerup', drop], ['pointercancel', drop]]
const isOver = (el, ev) => !!el?.contains(document.elementFromPoint(ev.clientX, ev.clientY))
function carry(entry, into, ev) {
  grip = ev.pointerId
  ghost.value = { entry, into, x: ev.clientX, y: ev.clientY, seen: false }
  for (const [name, fn] of HOLDS) window.addEventListener(name, fn)
}
function letGo(landed = false) {
  ghost.value = null
  if (!landed) plan.value?.aim(null)
  for (const [name, fn] of HOLDS) window.removeEventListener(name, fn)
}
async function follow(ev) {
  if (ev.pointerId !== grip) return
  const { entry, into } = ghost.value
  if (mode.value !== '2d' && isOver(sceneBox.value, ev)) {
    letGo()
    draft.value = { id: DRAFT, full_path: '', ...newPiece(locations.value, entry, into) }
    await nextTick()
    if (!scene.value?.carry(DRAFT, ev)) draft.value = null
    return
  }
  const seen = mode.value !== '3d' && isOver(planBox.value, ev) && plan.value.aim(entry, ev)
  if (!seen) plan.value?.aim(null)
  ghost.value = { entry, into, x: ev.clientX, y: ev.clientY, seen }
}
async function drop(ev) {
  if (ev.pointerId !== grip) return
  const { entry, seen } = ghost.value, landed = seen && ev.type === 'pointerup'
  letGo(landed)
  if (landed) await plan.value.drop(entry, ev)
}
// 还没存的那件只给 3D 看。别的先钉在眼下的位置, 不因为多了一件就重新排
const sceneLocations = computed(() => {
  const d = draft.value
  return !d || locations.value.some((l) => l.name === d.name) ? locations.value : [...laidOut.value.map(({ auto, ...l }) => l), d]
})
async function arrange(changes, step) {
  if (changes[0].id !== DRAFT) return edits.arrange(changes, step)
  const { name, kind } = draft.value, { parent_id, geometry } = changes[0]
  const made = await edits.create({ name, kind, parent_id, geometry })
  draft.value = null
  await settleIn(made)
  return !!made
}

// ---- 全屏 ----
// 画面铺满窗口。用鼠标的设备顺便让浏览器也全屏; 平板不用: Safari 的全屏里往下一滑就退出去了, 没法好好拖东西。
const full = ref(false)
const page = document.documentElement
let native = false                  // 浏览器的全屏是这里打开的, 退出时才由这里关掉
async function setFull(on) {
  if (on === full.value) return
  full.value = on
  page.classList.toggle('overflow-hidden', on)
  if (!on) {
    if (native && document.fullscreenElement) document.exitFullscreen().catch(() => {})
    native = false
  } else if (!document.fullscreenElement && page.requestFullscreen && window.matchMedia('(pointer: fine)').matches) {
    try {
      await page.requestFullscreen()
      native = true
      if (!full.value) return document.exitFullscreen()
      await navigator.keyboard?.lock?.(['Escape'])          // 让 Esc 先用来放下手里的东西
    } catch {}
  }
}
// 弹确认框会让浏览器自己退出全屏。画面还铺着, 不跟着收
const onFullChange = () => { if (!document.fullscreenElement) native = false }

// 旁边这一栏: 够宽就在右边, 不够就在画面下面。全屏时它压着画面, 要告诉画面让开多少
const roomy = window.matchMedia('(min-width: 1024px)')
const docked = ref(!roomy.matches)
const onRoomy = () => { docked.value = !roomy.matches }
const sideSize = ref([0, 0])
const sizer = new ResizeObserver(() => { sideSize.value = [side.value?.offsetWidth || 0, side.value?.offsetHeight || 0] })
const open = computed(() => !full.value || adding.value || !!item.value || !!loc.value)
const NONE = { right: 0, bottom: 0 }
const cover = computed(() => {
  const [w, h] = sideSize.value
  return !full.value || !open.value || !w ? NONE : docked.value ? { right: 0, bottom: h + 8 } : { right: w + 12, bottom: 0 }
})
const inset = (c) => ({ '--side': `${c.right}px`, '--dock': `${c.bottom}px` })
watch(() => cover.value.bottom, (v) => { if (v) page.style.setProperty('--toast-lift', `${v + 76}px`); else page.style.removeProperty('--toast-lift') })
// 拖着东西靠近这一栏: 先让开
const away = ref(false)
function dodge(ev) {
  const r = side.value.getBoundingClientRect(), m = 40
  if (full.value && ev.clientX > r.left - m && ev.clientX < r.right + m && ev.clientY > r.top - m && ev.clientY < r.bottom + m) away.value = true
}
function onDrag(on) {
  away.value = false
  if (on) window.addEventListener('pointermove', dodge); else window.removeEventListener('pointermove', dodge)
}

// ---- 键盘 ----
let awake = true
function onKey(ev) {
  if (!awake || ev.target?.closest?.('input, textarea, select, dialog, .menu')) return
  const key = ev.key.toLowerCase()
  if (arranging.value && (ev.metaKey || ev.ctrlKey) && !ev.altKey && (key === 'z' || key === 'y')) {
    ev.preventDefault()
    if (key === 'y' || ev.shiftKey) edits.redo(); else edits.undo()
  } else if (ev.key === 'Escape' && ghost.value) { ev.preventDefault(); letGo() }
  // 画面里还拖着、选着东西的话, Esc 归它用; 都没有才轮到这里
  else if (ev.key === 'Escape') setTimeout(() => { if (ev.defaultPrevented) return; if (adding.value) adding.value = false; else setFull(false) })
}
onMounted(() => {
  window.addEventListener('keydown', onKey)
  document.addEventListener('fullscreenchange', onFullChange)
  roomy.addEventListener?.('change', onRoomy)
  sizer.observe(side.value)
})
onActivated(() => { awake = true })
onDeactivated(() => { awake = false; letGo(); setFull(false) })
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey)
  document.removeEventListener('fullscreenchange', onFullChange)
  roomy.removeEventListener?.('change', onRoomy)
  sizer.disconnect(); letGo(); onDrag(false); setFull(false)
  page.style.removeProperty('--toast-lift')
})

// ---- 家 ----
async function addHome() {
  const name = prompt('新家叫什么？例如：公司、爸妈家', homes.value.length ? '' : '我家')?.trim()
  if (!name) return
  const loose = homes.value.length ? [] : locations.value.filter((l) => l.kind === 'room' && !l.parent_id)
  const made = await edits.create({ name, kind: 'home', parent_id: null })
  if (!made) return
  if (loose.length && confirm(`把现有的 ${loose.length} 个房间都放进「${name}」？`)) {
    await edits.batch(`把房间放进「${name}」`, loose.map((l) => ({ id: l.id, patch: { parent_id: made.id } })))
  }
  pickHome(made.id)
}
const currentHome = computed(() => homes.value.find((h) => h.id === activeHomeId.value) || (homes.value.length === 1 ? homes.value[0] : null))
function renameHome() {
  const name = prompt('改成什么名字？', currentHome.value.name)?.trim()
  if (name && name !== currentHome.value.name) edits.update(currentHome.value.id, { name })
}
const rearrange = () => edits.rearrange(locations.value.filter((l) => activeHomeId.value == null || homeOf(l.id) === activeHomeId.value).map((l) => l.id))
</script>

<template>
  <div :class="['space', full && 'full']">
    <div class="bar">
      <select v-if="canPickHome" class="input !w-auto max-w-[40vw]" :value="activeHomeId ?? ''" aria-label="看哪个家"
              @change="pickHome($event.target.value ? +$event.target.value : null)">
        <option v-for="h in homes" :key="h.id" :value="h.id">{{ h.name }}</option>
        <option value="">全部</option>
      </select>
      <FindBox :class="['min-w-[200px] flex-1 lg:max-w-md', full && 'max-sm:hidden']" :items="items" :locations="locations" @pick="show" />
      <div class="flex flex-wrap items-center gap-2 lg:ml-auto">
        <div class="seg" role="group" aria-label="看法">
          <button v-for="[id, icon, text] in MODES" :key="id" type="button" :aria-pressed="mode === id"
                  :class="id === 'both' && 'max-xl:!hidden'" @click="mode = id"><Icon :name="icon" :size="18" />{{ text }}</button>
        </div>
        <div v-if="arranging || edits.undoLabel.value || edits.redoLabel.value" class="flex">
          <button type="button" class="btn btn-ghost btn-icon" :disabled="!edits.undoLabel.value"
                  :aria-label="`撤销${edits.undoLabel.value}`" :title="edits.undoLabel.value ? `撤销：${edits.undoLabel.value}` : '还没有改动'" @click="edits.undo"><Icon name="undo" /></button>
          <button type="button" class="btn btn-ghost btn-icon" :disabled="!edits.redoLabel.value"
                  :aria-label="`重做${edits.redoLabel.value}`" :title="edits.redoLabel.value ? `重做：${edits.redoLabel.value}` : '没有可以重做的'" @click="edits.redo"><Icon name="redo" /></button>
        </div>
        <button type="button" :class="['btn btn-secondary', adding && '!border-indigo-600 !text-indigo-700']" :aria-pressed="adding"
                :disabled="!rooms.length" :title="ready && !rooms.length ? '先加一个房间' : undefined" @click="openCatalog"><Icon name="plus" />添加家具</button>
        <button type="button" :class="['btn', arranging ? 'btn-primary' : 'btn-secondary']" :aria-pressed="arranging" @click="toggleArranging">
          <Icon :name="arranging ? 'check' : 'arrange'" />{{ arranging ? '调整好了' : '调整布局' }}
        </button>
        <MoreMenu>
          <label><input v-model="openAll" type="checkbox" />打开所有柜门</label>
          <label><input v-model="lowQuality" type="checkbox" />省电画质</label>
          <button type="button" @click="rearrange"><Icon name="arrange" />让家具自动摆放</button>
          <button v-if="currentHome" type="button" @click="renameHome"><Icon name="edit" />给「{{ currentHome.name }}」改名</button>
          <button type="button" @click="addHome"><Icon name="home" />新建一个家</button>
        </MoreMenu>
      </div>
    </div>

    <div class="split">
      <div :class="['views', mode === 'both' && 'pair']">
        <div v-if="opened.scene" v-show="mode !== '2d'" ref="sceneBox" class="view" :style="inset(mode === 'both' ? NONE : cover)">
          <Scene3D v-if="ready" :ref="holdScene" height="100%" :locations="sceneLocations" :items="items" :active-home-id="activeHomeId" :low-quality="lowQuality"
                   :show-items-in-room-ids="openRoomIds" :selectable="arranging" :editable="arranging"
                   :selected-location-id="arranging ? loc?.id ?? null : null" :cover="mode === 'both' ? NONE : cover"
                   :arrange="arrange" :keys="mode === '3d'" has-plan
                   @select-location="select('location', $event)" @select-item="pickItem" @duplicate="duplicate" @remove="removePicked"
                   @drag="onDrag" @cancel="draft = null" @use-plan="mode = '2d'">
            <template #tools>
              <button type="button" class="scene-tool" :aria-pressed="full" :aria-label="full ? '退出全屏' : '全屏'" :title="full ? '退出全屏' : '全屏'" @click="setFull(!full)">
                <Icon :name="full ? 'shrink' : 'expand'" /><span class="hidden sm:inline">{{ full ? '退出全屏' : '全屏' }}</span>
              </button>
            </template>
          </Scene3D>
          <div v-else class="skeleton h-full"></div>
        </div>
        <div v-if="opened.plan" v-show="mode !== '3d'" ref="planBox" class="view" :style="inset(cover)">
          <PlanEditor ref="plan" :locations="laidOut" :active-home-id="activeHomeId" :selected-id="loc?.id ?? item?.location_id ?? null"
                      :edits="edits" :editable="arranging" :cover="cover" @select="select('location', $event)">
            <template #tools>
              <button v-if="mode === '2d'" type="button" class="btn btn-secondary btn-icon" :aria-label="full ? '退出全屏' : '全屏'" :title="full ? '退出全屏' : '全屏'" @click="setFull(!full)">
                <Icon :name="full ? 'shrink' : 'expand'" />
              </button>
            </template>
          </PlanEditor>
        </div>
        <div v-if="empty && !(arranging && mode === '2d')" class="absolute inset-0 grid place-items-center p-4">
          <div class="card max-w-sm p-5">
            <h2 class="text-base font-semibold text-slate-900">先把家搭起来</h2>
            <p class="hint mt-1">先加几个房间，再从家具目录里挑柜子、架子往里放。大小、层数和位置都能随时改。</p>
            <div class="mt-4 flex flex-wrap gap-2">
              <button type="button" class="btn btn-primary" @click="addRoom"><Icon name="plus" />加一个房间</button>
              <button type="button" class="btn btn-secondary" @click="drawRoom"><Icon name="edit" />照户型画</button>
            </div>
          </div>
        </div>
      </div>

      <aside v-show="open" ref="side" :class="['card side', adding && 'picking', away && 'away']">
        <FurniturePicker v-if="adding" v-model:room="room" class="min-h-0 flex-1" :rooms="rooms" :host="byId.get(hostId) || null" :strip="docked" :busy="placing"
                         @add="add" @carry="carry" @add-room="addRoom" @close="adding = false" />

        <template v-else-if="item">
          <header class="head">
            <div class="min-w-0 flex-1">
              <h2 class="title">{{ item.name }}</h2>
              <p class="hint">{{ item.quantity ? `${item.quantity} 件` : '已用完' }} · {{ item.location_path || '未指定位置' }}</p>
            </div>
            <button type="button" class="btn btn-ghost btn-icon" aria-label="回到位置列表" @click="back"><Icon name="close" /></button>
          </header>
          <div class="space-y-3 p-4">
            <ItemQuickActions :item-id="item.id" :locations="locations" />
            <p v-if="item.note" class="hint">{{ item.note }}</p>
            <div class="flex flex-wrap gap-x-4 gap-y-2 text-sm">
              <button v-if="item.location_id" type="button" class="link" @click="show('location', item.location_id)">看看旁边还有什么</button>
              <button type="button" class="link" @click="go('items', { itemId: item.id })">改名字、分类和备注</button>
            </div>
          </div>
        </template>

        <template v-else-if="loc">
          <header class="head">
            <Icon :name="iconOf(loc.id)" class="mt-[9px] shrink-0 text-slate-500" />
            <div class="min-w-0 flex-1">
              <h2 class="title">{{ loc.name }}</h2>
              <p v-if="loc.full_path !== loc.name" class="hint">{{ loc.full_path }}</p>
            </div>
            <button type="button" class="btn btn-ghost btn-icon" aria-label="回到位置列表" @click="back"><Icon name="close" /></button>
          </header>
          <div v-if="arranging" class="p-4">
            <LocationForm :key="loc.id" :loc="loc" :locations="locations" :save="edits.change" live @duplicate="duplicate" @remove="removePicked" />
          </div>
          <template v-else>
            <div class="flex flex-wrap gap-2 px-4 pt-4">
              <button type="button" class="btn btn-secondary" @click="arranging = true"><Icon name="edit" />编辑</button>
              <button v-if="loc.kind === 'room'" type="button" class="btn btn-ghost" @click="openCatalog"><Icon name="plus" />添加家具</button>
              <button v-else type="button" class="btn btn-ghost" @click="addInside"><Icon name="plus" />{{ loc.kind === 'home' ? '加一个房间' : '里面加个位置' }}</button>
            </div>
            <p v-if="!inside.length" class="hint px-4 py-5">这里还没有东西。<button type="button" class="link" @click="go('items', { locationId: loc.id })">去物品页添加</button></p>
            <div v-for="g in inside" :key="g.id" class="px-2 pt-3 last:pb-3">
              <button v-if="g.path" type="button" class="group-head" @click="show('location', g.id)">{{ g.path }}</button>
              <button v-for="i in g.items" :key="i.id" type="button" class="row" @click="show('item', i.id)">
                <span class="min-w-0 flex-1 break-words">{{ i.name }}</span>
                <span class="shrink-0 tabular-nums text-slate-500">{{ i.quantity || '已用完' }}</span>
              </button>
            </div>
          </template>
        </template>

        <template v-else>
          <header class="head !items-center">
            <h2 class="title flex-1">位置</h2>
            <button type="button" class="btn btn-ghost" @click="addRoom"><Icon name="plus" />加房间</button>
          </header>
          <p v-if="arranging && !empty" class="hint px-4 pt-3">在画面里点一件家具就能拖着走，这里会换成它的尺寸和分层。要添新的，点上面的“添加家具”。</p>
          <div v-if="!ready" class="space-y-2 p-4"><div v-for="n in 6" :key="n" class="skeleton h-9"></div></div>
          <LocationTree v-else class="p-2" :locations="laidOut" :selected-id="null" :item-counts="counts" :extras="false" @select="show('location', $event)" />
        </template>
      </aside>
    </div>

    <Teleport to="body">
      <img v-if="ghost" v-show="!ghost.seen" class="ghost" :src="`${FOLDER}${ghost.entry.key}.webp`" alt="" :style="{ transform: `translate(${ghost.x}px, ${ghost.y}px) translate(-50%, -60%)` }" />
    </Teleport>
  </div>
</template>

<style scoped>
.space { @apply flex flex-col gap-3; }
.bar { @apply relative z-[2] flex flex-wrap items-center gap-2; }
.split { @apply grid gap-3; }
.views { @apply relative; height: clamp(320px, 56vh, 640px); }
.view { @apply h-full min-h-0 min-w-0 overflow-hidden rounded-xl; }
.pair { @apply grid gap-3; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.side { @apply min-w-0; }
.picking { @apply flex flex-col overflow-hidden; }
@media (min-width: 1024px) {
  .space { height: var(--page); min-height: 520px; }
  .split { @apply min-h-0 flex-1; grid-template-columns: minmax(0, 1fr) 336px; }
  .views { height: auto; }
  .side { @apply overflow-y-auto overscroll-contain; }
  .side.picking { @apply overflow-hidden; }
}

/* 全屏: 夹在顶栏 (10) 和菜单 (30) 中间 */
.full {
  @apply fixed bottom-0 left-0 right-0 top-0 z-20 gap-0 bg-slate-100;
  height: auto; min-height: 0;
  padding: env(safe-area-inset-top) env(safe-area-inset-right) 0 env(safe-area-inset-left);
}
.full .bar { @apply border-b border-slate-200 bg-white px-3 py-2; }
.full .split { @apply relative block min-h-0 flex-1; }
.full .views { @apply h-full; }
.full .view { @apply rounded-none; }
.full .pair { @apply gap-0; }
.full .pair > .view + .view { @apply border-l border-slate-200; }
.full .side {
  @apply absolute z-[1] overflow-y-auto overscroll-contain;
  box-shadow: 0 4px 16px -4px rgb(27 26 25 / .24);
  transition: opacity .15s;
  left: .5rem; right: .5rem; bottom: calc(.5rem + env(safe-area-inset-bottom)); max-height: min(44vh, 420px);
}
.full .side.picking { @apply overflow-hidden; }
.full .away { opacity: 0; pointer-events: none; }
@media (min-width: 1024px) {
  .full .side { left: auto; right: .75rem; top: 68px; bottom: auto; width: 336px; max-height: calc(100% - 68px - .75rem); }
  .full .side.picking { bottom: .75rem; }
}

.head { @apply sticky top-0 z-[1] flex items-start gap-2 border-b border-slate-200 bg-white py-2 pl-4 pr-2; }
.title { @apply break-words pt-1.5 text-base font-semibold leading-6 text-slate-900; }
.row { @apply flex w-full items-center gap-3 rounded-lg px-2 py-1.5 text-left text-sm text-slate-900 transition-colors duration-150 hover:bg-slate-100 active:bg-slate-200; min-height: var(--tap); }
.group-head { @apply w-full rounded-md px-2 py-1 text-left text-xs font-medium text-slate-500 hover:text-slate-900; }
.ghost { @apply pointer-events-none fixed left-0 top-0 z-50 w-32 rounded-lg; box-shadow: 0 8px 24px -6px rgb(27 26 25 / .35); }
</style>
