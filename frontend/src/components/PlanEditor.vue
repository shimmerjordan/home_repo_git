<script setup>
// 平面图: 俯视着看, 也俯视着摆。平时点一下选中、拖动平移; 调整布局时能挪家具、画房间, 家具目录里的也能拖进来。
//
// 画面用像素坐标, 只有房间和家具那一层按米画、再整体缩放 —— 文字、把手和参考线在任何缩放下都
// 一样大, 手指才点得准。
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { HANGS, LOOSE, facingMap, goesOnTop, outlineOf, rectPolygon, seatByFront } from '../composables/autoLayout'
import { freshName, holds, newPiece } from '../composables/furnishing'
import { asStored, slide } from '../composables/placing'
import { planGlyph } from '../composables/planGlyphs'
import {
  buildWorldMap, catalogFor, cellAt, cleanPolygon, defaultChildY, effectiveGeometry,
  ownColor, pointInPolygon, polygonBBox, polygonIsSelfIntersecting, seenWidth, snapPolygonStep, spreadRow,
} from '../composables/sceneLayout'
import { notify } from '../composables/useToast'
import Icon from './Icon.vue'
import MoreMenu from './MoreMenu.vue'

const props = defineProps({
  locations: { type: Array, default: () => [] },        // resolveLayout 之后的: 每一件都有坐标
  selectedId: { type: Number, default: null },
  activeHomeId: { type: Number, default: null },        // null = 所有的家
  edits: { type: Object, required: true },              // useLocationEdits()
  editable: Boolean,
  cover: { type: Object, default: null },               // { right, bottom }: 被浮着的面板压住多少像素
})
const emit = defineEmits(['select'])

const GRID = 0.05
const round = (v) => Math.round(v * 1000) / 1000
const toGrid = (v) => Math.round(v / GRID) * GRID
function turn(x, z, deg) {
  const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a)
  return [x * c - z * s, x * s + z * c]
}
const mod360 = (a) => ((a % 360) + 360) % 360

// ---- 画什么 ----
const scene = computed(() => { const w = buildWorldMap(props.locations), face = facingMap(w); return { world: seatByFront(w, face), face } })
const world = computed(() => scene.value.world)
function homeOf(loc) {
  for (let l = loc, n = 0; l && n < 50; l = world.value.get(l.parent_id)?.loc, n++) if (l.kind === 'home') return l.id
  return null
}
const shapes = computed(() => {
  const { face } = scene.value, out = []
  for (const [id, info] of world.value) {
    const { loc, geo } = info, kind = loc.shape || loc.kind, cat = catalogFor(kind)
    if (kind === 'home' || (props.activeHomeId != null && homeOf(loc) !== props.activeHomeId)) continue
    const isRoom = !!cat?.isRoom, across = (face.get(id) || 0) % 180 !== 0
    out.push({
      id, loc, kind, isRoom, name: loc.name, x: info.x, y: info.y, z: info.z, w: geo.w, d: geo.d, rot: info.rotDeg,
      levels: geo.levels, polygon: geo.polygon, tint: ownColor(loc), outline: outlineOf(info),
      holds: isRoom || !!cat?.container || geo.levels >= 2,
      face: face.get(id) || 0, glyph: isRoom ? '' : planGlyph(kind, across ? geo.d : geo.w, across ? geo.w : geo.d),
    })
  }
  // 房间垫底, 其余按离地高度叠: 桌上的盒子盖在桌子上面
  return out.sort((a, b) => b.isRoom - a.isRoom || a.y - b.y || b.w * b.d - a.w * a.d || a.id - b.id)
})
const byId = computed(() => new Map(shapes.value.map((s) => [s.id, s])))
const chosen = computed(() => byId.value.get(props.selectedId) || null)

function family(id) {
  const out = new Set([id])
  for (let size = 0; size !== out.size;) {
    size = out.size
    for (const l of props.locations) if (out.has(l.parent_id)) out.add(l.id)
  }
  return out
}

// ---- 分层 ----
// 俯视时柜子的几层完全重叠: 点不中也看不清。选中有层的柜子(或它里面的盒子)以后, 可以只看一层。
const level = ref(0)
const levelHost = computed(() => {
  for (const id of [props.selectedId, chosen.value?.loc.parent_id]) {
    const s = byId.value.get(id)
    if (s && !s.isRoom && s.levels >= 2) return s
  }
  return null
})
const levelOf = (l) => +l.geometry?.level || 0
const onLevel = computed(() => props.locations.filter((l) => levelHost.value && l.parent_id === levelHost.value.id && levelOf(l) === level.value))
watch(() => levelHost.value?.id, () => { level.value = 0 })

const dimmed = computed(() => {
  const out = new Set()
  if (!levelHost.value || !level.value) return out
  for (const l of props.locations) if (l.parent_id === levelHost.value.id && levelOf(l) !== level.value) for (const id of family(l.id)) out.add(id)
  return out
})
// 选中的盒子随着换层看不见了, 就改为选中柜子本身
watch(dimmed, (d) => { if (d.has(props.selectedId)) emit('select', levelHost.value.id) })

async function spread() {
  const host = levelHost.value, { face } = host, cols = world.value.get(host.id).geo.tiers?.[level.value - 1]?.cols || 1
  // 左右、宽窄都照站在柜子正面看的
  const room = face % 180 ? host.d : host.w, inFront = (l) => { const i = world.value.get(l.id); return i ? turn(i.x - host.x, i.z - host.z, -(host.rot + face)) : [0, 0] }
  const kids = onLevel.value.map((l) => ({ l, at: inFront(l), w: seenWidth(effectiveGeometry(l), face) })).sort((a, b) => a.at[0] - b.at[0] || a.l.id - b.l.id)
  const total = kids.reduce((n, k) => n + k.w, 0)
  if (total > room + 1e-6 && !confirm(`这一层的东西加起来有 ${Math.round(total * 100)} 厘米宽，「${host.name}」只有 ${Math.round(room * 100)} 厘米，排开后${cols > 1 ? '还是会叠着' : '会伸出去'}。继续吗？`)) return
  await props.edits.batch(`排开「${host.name}」第 ${level.value} 层`, spreadRow(room, cols, kids.map((k) => k.w)).map(({ slot, x }, i) => {
    const { l, at } = kids[i], [px, pz] = x == null ? [] : turn(x, at[1], face)
    return { id: l.id, patch: { geometry: { ...l.geometry, slot, ...(x != null && { x: round(px), z: round(pz) }) } } }
  }))
}

// ---- 镜头 ----
const svg = ref(null)
const box = ref({ w: 0, h: 0 })
const view = ref({ x: 0, z: 0, k: 40 })          // 画面中心在哪, 一米是多少像素
const X = (x) => (x - view.value.x) * view.value.k + box.value.w / 2
const Y = (z) => (z - view.value.z) * view.value.k + box.value.h / 2
function worldAt(ev) {
  const r = svg.value.getBoundingClientRect(), { x, z, k } = view.value
  return { x: x + (ev.clientX - r.left - r.width / 2) / k, z: z + (ev.clientY - r.top - r.height / 2) / k }
}
function zoom(factor, at = { ...view.value }) {
  whole = false
  const { x, z, k } = view.value, next = Math.max(8, Math.min(600, k * factor)), q = k / next
  view.value = { x: at.x + (x - at.x) * q, z: at.z + (z - at.z) * q, k: next }
}
let framed = null                                // 已经替哪个家取过景
let whole = false                                // 现在正看着全屋: 画面大小变了就重新摆满
function fitAll() {
  const rooms = shapes.value.filter((s) => s.isRoom), pts = (rooms.length ? rooms : shapes.value).flatMap((s) => s.outline)
  if (!box.value.w) return
  framed = props.activeHomeId ?? 0; whole = true
  if (!pts.length) { framed = null; view.value = { x: 0, z: 0, k: 50 }; return }
  // 让开上方的工具条、右边的缩放钮和浮着的面板
  const b = polygonBBox(pts), top = props.editable ? 64 : 0, side = 48 + (props.cover?.right || 0), foot = props.cover?.bottom || 0
  const k = Math.max(8, Math.min((box.value.w - 48 - side) / b.w, (box.value.h - 48 - top - foot) / b.d, 160))
  view.value = { x: b.cx + side / 2 / k, z: b.cz + (foot - top) / 2 / k, k }
}
// 从别处选中的东西如果在画面外, 把它挪进来
watch(() => props.selectedId, () => {
  const s = chosen.value
  if (!s || !box.value.w || drag.value) return
  const x = X(s.x), y = Y(s.z), side = props.cover?.right || 0, foot = props.cover?.bottom || 0
  if (x < 24 || y < 24 || x > box.value.w - side - 24 || y > box.value.h - foot - 24) {
    whole = false
    view.value = { ...view.value, x: s.x + side / 2 / view.value.k, z: s.z + foot / 2 / view.value.k }
  }
})
watch([shapes, () => props.activeHomeId], () => { if (framed !== (props.activeHomeId ?? 0)) fitAll() })

// ---- 手势 ----
const tool = ref(null)                           // null | 'room' | 'walls'
const drag = ref(null)
const cursor = ref({ x: 0, z: 0 })
const guides = ref([])
const corners = ref([])                          // 正在画的不规则房间: 已经点好的墙角
const fingers = new Map()
let pinch = null

function reset() { tool.value = null; corners.value = []; drag.value = null; guides.value = [] }
watch(() => props.editable, () => { reset(); if (whole) fitAll() })

function down(ev) {
  if (ev.button > 0) return
  svg.value.setPointerCapture?.(ev.pointerId)
  fingers.set(ev.pointerId, ev)
  if (fingers.size === 2) {                      // 第二根手指下来: 刚才那一下不算数, 改成缩放
    drag.value = null; guides.value = []; whole = false
    const [a, b] = [...fingers.values()]
    pinch = { gap: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), mid: worldAt({ clientX: (a.clientX + b.clientX) / 2, clientY: (a.clientY + b.clientY) / 2 }), k: view.value.k }
  }
  if (fingers.size > 1) return
  const p = worldAt(ev), hit = ev.target.closest?.('[data-role]')
  let role = hit?.dataset.role
  const start = { sx: ev.clientX, sy: ev.clientY, moved: false }
  cursor.value = p

  if (tool.value === 'room') { drag.value = { ...start, type: 'room', x0: toGrid(p.x), z0: toGrid(p.z), x: p.x, z: p.z }; return }
  if (tool.value) { drag.value = { ...start, type: 'point' }; return }

  let s = role ? byId.value.get(+hit.dataset.id) : nearest(p)
  // 靠墙的家具有一半压在"改墙长"的感应带里, 点到家具身上就算点家具
  if (role === 'edge' && hit.tagName === 'line') { const on = nearest(p, 0); if (on) { s = on; role = 'shape' } }
  if (props.editable && s) {
    if (role === 'spin') { drag.value = { ...start, type: 'spin', s, family: family(s.id), rot: s.rot }; return }
    if (role === 'edge') { drag.value = { ...start, type: 'edge', s, i: +hit.dataset.i }; return }
    if (role === 'corner') { drag.value = { ...start, type: 'corner', s, i: +hit.dataset.i, poly: s.polygon.map((c) => [...c]) }; return }
    // 房间要先选中才能拖, 不然想平移画面时总会把整间房拖走
    if (!s.isRoom || s.id === props.selectedId) {
      drag.value = { ...start, type: 'move', s, family: family(s.id), dx: s.x - p.x, dz: s.z - p.z, x: s.x, z: s.z }
      return
    }
  }
  drag.value = { ...start, type: 'pan', from: { ...view.value }, tap: s?.id ?? null }
}

function move(ev) {
  if (fingers.has(ev.pointerId)) fingers.set(ev.pointerId, ev)
  if (pinch) {
    const [a, b] = [...fingers.values()]
    if (!b) return                               // 先抬起了一根
    const k = Math.max(8, Math.min(600, pinch.k * Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) / Math.max(1, pinch.gap)))
    const r = svg.value.getBoundingClientRect()
    view.value = { k, x: pinch.mid.x - ((a.clientX + b.clientX) / 2 - r.left - r.width / 2) / k, z: pinch.mid.z - ((a.clientY + b.clientY) / 2 - r.top - r.height / 2) / k }
    return
  }
  const p = worldAt(ev), d = drag.value
  cursor.value = p
  if (!d) return
  if (!d.moved) {
    if (Math.hypot(ev.clientX - d.sx, ev.clientY - d.sy) < (ev.pointerType === 'touch' ? 8 : 4)) return
    d.moved = true
    if (d.type === 'pan') whole = false
    if (d.type === 'move' && d.s.id !== props.selectedId) emit('select', d.s.id)
  }
  if (d.type === 'pan') view.value = { ...d.from, x: d.from.x - (ev.clientX - d.sx) / d.from.k, z: d.from.z - (ev.clientY - d.sy) / d.from.k }
  else if (d.type === 'room') { d.x = toGrid(p.x); d.z = toGrid(p.z) }
  else if (d.type === 'move') {
    const to = snap(p.x + d.dx, p.z + d.dz, d.s, d.family)
    d.x = to.x; d.z = to.z; guides.value = to.guides
    d.host = d.s.isRoom ? null : hostAt(d.x, d.z, d.s.w * d.s.d, d.family, d.s)
  } else if (d.type === 'spin') {
    const a = mod360(Math.atan2(p.z - d.s.z, p.x - d.s.x) * 180 / Math.PI + 90), square = Math.round(a / 90) * 90
    d.rot = mod360(Math.abs(a - square) < 7 ? square : Math.round(a / 5) * 5)
  } else if (d.type === 'corner') {
    const at = turn(p.x - d.s.x, p.z - d.s.z, -d.s.rot), n = d.poly.length
    const before = d.poly[(d.i - 1 + n) % n], after = d.poly[(d.i + 1) % n]
    const along = [[after[0] - before[0], after[1] - before[1]]]
    const far = (q) => Math.hypot(q.p[0] - at[0], q.p[1] - at[1])
    const [a, b] = [snapPolygonStep(before, at, along, 7, GRID), snapPolygonStep(after, at, along, 7, GRID)]
    d.poly[d.i] = [...(b.snappedAngle != null && (a.snappedAngle == null || far(b) < far(a)) ? b : a).p]
  }
}

async function up(ev) {
  fingers.delete(ev.pointerId)
  if (pinch) { if (!fingers.size) pinch = null; return }
  const d = drag.value
  drag.value = null; guides.value = []
  if (!d || ev.type === 'pointercancel') return
  if (d.type === 'pan') { if (!d.moved) emit('select', d.tap) }
  else if (d.type === 'room') {
    const w = Math.abs(d.x - d.x0), dd = Math.abs(d.z - d.z0)
    if (w >= 0.6 && dd >= 0.6) { tool.value = null; await addRoom({ x: round((d.x + d.x0) / 2), z: round((d.z + d.z0) / 2), w: round(w), d: round(dd) }) }
    else notify('按住再拖开，拖到房间那么大')
  } else if (d.type === 'point') addCorner()
  else if (d.type === 'edge') { if (!d.moved) resizeEdge(d.s, d.i) }
  else if (!d.moved) { if (d.s.id !== props.selectedId) emit('select', d.s.id) }
  else {
    const s = byId.value.get(d.s.id) || d.s      // 拖的这会儿别处可能改过它
    if (d.type === 'move') await place(s, d.x, d.z, s.rot, d.host)
    else if (d.type === 'spin') await place(s, s.x, s.z, d.rot)
    else if (String(s.polygon) !== String(d.s.polygon)) notify('这间房的形状刚刚变过，请再拖一次')
    else await saveWalls(s, d.poly)
  }
}
function wheel(ev) { zoom(Math.exp(-Math.max(-120, Math.min(120, ev.deltaY)) * 0.0022), worldAt(ev)) }

// 小东西不好点中: 点在旁边十来个像素以内也算
function nearest(p, within = 14) {
  let best = null, least = within / view.value.k + 1e-6
  for (const s of shapes.value) {
    if (s.isRoom || dimmed.value.has(s.id)) continue
    const [x, z] = turn(p.x - s.x, p.z - s.z, -s.rot)
    const far = Math.hypot(Math.max(0, Math.abs(x) - s.w / 2), Math.max(0, Math.abs(z) - s.d / 2))
    if (far < least) { least = far; best = s }
  }
  return best
}

const inRoom = (i) => !i || i.loc.kind === 'room' || i.loc.kind === 'home'
// 房间里离地的东西有两种: 搁在别的家具上面的 (电视、微波炉), 底下空着、挂在墙上的 (空调、吊柜)
const standsOn = (me) => shapes.value.some((s) => !s.isRoom && s.id !== me.id && Math.abs(s.y + world.value.get(s.id).geo.h - me.y) < 0.03 && pointInPolygon(me.x, me.z, s.outline))
const hangs = (me) => me.y > 0.1 && inRoom(world.value.get(me.loc.parent_id)) && !standsOn(me)

// 这个点落在谁里面: 取最小的那个。比自己还小的柜子装不下。本来就在这个柜子里的, 没拖出去就还在里面
function hostAt(x, z, area, skip, me) {
  const roomsOnly = LOOSE.test(me.kind) || hangs(me)
  return smallestAt(x, z, (s) => !skip.has(s.id) && (s.isRoom || s.id === me.loc.parent_id || (!roomsOnly && s.w * s.d >= area)))
}
function smallestAt(x, z, fits) {
  let host = null
  for (const s of shapes.value) {
    if (!s.holds || dimmed.value.has(s.id) || !fits(s) || !pointInPolygon(x, z, s.outline)) continue
    if (!host || s.w * s.d < host.w * host.d) host = s
  }
  return host
}

// 吸附: 家具对着所在房间的墙和旁边的家具, 房间对着别的房间。都没靠近就落在 5 厘米的格子上
const span = (s) => (s.rot % 180 ? [s.d, s.w] : [s.w, s.d])
function snap(x, z, me, skip) {
  const lines = { x: [], z: [] }
  for (const s of shapes.value) {
    if (skip.has(s.id) || dimmed.value.has(s.id)) continue
    if (s.isRoom ? !me.isRoom && !pointInPolygon(x, z, s.outline) : me.isRoom || s.rot % 90 || Math.hypot(s.x - x, s.z - z) > 3) continue
    s.outline.forEach((a, i) => {
      const b = s.outline[(i + 1) % s.outline.length]
      if (Math.abs(a[0] - b[0]) < 0.01) lines.x.push(a[0])
      if (Math.abs(a[1] - b[1]) < 0.01) lines.z.push(a[1])
    })
  }
  const [w, d] = me.rot % 90 ? [0, 0] : span(me), marks = []
  const pull = (axis, c, half) => {
    let by = null, least = Math.min(0.15, 9 / view.value.k), at = 0
    for (const l of lines[axis]) for (const side of [c - half, c + half]) if (Math.abs(l - side) < least) { least = Math.abs(l - side); by = l - side; at = l }
    if (by == null) return toGrid(c)
    marks.push({ axis, at })
    return c + by
  }
  return { x: pull('x', x, w / 2), z: pull('z', z, d / 2), guides: marks }
}

// ---- 存 ----
// 看到的位置就是要存的位置: 换算到(新的)上级里面去。host 为 undefined 表示没挪地方, 只是转了方向
const place = (s, ...how) => props.edits.update(s.loc.id, patchFor(s, ...how))
function patchFor(s, x, z, rot, host) {
  const { loc } = s, moved = host !== undefined, from = world.value.get(loc.parent_id)
  let parent = from
  if (moved && !s.isRoom && host?.id !== parent?.loc.id) {
    if (host) parent = world.value.get(host.id)
    else while (parent && parent.loc.kind !== 'room' && parent.loc.parent_id) parent = world.value.get(parent.loc.parent_id)   // 拖到屋外: 还算原来那间房的
  }
  const changed = (parent?.loc.id ?? null) !== (loc.parent_id ?? null)
  const [lx, lz] = parent ? turn(x - parent.x, z - parent.z, -parent.rotDeg) : [x, z]
  const own = effectiveGeometry(loc), g = { ...loc.geometry, w: own.w, h: own.h, d: own.d, y: own.y, x: round(lx), z: round(lz), rot: round(mod360(rot - (parent?.rotDeg || 0))) }
  if (moved) g.slot = 0
  else if (!s.isRoom && inRoom(parent)) g.faced = s.face
  if (moved && !s.isRoom && inRoom(parent)) {
    g.level = 0
    if (!inRoom(from) || standsOn(s)) g.y = HANGS[s.kind] || 0          // 从柜子里、柜面上拿下来的放到地上 (电视改挂墙上); 本来就挂着的还挂那么高
    else if (changed) g.y = round(s.y - (parent?.y || 0))
  } else if (changed) {
    const above = goesOnTop(s.kind, parent.geo.h) || (!own.level && s.y - parent.y > parent.geo.h - 0.03)          // 本来就搁得比它高的, 也放到它顶上
    g.level = above || parent.geo.levels < 2 ? 0 : Math.min(own.level || 1, parent.geo.levels)
    g.y = round(above ? parent.geo.h : defaultChildY(asDrawn(parent), g.level))
  }
  if (moved && !s.isRoom && !inRoom(parent)) g.slot = cellOf(parent, g.level, g.x, g.z)
  return changed ? { geometry: g, parent_id: parent?.loc.id ?? null } : { geometry: g }
}
const asDrawn = (i) => i && { ...i.loc, kind: i.loc.shape || i.loc.kind }
// 落在这一层的第几格 (站在柜子正面从左数)。没隔开的层是 0
function cellOf({ geo, loc }, level, x, z) {
  const cols = geo.tiers?.[level - 1]?.cols || 1, face = scene.value.face.get(loc.id) || 0
  return cols > 1 ? cellAt(face % 180 ? geo.d : geo.w, cols, turn(x, z, -face)[0]) : 0
}

// 画在墙外的算哪个家的: 正看着的那个; 几个家都摆在眼前时, 算离得最近的
function homeNear(x, z) {
  if (props.activeHomeId != null) return props.activeHomeId
  const far = (s) => Math.hypot(s.x - x, s.z - z)
  const near = shapes.value.filter((s) => s.isRoom && homeOf(s.loc) != null).sort((a, b) => far(a) - far(b))[0]
  return near ? homeOf(near.loc) : props.locations.find((l) => l.kind === 'home')?.id ?? null
}
async function addRoom(shape) {
  const home = homeNear(shape.x, shape.z), w = world.value.get(home)
  const [x, z] = w ? turn(shape.x - w.x, shape.z - w.z, -w.rotDeg) : [shape.x, shape.z]
  const made = await props.edits.create({ name: freshName(props.locations, '房间'), kind: 'room', parent_id: home, geometry: { ...shape, x: round(x), y: 0, z: round(z), h: catalogFor('room').h, rot: mod360(-(w?.rotDeg || 0)) } })
  if (made) emit('select', made.id)
}

// 不规则房间: 一个墙角一个墙角地点, 点回第一个就围起来。横平竖直、和前面的墙平行时会自动对齐
const nextCorner = computed(() => {
  const pts = corners.value, last = pts[pts.length - 1]
  if (tool.value !== 'walls') return null
  if (!last) return { p: [toGrid(cursor.value.x), toGrid(cursor.value.z)] }
  return snapPolygonStep(last, [cursor.value.x, cursor.value.z], pts.slice(1).map((b, i) => [b[0] - pts[i][0], b[1] - pts[i][1]]), 7, GRID)
})
const closing = computed(() => corners.value.length >= 3 && nextCorner.value && Math.hypot(cursor.value.x - corners.value[0][0], cursor.value.z - corners.value[0][1]) * view.value.k < 18)
function addCorner() {
  if (closing.value) return closeWalls()
  corners.value = [...corners.value, [...nextCorner.value.p]]
}
async function closeWalls() {
  const pts = cleanPolygon(corners.value, 0.05, 0.015), b = polygonBBox(pts)
  reset()
  if (pts.length < 3 || b.w < 0.5 || b.d < 0.5) return notify('墙角太少或者挨得太近，围不成一间房')
  if (polygonIsSelfIntersecting(pts) && !confirm('有两面墙交叉了，画出来可能不对。还是要保存吗？')) return
  await addRoom({ x: round(b.cx), z: round(b.cz), w: round(b.w), d: round(b.d), polygon: pts.map(([x, z]) => [round(x - b.cx), round(z - b.cz)]) })
}

// 改了墙角以后房间的中心会变, 屋里的家具是相对中心记的, 要反着补回去才不会跟着跑
async function saveWalls(s, poly) {
  const pts = cleanPolygon(poly, 0.05, 0.015), b = polygonBBox(pts)
  if (pts.length < 3 || !b) return
  if (polygonIsSelfIntersecting(pts) && !confirm('有两面墙交叉了，画出来可能不对。还是要保存吗？')) return
  const old = s.loc.geometry, [dx, dz] = turn(b.cx, b.cz, old.rot || 0)
  const geometry = { ...old, x: round((+old.x || 0) + dx), z: round((+old.z || 0) + dz), w: round(b.w), d: round(b.d), polygon: pts.map(([x, z]) => [round(x - b.cx), round(z - b.cz)]) }
  const kids = Math.hypot(b.cx, b.cz) < 0.001 ? [] : props.locations.filter((l) => l.parent_id === s.id && !l.auto && Number.isFinite(l.geometry?.x))
  await props.edits.batch(`改「${s.name}」的形状`, [
    { id: s.id, patch: { geometry } },
    ...kids.map((l) => ({ id: l.id, patch: { geometry: { ...l.geometry, x: round(l.geometry.x - b.cx), z: round((+l.geometry.z || 0) - b.cz) } } })),
  ])
}
// 直接填一面墙的长度。后面的墙角跟着平移, 直到遇上一面平行的墙, 由它来伸缩 —— 直角还是直角
function resizeEdge(s, i) {
  const poly = s.polygon, n = poly.length, a = poly[i], b = poly[(i + 1) % n]
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]), u = [(b[0] - a[0]) / len, (b[1] - a[1]) / len]
  const answer = prompt('这面墙有多长？（厘米）', String(Math.round(len * 1000) / 10))
  if (answer == null) return
  const to = parseFloat(answer) / 100
  if (!(to >= 0.1)) return notify('墙长至少要 10 厘米')
  const next = poly.map((c) => [...c]), by = to - len
  for (let k = 1; k < n; k++) {
    const j = (i + k) % n, q = poly[(j + 1) % n], e = [q[0] - poly[j][0], q[1] - poly[j][1]]
    next[j] = [round(poly[j][0] + u[0] * by), round(poly[j][1] + u[1] * by)]
    if (Math.abs(u[0] * e[1] - u[1] * e[0]) / Math.hypot(...e) < 0.05) break
  }
  saveWalls(s, next)
}

// ---- 从目录里拖过来的家具 ----
// 和 3D 里一样: 靠近墙就背过去贴上, 靠近别的就对齐, 不会出屋; 小件拖到柜子上就放进去
const aimed = ref(null)                          // { p: 看到的样子 (同 placing.js 的 piece), host: 放进哪件家具, room }
const asPiece = (s) => {
  const { geo } = world.value.get(s.id), across = s.face % 180 !== 0
  return { id: s.id, kind: s.kind, name: s.name, x: s.x, y: s.y, z: s.z, rot: mod360(s.rot + s.face), w: across ? geo.d : geo.w, h: geo.h, d: across ? geo.w : geo.d }
}
function aim(entry, ev) {
  if (!entry) { aimed.value = null; return false }
  const { kind, geometry: g } = entry, at = worldAt(ev), was = aimed.value, tops = /^(tv|stove)$/.test(kind)
  const host = smallestAt(at.x, at.z, (s) => !s.isRoom && (holds(s.loc, kind) || (tops && goesOnTop(kind, world.value.get(s.id).geo.h))))
  const far = (s) => (pointInPolygon(at.x, at.z, s.outline) ? 0 : fromWalls(at.x, at.z, s.outline))
  const room = shapes.value.filter((s) => s.isRoom).sort((a, b) => far(a) - far(b))[0]
  if (!room) { aimed.value = null; return false }
  const from = { kind, x: at.x, y: room.y + (g.y ?? HANGS[kind] ?? 0), z: at.z, rot: mod360(room.rot), w: g.w, h: g.h, d: g.d }
  const others = shapes.value.filter((s) => s.loc.parent_id === room.id).map(asPiece)
  const { wall, guides: _, ...p } = host ? from : slide(from, at, { poly: room.outline, others, reach: Math.min(0.2, 12 / view.value.k), held: was?.room === room ? was.wall : null })
  aimed.value = { p, host, room, wall }
  return true
}
async function drop(entry, ev) {
  if (!aimed.value && !aim(entry, ev)) return
  const { p, host, room } = aimed.value
  aimed.value = null
  const payload = host ? newPiece(props.locations, entry, host.id)
    : { name: freshName(props.locations, entry.name), kind: entry.kind, parent_id: room.id, geometry: asStored(p, entry.geometry, world.value.get(room.id)) }
  if (host && levelHost.value?.id === host.id && level.value) Object.assign(payload.geometry, { level: level.value, slot: 0, y: round(defaultChildY(asDrawn(world.value.get(host.id)), level.value)) })
  const made = await props.edits.create(payload)
  if (made) emit('select', made.id)
}
// 连着点几下就转几下: 轮到存的时候再看它现在朝哪边
function spinRight() {
  const { id } = chosen.value
  return props.edits.update(id, () => { const s = byId.value.get(id); return patchFor(s, s.x, s.z, s.rot + 90) })
}

// ---- 画的时候要用的 ----
function poseOf(s) {
  const d = drag.value, own = `translate(${s.x} ${s.z}) rotate(${s.rot})`
  if (!d?.moved || !d.family?.has(s.id)) return own
  const me = byId.value.get(d.s.id) || d.s
  return `${d.type === 'move' ? `translate(${d.x - me.x} ${d.z - me.z})` : `rotate(${d.rot - me.rot} ${me.x} ${me.z})`} ${own}`
}
const points = (list) => list.map((p) => `${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join(' ')
const spotOn = (p, x, z) => { const q = turn(x * p.w / 2, z * p.d / 2, p.rot); return [p.x + q[0], p.z + q[1]] }
const corners4 = (p) => [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, z]) => spotOn(p, x, z))
// 正面画粗一点, 拖着的时候看得出朝哪边
function frontOf(p) { const [a, b] = [spotOn(p, -0.8, 1), spotOn(p, 0.8, 1)]; return { x1: X(a[0]), y1: Y(a[1]), x2: X(b[0]), y2: Y(b[1]) } }

const mark = computed(() => {
  const s = chosen.value, d = drag.value
  if (!s) return null
  const mine = d?.moved && d.s?.id === s.id ? d : {}
  const x = mine.x ?? s.x, z = mine.z ?? s.z, rot = mine.rot ?? s.rot, poly = mine.poly || s.polygon || rectPolygon(s.w, s.d)
  const out = (p) => { const q = turn(p[0], p[1], rot); return [x + q[0], z + q[1]] }
  // 旋转把手长在最靠后的那条边上
  const back = poly.map((a, i) => { const b = poly[(i + 1) % poly.length]; return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] }).sort((a, b) => a[1] - b[1])[0]
  const rim = poly.map(out), top = out(back), away = turn(0, -1, rot), reach = s.polygon ? 38 : 30
  const mid = [rim.reduce((n, p) => n + p[0], 0) / rim.length, rim.reduce((n, p) => n + p[1], 0) / rim.length]
  const edges = !s.polygon ? [] : rim.map((a, i) => {
    const b = rim[(i + 1) % rim.length], len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1
    let n = [(b[1] - a[1]) / len, (a[0] - b[0]) / len]
    const c = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
    if (n[0] * (c[0] - mid[0]) + n[1] * (c[1] - mid[1]) < 0) n = [-n[0], -n[1]]
    return { a, b, text: Math.round(len * 100), x: X(c[0]) + n[0] * 18, y: Y(c[1]) + n[1] * 14 }
  })
  return { s, rim, edges, foot: [X(top[0]), Y(top[1])], knob: [X(top[0]) + away[0] * reach, Y(top[1]) + away[1] * reach] }
})

// 房间名写在屋里最空的地方, 不压着家具, 也不压着墙
const fromWalls = (x, z, poly) => Math.min(...poly.map(([ax, az], i) => {
  const [bx, bz] = poly[(i + 1) % poly.length], dx = bx - ax, dz = bz - az
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1)))
  return Math.hypot(x - ax - dx * t, z - az - dz * t)
}))
const roomSpots = computed(() => new Map(shapes.value.filter((s) => s.isRoom).map((s) => {
  const inside = shapes.value.filter((o) => o.loc.parent_id === s.id), b = polygonBBox(s.outline)
  let best = [s.x, s.z], top = -Infinity
  for (let i = 1; i < 12; i++) for (let j = 1; j < 12; j++) {
    const x = b.cx + (i / 12 - 0.5) * b.w, z = b.cz + (j / 12 - 0.5) * b.d
    if (!pointInPolygon(x, z, s.outline)) continue
    let gap = Math.min(...[-0.4, 0, 0.4].map((e) => (pointInPolygon(x + e, z, s.outline) ? fromWalls(x + e, z, s.outline) : -0.4) - 0.1), 0.8)
    for (const o of inside) {
      const [w, d] = span(o), dx = Math.abs(x - o.x) - w / 2 - 0.4, dz = Math.abs(z - o.z) - d / 2 - 0.12
      gap = Math.min(gap, dx < 0 && dz < 0 ? Math.max(dx, dz) : Math.hypot(Math.max(0, dx), Math.max(0, dz)))
    }
    const score = gap - 0.06 * Math.hypot(x - b.cx, z - b.cz)
    if (score > top) { top = score; best = [x, z] }
  }
  return [s.id, best]
})))

const widthOf = (text, size) => [...text].reduce((n, c) => n + (c.charCodeAt(0) > 255 ? size : size * 0.58), 0)
const labels = computed(() => {
  const used = [], out = [], { k } = view.value, d = drag.value
  const put = (s, x, y, size, cls) => {
    const w = widthOf(s.name, size) / 2 + 3, b = [x - w, y - size * 0.7, x + w, y + size * 0.7]
    if (s.id !== props.selectedId && used.some((u) => b[0] < u[2] && b[2] > u[0] && b[1] < u[3] && b[3] > u[1])) return
    used.push(b); out.push({ id: s.id, text: s.name, x, y, size, cls })
  }
  const rank = (s) => (s.id === props.selectedId ? 0 : s.isRoom ? 1 : 2)
  const list = shapes.value.filter((s) => !dimmed.value.has(s.id) && !(d?.moved && d.family?.has(s.id)))
  for (const s of [...list].sort((a, b) => rank(a) - rank(b) || b.w * b.d - a.w * a.d)) {
    if (s.isRoom) { const [x, z] = roomSpots.value.get(s.id); put(s, X(x), Y(z), 13, 'room'); continue }
    // 柜子里的盒子平时不写名字, 选中了那个柜子、或者放得够大再写
    const parent = byId.value.get(s.loc.parent_id)
    if (parent && !parent.isRoom && k < 170 && s.id !== props.selectedId && parent.id !== levelHost.value?.id && parent.id !== props.selectedId) continue
    const [w, h] = span(s), fits = widthOf(s.name, 12) + 8 <= w * k && h * k >= 20
    if (w * k < 10 && s.id !== props.selectedId) continue
    put(s, X(s.x), fits ? Y(s.z) : Y(s.z + h / 2) + 11, 12, '')
  }
  return out
})
const ghost = computed(() => {
  const d = drag.value
  if (d?.type !== 'room' || !d.moved) return null
  const w = Math.abs(d.x - d.x0), h = Math.abs(d.z - d.z0)
  return { x: X(Math.min(d.x, d.x0)), y: Y(Math.min(d.z, d.z0)), w: w * view.value.k, h: h * view.value.k, text: `${w.toFixed(2)} × ${h.toFixed(2)} 米` }
})

// ---- 键盘 ----
let awake = true
function onKey(ev) {
  if (!awake || !box.value.w || /^(INPUT|TEXTAREA|SELECT)$/.test(ev.target?.tagName) || ev.metaKey || ev.ctrlKey || ev.altKey) return
  if (ev.key === 'Escape' && !ev.defaultPrevented) {
    if (tool.value) reset(); else if (props.selectedId != null) emit('select', null); else return
    return ev.preventDefault()
  }
  if (!props.editable) return
  if (tool.value === 'walls') {
    if (ev.key === 'Enter' && corners.value.length >= 3) closeWalls()
    if (ev.key === 'Backspace') corners.value = corners.value.slice(0, -1)
  } else if (chosen.value && (ev.key === 'Delete' || ev.key === 'Backspace')) {
    props.edits.remove(chosen.value.id).then((ok) => { if (ok) emit('select', null) })
  } else if (chosen.value && ev.key.toLowerCase() === 'r') spinRight()
}
let watcher = null
onMounted(() => {
  window.addEventListener('keydown', onKey)
  watcher = new ResizeObserver(([e]) => {
    const { width: w, height: h } = e.contentRect
    box.value = { w, h }
    if (w && (whole || framed !== (props.activeHomeId ?? 0))) fitAll()        // 看不见的时候换过家, 露出来再取景
  })
  watcher.observe(svg.value)
})
onActivated(() => { awake = true })
onDeactivated(() => { awake = false; fingers.clear(); pinch = null; reset() })
onBeforeUnmount(() => { window.removeEventListener('keydown', onKey); watcher?.disconnect() })
defineExpose({ fitAll, aim, drop, draw: (kind) => { tool.value = kind } })
</script>

<template>
  <div class="plan">
    <svg ref="svg" class="block h-full w-full touch-none select-none" role="group" aria-label="平面图"
         :style="{ cursor: tool ? 'crosshair' : drag?.type === 'pan' && drag.moved ? 'grabbing' : 'default' }"
         @pointerdown="down" @pointermove="move" @pointerup="up" @pointercancel="up" @wheel.prevent="wheel">
      <g :transform="`translate(${X(0)} ${Y(0)}) scale(${view.k})`">
        <g v-for="s in shapes" :key="s.id" :transform="poseOf(s)" :opacity="dimmed.has(s.id) ? 0.18 : 1"
           :pointer-events="dimmed.has(s.id) ? 'none' : undefined">
          <polygon v-if="s.isRoom" class="floor" data-role="shape" :data-id="s.id"
                   :points="(s.polygon || rectPolygon(s.w, s.d)).join(' ')" :style="s.tint && { fill: `color-mix(in srgb, ${s.tint} 16%, #fff)` }" />
          <template v-else>
            <rect class="piece" data-role="shape" :data-id="s.id" :x="-s.w / 2" :y="-s.d / 2" :width="s.w" :height="s.d" rx="0.03"
                  :style="s.tint && { fill: `color-mix(in srgb, ${s.tint} 34%, #fff)` }" />
            <path v-if="s.glyph" class="glyph" :d="s.glyph" :transform="`rotate(${s.face})`" />
          </template>
        </g>
      </g>

      <polygon v-if="drag?.host" class="host" :points="points(drag.host.outline)" />
      <text v-for="l in labels" :key="l.id" data-role="shape" :data-id="l.id" :class="['name', l.cls]" :x="l.x" :y="l.y" :font-size="l.size">{{ l.text }}</text>

      <g v-if="mark">
        <polygon class="rim" :points="points(mark.rim)" />
        <template v-if="editable">
          <g v-for="(e, i) in mark.edges" :key="i">
            <line class="wall" data-role="edge" :data-id="mark.s.id" :data-i="i" :x1="X(e.a[0])" :y1="Y(e.a[1])" :x2="X(e.b[0])" :y2="Y(e.b[1])" />
            <text class="size" data-role="edge" :data-id="mark.s.id" :data-i="i" :x="e.x" :y="e.y">{{ e.text }}</text>
          </g>
          <line class="stem" :x1="mark.foot[0]" :y1="mark.foot[1]" :x2="mark.knob[0]" :y2="mark.knob[1]" />
          <circle class="knob" :cx="mark.knob[0]" :cy="mark.knob[1]" r="7" />
          <circle class="grip cursor-grab" data-role="spin" :data-id="mark.s.id" :cx="mark.knob[0]" :cy="mark.knob[1]" r="20" />
          <template v-if="mark.s.polygon">
            <g v-for="(p, i) in mark.rim" :key="'c' + i">
              <circle class="knob" :cx="X(p[0])" :cy="Y(p[1])" r="6" />
              <circle class="grip cursor-move" data-role="corner" :data-id="mark.s.id" :data-i="i" :cx="X(p[0])" :cy="Y(p[1])" r="18" />
            </g>
          </template>
        </template>
      </g>

      <template v-for="g in guides" :key="g.axis">
        <line v-if="g.axis === 'x'" class="guide" :x1="X(g.at)" :x2="X(g.at)" y1="0" :y2="box.h" />
        <line v-else class="guide" x1="0" :x2="box.w" :y1="Y(g.at)" :y2="Y(g.at)" />
      </template>

      <g v-if="aimed" pointer-events="none">
        <polygon v-if="aimed.host" class="host" :points="points(aimed.host.outline)" />
        <polygon class="host" :points="points(corners4(aimed.p))" />
        <line class="front" v-bind="frontOf(aimed.p)" />
      </g>
      <g v-if="ghost">
        <rect class="host" :x="ghost.x" :y="ghost.y" :width="ghost.w" :height="ghost.h" />
        <text class="size" :x="ghost.x + ghost.w / 2" :y="ghost.y + ghost.h / 2">{{ ghost.text }}</text>
      </g>
      <g v-if="nextCorner" pointer-events="none">
        <polyline class="rim" :points="points(corners)" />
        <line v-if="corners.length" class="guide" :x1="X(corners[corners.length - 1][0])" :y1="Y(corners[corners.length - 1][1])"
              :x2="X(closing ? corners[0][0] : nextCorner.p[0])" :y2="Y(closing ? corners[0][1] : nextCorner.p[1])" />
        <circle v-for="(p, i) in corners" :key="i" class="knob" :cx="X(p[0])" :cy="Y(p[1])" :r="i === 0 && corners.length >= 3 ? 10 : 5" />
      </g>
    </svg>

    <div class="tools">
      <template v-if="editable && !tool">
        <MoreMenu text="画房间" icon="room" kind="btn-secondary">
          <button type="button" @click="tool = 'room'"><Icon name="empty" />拖一个长方形</button>
          <button type="button" @click="tool = 'walls'"><Icon name="edit" />沿着墙角画</button>
        </MoreMenu>
        <button v-if="chosen && !chosen.isRoom" type="button" class="btn btn-secondary" @click="spinRight"><Icon name="rotate" />转 90°</button>
      </template>
      <div v-if="levelHost && !tool" class="seg" role="group" :aria-label="`只看「${levelHost.name}」的某一层`">
        <button type="button" :aria-pressed="!level" @click="level = 0">全部层</button>
        <button v-for="i in levelHost.levels" :key="i" type="button" :aria-pressed="level === i" @click="level = i">{{ i }} 层</button>
      </div>
      <button v-if="editable && !tool && level && onLevel.length > 1" type="button" class="btn btn-secondary" @click="spread">把这层排开</button>
    </div>
    <div class="zoom">
      <button type="button" class="btn btn-secondary btn-icon" aria-label="放大" @click="zoom(1.4)"><Icon name="plus" /></button>
      <button type="button" class="btn btn-secondary btn-icon" aria-label="缩小" @click="zoom(1 / 1.4)"><Icon name="minus" /></button>
      <button type="button" class="btn btn-secondary btn-icon" aria-label="看全屋" title="看全屋" @click="fitAll"><Icon name="frame" /></button>
      <slot name="tools" />
    </div>
    <div v-if="tool" class="hintbar" role="status">
      <span v-if="tool === 'room'">按住拖出房间的大小</span>
      <span v-else>{{ corners.length < 3 ? '沿着墙，依次点每个墙角' : '点回第一个墙角就围好了' }}</span>
      <template v-if="tool === 'walls' && corners.length">
        <button type="button" class="btn btn-ghost" @click="corners = corners.slice(0, -1)">退一步</button>
        <button v-if="corners.length >= 3" type="button" class="btn btn-ghost" @click="closeWalls">围好</button>
      </template>
      <button type="button" class="btn btn-ghost" @click="reset">取消</button>
    </div>
  </div>
</template>

<style scoped>
.plan { @apply relative h-full min-h-0 overflow-hidden bg-slate-100; }
.floor { fill: #fff; stroke: theme('colors.slate.600'); stroke-width: 0.1; stroke-linejoin: miter; }
.piece { fill: theme('colors.slate.50'); stroke: theme('colors.slate.500'); stroke-width: 1.25; vector-effect: non-scaling-stroke; }
.glyph { fill: none; stroke: theme('colors.slate.400'); stroke-width: 1; vector-effect: non-scaling-stroke; pointer-events: none; }
.piece:hover { stroke: theme('colors.slate.900'); }
.name { fill: theme('colors.slate.900'); text-anchor: middle; dominant-baseline: central; paint-order: stroke; stroke: #fff; stroke-width: 3; stroke-linejoin: round; }
.name.room { fill: theme('colors.slate.600'); font-weight: 600; }
.rim { fill: none; stroke: theme('colors.indigo.600'); stroke-width: 2; stroke-linejoin: round; pointer-events: none; }
.wall { stroke: transparent; stroke-width: 22; cursor: pointer; }
.size { fill: theme('colors.indigo.700'); font-size: 12px; font-weight: 500; text-anchor: middle; dominant-baseline: central; paint-order: stroke; stroke: #fff; stroke-width: 4; cursor: pointer; }
.stem { stroke: theme('colors.indigo.600'); stroke-width: 1.5; pointer-events: none; }
.knob { fill: #fff; stroke: theme('colors.indigo.600'); stroke-width: 2; pointer-events: none; }
.grip { fill: transparent; }
.guide { stroke: theme('colors.indigo.600'); stroke-width: 1; stroke-dasharray: 5 4; pointer-events: none; }
.host { fill: theme('colors.indigo.600'); fill-opacity: 0.08; stroke: theme('colors.indigo.600'); stroke-width: 2; pointer-events: none; }
.front { stroke: theme('colors.indigo.600'); stroke-width: 4; stroke-linecap: round; }
.tools { @apply pointer-events-none absolute left-3 right-16 top-3 flex flex-wrap items-center gap-2; }
.tools > * { pointer-events: auto; }
.tools > .seg { @apply bg-slate-200; }          /* 压在图上: 底色不能透 */
.zoom { @apply absolute top-3 flex flex-col gap-2; right: calc(.75rem + var(--side, 0px)); }
.hintbar { @apply absolute left-3 top-3 flex max-w-[calc(100%-5rem)] flex-wrap items-center gap-x-1 rounded-xl border border-slate-200 bg-white py-1 pl-4 pr-1 text-sm text-slate-900; }
</style>
