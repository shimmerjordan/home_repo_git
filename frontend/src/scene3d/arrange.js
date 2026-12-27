// 在 3D 画面里直接摆家具: 按住就拖, 靠近墙自己背过去贴上; 选中以后地上有转盘、头顶有升降把手、
// 四周标着离墙多远, 点数字还能直接填。
//
// 鼠标按在家具上就是拖家具, 按在空地上是转视角。手指要先点选中再拖, 或者在家具上按住一会儿 —— 免得
// 想转个视角却把柜子挪走了。拖的时候只挪画面里的节点, 松手才把结果交出去存。
import * as THREE from 'three'
import { PATHS } from '../components/icons.js'
import { HANGS, turn, wallsOf } from '../composables/autoLayout.js'
import {
  asStored, clash, forget, gaps, hang, isSmall, keepInside, norm, resize, ridersOf, riding, rise, shift, slide, spin, standsOn, stretch, taller, toWall, touching, wallHit,
} from '../composables/placing.js'
import { levelY, pointInPolygon } from '../composables/sceneLayout.js'

const RAD = Math.PI / 180
const HOLD_MS = 320                     // 手指按住多久算"拿起来"
const GRAB = 22                         // 选中的那件再小, 中间这么大一块 (像素, 半径) 也留给手指, 不放别的
const HUNG = 0.5                        // 离地超过这么多、又没有东西托着, 就当挂在墙上: 沿着墙面上下左右拖
const SIDES = ['left', 'right', 'back', 'front']
const FACING = { left: '左边', right: '右边', back: '后面', front: '前面' }
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))
const cm = (m) => String(Math.round(m * 1000) / 10)
const icon = (name) => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${PATHS[name]}"/></svg>`

// cast(x, y) → 从镜头穿过屏幕上这一点的射线。onChange(changes) → Promise: 存好并且换上新数据以后才算完
// restore() = 没存上, 照原来的数据重画。idle() = 放下了, 什么都没改。
// onDrag(true | false) = 真的拖动起来了、放下了。onCancel(id) = 从目录里拖进来的那件不要了
export function createArranger({ host, canvas, camera, seen, controls, stage, pickAt, cast, redraw, halt, restore, idle, onSelect, onChange, onDrag, onCancel }) {
  const layer = document.createElement('div')
  layer.className = 'arr'
  layer.innerHTML = `<svg class="arr-lines" aria-hidden="true">${['drop', 'foot', 'halo', 'ring', 'gap', 'guide'].map((k) => `<path class="arr-${k}" />`).join('')}</svg>`
  const line = Object.fromEntries([...layer.querySelectorAll('path')].map((el) => [el.getAttribute('class').slice(4), el]))
  const knobs = {}, nums = {}
  for (const [key, name] of [['turn', 'rotate'], ['lift', 'updown'], ['grip', 'move'], ...[...SIDES, 'top'].map((k) => [k, ''])]) {
    const el = knobs[key] = document.createElement('div')
    el.className = `arr-knob${name ? '' : ' arr-dot'}`
    el.innerHTML = name ? icon(name) : ''
    el.addEventListener('pointerdown', (e) => {
      if (e.button > 0 || drag || !rec) return
      e.preventDefault(); e.stopPropagation()
      el.setPointerCapture(e.pointerId)
      start(rec, key === 'grip' ? 'room' : key, e)
    })
  }
  for (const key of [...SIDES, 'y', 'w', 'd', 'h']) {
    const el = nums[key] = document.createElement('button')
    el.type = 'button'
    el.className = 'arr-num'
    el.addEventListener('click', () => ask(key))
  }
  const tip = document.createElement('div')
  tip.className = 'arr-tip'
  tip.setAttribute('role', 'status')
  const input = Object.assign(document.createElement('input'), { className: 'arr-input', inputMode: 'decimal', autocomplete: 'off', hidden: true })
  layer.append(...Object.values(knobs), ...Object.values(nums), tip, input)
  host.append(layer)

  let on = false, sizing = false, snapping = true, alt = false
  let chosen = null, rec = null, pose = null       // 选中的是谁, 它在画面里的记录和眼下的样子
  let press = null, drag = null, saving = 0
  let around = null                                // 选中的那件离四周多远、和谁叠着了

  // ---------- 场景里有什么 ----------
  const rooms = () => [...stage.recs.values()].filter((r) => r.isRoom)
  const roomInfo = (r) => ({ id: r.id, rec: r, poly: r.outline, y: r.info.y, h: r.info.geo.h || 2.7 })
  const inside = (r) => !!r.parent && !r.parent.isRoom        // 在别的家具里面或上面
  function family(r, out = new Set()) { out.add(r.id); r.kids.forEach((k) => family(k, out)); return out }
  // 同一间房里直接摆着的东西 (房间就看别的房间)
  function others(r, room, skip) {
    const list = [...stage.recs.values()].filter((o) => !skip.has(o.id) && (r.isRoom ? o.isRoom : !o.isRoom && !inside(o) && o.room === room))
    return list.map(stage.pieceOf)
  }
  const perPixel = (p) => 2 * Math.tan(camera.fov * RAD / 2) * camera.position.distanceTo(new THREE.Vector3(p.x, p.y, p.z)) / (canvas.clientHeight || 1)
  const reach = (p) => clamp(12 * perPixel(p), 0.03, 0.2)
  const free = () => !snapping || alt
  function onPlane(ray, y) {
    const t = (y - ray.origin.y) / ray.direction.y
    return t > 0 && t < 80 ? { t, x: ray.origin.x + ray.direction.x * t, z: ray.origin.z + ray.direction.z * t } : null
  }
  const asRay = (ray) => ({ from: ray.origin.toArray(), to: ray.direction.toArray() })
  const roomAt = (x, z, y) => rooms().filter((r) => pointInPolygon(x, z, r.outline)).sort((a, b) => Math.abs(a.info.y - y) - Math.abs(b.info.y - y))[0] || null
  // 视线碰到的那面立着的墙。放倒了的看不见, 不算
  const wallUnder = (ray) => wallHit(asRay(ray), rooms().map(roomInfo), (room, w, x, z) => stage.wallUp(room.rec, w.n, x, z))
  // 视线穿过这面墙 (不管立没立着) 的哪一点
  function onFace({ a, n, u }, y, ray) {
    const { from: o, to: k } = asRay(ray), t = ((a[0] - o[0]) * n[0] + (a[1] - o[2]) * n[1]) / (k[0] * n[0] + k[2] * n[1])
    return t > 0 && t < 80 ? { along: (o[0] + k[0] * t - a[0]) * u[0] + (o[2] + k[2] * t - a[1]) * u[1], up: o[1] + k[1] * t - y } : null
  }
  function wallBy(room, x, z) {
    const far = ({ a, u, len }) => { const s = clamp((x - a[0]) * u[0] + (z - a[1]) * u[1], 0, len); return Math.hypot(x - a[0] - u[0] * s, z - a[1] - u[1] * s) }
    return wallsOf(room.outline).reduce((a, w) => (far(w) < far(a) ? w : a))
  }
  // 视线落在 y 这么高的地面上哪儿。先碰到立着的墙就算墙根: 墙背后的房间看不见, 不能把东西推过去
  function ground(ray, y) {
    const hit = onPlane(ray, y), wall = wallUnder(ray)
    if (!wall || (hit && hit.t <= wall.t)) return hit && { ...hit, room: roomAt(hit.x, hit.z, y) }
    return { x: ray.origin.x + ray.direction.x * wall.t, z: ray.origin.z + ray.direction.z * wall.t, room: wall.room.rec }
  }

  // 现在这件怎么拖: 沿着墙面、落到各种台面上, 还是贴着地
  function manner(r, p) {
    if (r.isRoom) return 'room'
    if (r.kind === 'ac') return 'hung'
    if (isSmall(r.kind) || inside(r)) return 'small'
    if (!r.room || p.y - r.room.info.y < HUNG || standsOn(p, others(r, r.room, family(r)))) return 'floor'
    return touching(p, r.room.outline).held == null ? 'floor' : 'hung'
  }

  // ---------- 选中 ----------
  // 一层一层往里点: 先是整件家具, 再点一下才是里面的盒子
  function pathTo(hit) {
    const out = []
    for (let r = stage.recs.get(hit?.type === 'item' ? hit.locationId : hit?.id); r; r = r.parent) if (!r.isRoom) out.unshift(r); else if (!out.length) return [r]
    return out
  }
  function target(hit, deeper) {
    const path = pathTo(hit)
    if (!path.length || path[0].isRoom) return path[0] || null
    const i = path.findIndex((r) => r.id === chosen), up = path.findIndex((r) => rec?.parent && r === rec.parent)
    return i >= 0 ? path[deeper ? Math.min(i + 1, path.length - 1) : i] : path[up + 1] || path[path.length - 1]
  }
  function select(id) {
    chosen = id ?? null
    close()
    refresh()
  }
  // 换了数据、开了柜门之后, 照画面上的重新量一遍
  function refresh() {
    if (drag) {
      // 正要放进去的抽屉还在往外拉, 东西跟着它走
      if (drag.how === 'small' && drag.land) { pose = stage.landed(drag.land, pose, norm(pose.rot - stage.pieceOf(drag.land.rec).rot)).shown; show(pose) }
      return
    }
    rec = on && chosen != null ? stage.recs.get(chosen) || null : null
    if (rec && saving && pose?.id === rec.id) show(pose)               // 连着改了几下: 前一下存好了, 后一下还在路上
    else pose = rec ? { ...stage.pieceOf(rec) } : null
    measure()
  }
  function measure() {
    around = null
    if (!pose || rec.isRoom || (drag ? drag.land : inside(rec))) return
    const room = drag ? drag.room : rec.room
    if (!room) { around = { gaps: [], clash: null, floor: 0 }; return }
    const near = drag?.near || others(rec, room, new Set([...family(rec), ...riders(rec, pose).map((r) => r.rec.id)]))
    around = { gaps: gaps(pose, { poly: room.outline, others: near }), clash: clash(pose, near), floor: room.info.y }
  }

  // ---------- 摆 ----------
  // 搁在它顶上的东西 (柜子上的电视) 跟着一起走
  function riders(r, p) {
    if (r.isRoom || inside(r) || !r.room) return []
    return ridersOf(p, others(r, r.room, family(r))).map((o) => ({ ...o, rec: stage.recs.get(o.piece.id) }))
  }
  // kids: 拉房间的墙时屋里的东西留在原地。Map(记录 → 样子)
  function show(p, along = [], kids = null) {
    stage.put(rec, p)
    for (const r of along) stage.put(r.rec, riding(r, p))
    if (kids) for (const [k, at] of kids) stage.put(k, at)
    redraw()
  }
  const kidsOf = (r) => new Map(r.kids.filter((k) => !k.isRoom).map((k) => [k, { ...stage.pieceOf(k) }]))
  // 眼下放在哪件家具的哪一格、哪个位置。up: 不归它管、只是搁在它顶上的
  function landOf(r, p, up = r.parent) {
    const q = stage.pieceOf(up), [x, z] = turn(p.x - q.x, p.z - q.z, -q.rot), own = up === r.parent
    return { rec: up, slot: own ? r.slot || up.model.slots[0] : stage.topOf(up), onTop: !own || onTopOf(r), x, z: z - stage.pulled(r) }
  }
  const onTopOf = (r) => r.info.off[1] >= r.parent.size[1] - 0.02

  // 里面放着东西的, 坐标系不能转: 那些东西的位置是照它记的
  const frameOf = (r) => (r.kids.length && !r.isRoom ? [r.extra, true] : [])
  // 相对上级的坐标 + 归谁管。land: 落在哪件家具的哪一格
  function stored(r, p, { land = null, room = r.room, resized = false } = {}) {
    const old = r.loc.geometry || {}, real = resized ? p : { ...p, h: r.info.geo.h }       // 放在矮格子里画矮了的, 存还存原来的高
    if (land) {
      const { rec: up } = land, [nx, nz] = turn(land.x, land.z, up.extra), [x, z] = turn(nx, nz, up.info.rotDeg), n = up.info.geo.levels
      const g = asStored({ ...real, x: up.info.x + x, y: up.info.y, z: up.info.z + z }, old, up.info, up.extra)
      g.level = land.onTop || n < 2 ? 0 : land.slot.level
      g.slot = g.level && land.slot.cols > 1 ? land.slot.col : 0
      g.y = land.onTop ? up.size[1] : Math.round(levelY(up.info.geo, g.level) * 1000) / 1000
      return { id: r.id, geometry: g, parent_id: up.id }
    }
    const loose = r.isRoom || !room
    return { id: r.id, geometry: asStored(real, old, loose ? stage.infoOf(r.loc.parent_id) : room.info, ...frameOf(r)), parent_id: loose ? r.loc.parent_id ?? null : room.id }
  }
  const same = (a, b) => ['x', 'y', 'z', 'rot', 'w', 'h', 'd'].every((k) => Math.abs(a[k] - b[k]) < 5e-4)

  // along: 顶上跟着走的; kids: 房间改了大小时, 屋里的东西是相对房间中心记的, 要反着补回去;
  // step: 连着的同一种小改动 (方向键一下一下挪) 合成一步, 撤销时一次退回
  async function commit(p, { along = [], kids = null, step = '', ...how } = {}) {
    const list = [stored(rec, p, how), ...along.map((r) => stored(r.rec, riding(r, p), { room: how.room }))]
    if (kids) {
      const up = { ...rec.info, x: p.x, y: p.y, z: p.z, rotDeg: p.rot }
      for (const [k, at] of kids) list.push({ id: k.id, geometry: asStored({ ...at, h: k.info.geo.h }, k.loc.geometry || {}, up, ...frameOf(k)), parent_id: k.loc.parent_id })
    }
    pose = p
    saving++
    let ok = false
    try { ok = await onChange?.(list, step) !== false } finally {
      saving--
      if (!ok) { pose = null; restore() } else if (!drag) refresh()
    }
  }

  // ---------- 拖 ----------
  function start(r, how, e) {
    halt()
    // 视角可能已经跟着手指动了几像素: 停住惯性, 放回按下时的样子
    if (press) {
      controls.enabled = false
      controls.dampingFactor = 1
      controls.update()
      camera.position.copy(press.eye); controls.target.copy(press.look)
      controls.update()
      camera.updateMatrixWorld()              // 下面马上要拿它量手指和东西差多少, 等不到下一帧
    }
    controls.enabled = false
    close()
    if (r.id !== chosen) { chosen = r.id; onSelect?.(r.id) }
    rec = r
    pose = { ...stage.pieceOf(r) }
    if (how === 'body') how = manner(r, pose)
    const along = how === 'small' || how === 'room' ? [] : riders(r, pose), room = r.isRoom ? null : r.room
    const own = new Set([...family(r), ...along.map((x) => x.rec.id)])
    drag = { how, id: e.pointerId, x: e.clientX, y: e.clientY, from: pose, along, own, room, moved: false, held: null, skip: new Set(), near: others(r, room, own) }
    if (inside(r)) drag.home = drag.land = landOf(r, pose); else if (room) Object.assign(drag, touching(pose, room.outline))
    const up = pose.y - (room?.info.y || 0), prop = !inside(r) && standsOn(pose, drag.near), base = prop && stage.recs.get(prop.id), propped = inside(r) || !!prop
    if (base?.model && stage.topOf(base)) drag.home = landOf(r, pose, base)
    if (how === 'small' && !propped) drag.float = up                             // 特意悬在半空的, 挪的时候还那么高
    drag.up = r.kind === 'tv' && (propped || up < HUNG) ? HANGS.tv : up          // 挂到墙上时平常多高
    if (room && (how === 'hung' || (r.kind === 'tv' && !propped && up >= HUNG))) {
      const [bx, bz] = turn(0, -pose.d / 2, pose.rot), wall = drag.wall = wallBy(room, pose.x + bx, pose.z + bz)
      const edge = edgeOn(wall.n, sight(pose))
      if (edge || !stage.wallUp(room, wall.n, pose.x + bx, pose.z + bz)) drag.low = { wall, room, edge }      // 挂着的那面墙正好放倒了, 或者侧着对我们
    }
    if (r.isRoom && how !== 'room') drag.kids = kidsOf(r)
    for (const x of [r, ...along.map((q) => q.rec), ...(drag.kids?.keys() || [])]) x.loose = true
    grab(e)
    host.classList.add('arr-busy')
    measure(); redraw()
  }
  // 记下手指离它的底面 (挂着的是背面, 柜子里的是那一格的口子) 差多少: 拖的时候一直差这么多, 拿起来那一下才不会跳
  function grab(e) {
    const p = pose, box = canvas.getBoundingClientRect(), at = (x, y, z) => { const q = toScreen(x, y, z); return q ? [e.clientX - box.left - q[0], e.clientY - box.top - q[1]] : [0, 0] }
    const [bx, bz] = turn(0, -p.d / 2, p.rot), q = turn(...({ right: [1, 0], left: [-1, 0], front: [0, 1], back: [0, -1] }[drag.how] || [0, 0]), p.rot)
    const { home } = drag, up = home && !home.onTop && stage.pieceOf(home.rec), [mx, mz] = up ? turn(home.x, up.d / 2 + 0.005, up.rot) : []
    drag.off = drag.wall ? at(p.x + bx, p.y, p.z + bz) : up ? at(up.x + mx, p.y, up.z + mz) : at(p.x, p.y, p.z)
    if (drag.how === 'small') {
      const { key } = aim(e, p), own = home ? keyOf(home) : drag.wall ? 'wall' : 'floor', across = up && edgeOn(turn(0, 1, up.rot), sight(p))
      Object.assign(drag, { first: key, clear: key === own && !across, since: onPlane(castAt(e), p.y) })
    } else if (drag.how === 'floor') {
      const hit = ground(castAt(e), p.y)
      drag.blind = !hit || Math.hypot(hit.x - p.x, hit.z - p.z) > 0.05          // 底下被一面立着的墙挡住了, 只露出上半截
    } else if (SIDES.includes(drag.how)) {
      const hit = onPlane(cast(e.clientX, e.clientY), p.y + knobHeight(p))
      Object.assign(drag, { q, edge: p[/left|right/.test(drag.how) ? 'w' : 'd'] / 2, pull: hit ? (hit.x - p.x) * q[0] + (hit.z - p.z) * q[1] : 0 })
    }
  }
  const knobHeight = (p) => (rec?.isRoom ? 0.02 : p.h * 0.5)
  const castAt = (e) => cast(e.clientX - drag.off[0], e.clientY - drag.off[1])
  function enter(room) {
    if (!room || room === drag.room) return
    Object.assign(drag, { room, held: null, skip: new Set(), near: others(rec, room, drag.own) })
  }

  function move(e) {
    const d = drag, p0 = d.from, near = reach(pose), opts = () => ({ others: d.near, reach: near, free: free() })
    let p = pose, land = null
    if (d.how === 'floor' || d.how === 'room') {
      const ray = castAt(e), hit = d.how === 'floor' && !d.blind ? ground(ray, p0.y) : onPlane(ray, p0.y)
      if (!hit) return
      if (d.how === 'floor') enter(d.blind ? roomAt(hit.x, hit.z, p0.y) : hit.room)
      p = slide({ ...pose, rot: p0.rot }, hit, { ...opts(), poly: d.room?.outline, held: d.held, skip: d.skip })
      if (d.room) { p.y = d.room.info.y + p0.y - (rec.room?.info.y || 0); forget(d.skip, p, d.room.outline) }
    } else if (d.how === 'hung') p = onWall(e, castAt(e), p0) || p
    else if (d.how === 'small') ({ p, land } = drop(e, p0))
    else if (d.how === 'turn') {
      const hit = onPlane(cast(e.clientX, e.clientY), p0.y)
      if (!hit) return
      const a = Math.atan2(-(hit.x - p0.x), hit.z - p0.z) / RAD
      p = { ...pose, x: p0.x, z: p0.z, rot: spin(a, { base: d.room ? d.room.info.rotDeg : 0, poly: d.room?.outline, free: free() }) }
      if (d.room && !inside(rec)) p = keepInside(p, d.room.outline)
    } else if (d.how === 'lift') p = { ...pose, y: rise(p0, p0.y + climb(e), { ...opts(), ...ceiling(), reach: near * 0.8 }) }
    else if (d.how === 'top') p = { ...pose, h: taller(p0, p0.h + climb(e), { ...opts(), ...ceiling(), reach: near * 0.8 }) }
    else if (SIDES.includes(d.how)) {
      const hit = onPlane(cast(e.clientX, e.clientY), p0.y + knobHeight(p0))
      if (!hit) return
      p = stretch(p0, d.how, (hit.x - p0.x) * d.q[0] + (hit.z - p0.z) * d.q[1] - d.pull + d.edge, { ...opts(), poly: inside(rec) ? null : d.room?.outline, min: rec.isRoom ? 0.6 : 0.05 })
    }
    if (inside(rec) && d.how !== 'small') land = landOf(rec, p)
    const { wall = null, guides = [], ...rest } = p
    Object.assign(d, { held: wall, guides, land })
    if (stage.welcome(land && !land.onTop ? land.rec.id : null)) redraw()
    pose = rest
    show(pose, d.along, d.kids)
    measure()
  }
  const ceiling = () => (drag.room ? { floor: drag.room.info.y, ceiling: drag.room.info.geo.h || 2.7 } : { floor: rec.isRoom ? pose.y : 0, ceiling: rec.isRoom ? 6 : 2.7 })
  // 手指往上挪了多少米: 过这件东西、正对镜头立一个面, 看视线穿过它多高的地方。
  // 差不多是从头顶往下看时, 竖直方向在画面上短得没法捏, 按像素折算
  function climb(e) {
    const p = drag.from, dx = camera.position.x - p.x, dz = camera.position.z - p.z
    if (Math.hypot(dx, dz) < Math.hypot(dx, camera.position.y - p.y, dz) * 0.35) return (drag.y - e.clientY) * perPixel(p) / 0.35
    const high = (x, y) => { const { origin: o, direction: k } = cast(x, y); return o.y + k.y * ((p.x - o.x) * dx + (p.z - o.z) * dz) / (k.x * dx + k.z * dz) }
    return high(e.clientX, e.clientY) - high(drag.x, drag.y)
  }

  // 墙侧着对我们、或者镜头很陡: 视线差不多和它平行, 手指动一点就差出去老远
  const edgeOn = (n, dir) => Math.abs(dir.x * n[0] + dir.z * n[1]) < 0.25
  const sight = (p) => new THREE.Vector3(p.x, p.y, p.z).sub(camera.position).normalize()
  // 这时候按手指左右、上下挪了多少折算
  function byHand(e, p0, { a, u }, y) {
    const right = V.setFromMatrixColumn(camera.matrixWorld, 0), way = right.x * u[0] + right.z * u[1] < 0 ? -1 : 1
    return { along: (p0.x - a[0]) * u[0] + (p0.z - a[1]) * u[1] + (e.clientX - drag.x) * perPixel(p0) * way, up: p0.y - y + climb(e) }
  }
  function onWall(e, ray, p0) {
    const { low } = drag, on = low && (low.edge ? byHand(e, p0, low.wall, low.room.info.y) : onFace(low.wall, low.room.info.y, ray)), wall = wallUnder(ray)
    let hit, lie = null
    if (on && on.along >= 0 && on.along <= low.wall.len && on.up >= -0.1 && on.up <= roomInfo(low.room).h) {
      enter(low.room); drag.wall = low.wall; hit = on                            // 还在原来那面墙上挪
    } else if (wall && !edgeOn(wallsOf(wall.room.poly)[wall.i].n, ray.direction)) {
      enter(wall.room.rec); drag.wall = wallsOf(wall.room.poly)[wall.i]; hit = wall
    } else if ((lie = (drag.fresh || rec.kind === 'tv') && stage.floorAt(ray))) {
      enter(lie.rec); drag.wall = wallBy(lie.rec, lie.x, lie.z)                  // 指着地面: 挂到最近的那面墙上
      hit = { along: (lie.x - drag.wall.a[0]) * drag.wall.u[0] + (lie.z - drag.wall.a[1]) * drag.wall.u[1] }
    } else hit = drag.wall && onFace(drag.wall, drag.room.info.y, ray)           // 指到外面去了: 还沿着刚才那面墙走
    // 刚从目录里拿出来的先照平常的高度挂, 放好以后再上下调
    return hit && hang(p0, drag.wall, hit.along, drag.fresh || lie ? drag.up : hit.up, { room: roomInfo(drag.room), others: drag.near, reach: reach(pose), free: free() })
  }
  const keyOf = ({ rec: r, slot }) => `${r.id}/${r.model.slots.indexOf(slot)}`
  // 小件指着哪儿: 柜子的某一格、桌面、柜顶、墙上、地上。key 没变就是还指着同一处
  function aim(e, p0) {
    const ray = castAt(e).clone(), wall = wallUnder(ray), { home } = drag, touch = stage.landing(cast(e.clientX, e.clientY), p0, drag.own, ray)
    let land = stage.landing(ray, p0, drag.own)
    // 柜子里是哪一格听手指的; 手指还点着原来那张台面, 就不算被前面的吊柜挡住
    if (touch && (touch.slot === home?.slot || (touch.rec === land?.rec && !touch.onTop))) land = touch
    if (land && home && !home.onTop && !land.onTop) land.z = land.rec === home.rec ? home.z : (land.slot.z0 + land.slot.z1) / 2          // 换一层, 前后不变
    if (land && wall && wall.t < land.t) land = null
    return { ray, land, key: land ? keyOf(land) : wall ? 'wall' : 'floor' }
  }
  // 在原来待的那一格里挪。指着的已经不是那一格、又挪出去了, 就不算
  function stay(ray, p0, land) {
    const { rec: up, slot, x, z } = drag.home, hit = onPlane(ray, p0.y), q = stage.pieceOf(up)
    if (!hit || !drag.since) return null
    const [dx, dz] = turn(hit.x - drag.since.x, hit.z - drag.since.z, -q.rot), at = { ...drag.home, x: x + dx, z: z + dz }
    if (land?.slot !== slot && (at.x < slot.x0 - 0.05 || at.x > slot.x1 + 0.05 || at.z < slot.z0 - 0.05 || at.z > slot.z1 + 0.05)) return null
    return stage.landed(at, p0, norm(p0.rot - q.rot))
  }
  // 小件: 指在哪个面上就放到哪个面上, 电视还能挂墙
  function drop(e, p0) {
    const { ray, land, key } = aim(e, p0)
    // 拿起来时指着的就不是它待的地方 (前面挡着别的, 抽屉拉出来了, 镜头太陡): 挪开一点才算数
    const barely = Math.hypot(e.clientX - drag.x, e.clientY - drag.y) * perPixel(p0) < (drag.clear ? 0.1 : 0.3)
    const home = drag.home && (barely || key === drag.first) && stay(ray, p0, land)
    drag.nowhere = false
    if (home) return { p: home.shown, land: home }
    if (land && (drag.fresh || drag.home || !barely)) {
      const at = stage.landed(land, p0, land.rec === rec.parent ? norm(p0.rot - stage.pieceOf(land.rec).rot) : 0)
      enter(land.rec.room)
      return { p: at.shown, land: at }
    }
    const hit = rec.kind === 'tv' ? onWall(e, ray, p0) : ground(ray, (drag.room?.info.y || 0) + (drag.float || 0))
    drag.nowhere = !hit
    if (!hit) return { p: pose, land: drag.land }
    if (rec.kind === 'tv') return { p: hit, land: null }
    enter(hit.room)
    const y = (drag.room?.info.y || 0) + (drag.float || 0)
    return { p: slide({ ...pose, y, rot: p0.rot }, hit, { poly: drag.room?.outline, others: drag.near, reach: reach(pose), free: free() }), land: null }
  }

  // 真的动起来了 (不只是按下)
  function stir() { if (!drag.moved) { drag.moved = true; onDrag?.(true) } }
  function finish(keep) {
    const d = drag, r = rec, p = pose
    drag = null
    host.classList.remove('arr-busy')
    controls.enabled = true
    for (const x of [r, ...d.along.map((q) => q.rec), ...(d.kids?.keys() || [])]) x.loose = false
    if (stage.welcome(null)) redraw()
    if (d.moved) onDrag?.(false)
    if (d.fresh && !keep) { chosen = rec = pose = null; redraw(); idle?.(); return onCancel?.(r.id) }
    if (keep && (d.fresh || !same(p, d.from) || (inside(r) ? r.parent !== d.land?.rec : !!d.land))) {
      return commit(p, { land: d.land, room: d.room, resized: SIDES.includes(d.how) || d.how === 'top', along: d.along, kids: d.kids })
    }
    pose = d.from
    show(pose, d.along, d.kids)
    refresh()
    idle?.()
  }

  // ---------- 手势 ----------
  const press0 = (e) => ({ id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp, touch: e.pointerType !== 'mouse', eye: camera.position.clone(), look: controls.target.clone() })
  function letGo() { clearTimeout(press?.timer); press = null }
  function onDown(e) {
    const num = e.target.className === 'arr-num'
    if (!on || (e.target !== canvas && !num)) return
    if (press || drag) return letGo()                    // 又来一根手指: 是要缩放
    if (e.button > 0) return
    if (num) { press = { ...press0(e), num, rec }; return }          // 按着数字拖也是拖这件, 没拖才是要填数字
    close()
    const hit = pickAt(e.clientX, e.clientY), r = target(hit)
    press = { ...press0(e), hit, rec: r && !r.isRoom ? r : onChosen(e) ? rec : null }
    if (press.touch && press.rec && press.rec.id !== chosen) press.timer = setTimeout(() => { if (press) start(press.rec, 'body', e) }, HOLD_MS)
  }
  // 选中的那件在画面里很小、或者被墙挡住时, 点它旁边一点也算点到了
  function onChosen(e) {
    const box = canvas.getBoundingClientRect(), b = rec && !rec.isRoom && core(pose), x = e.clientX - box.left, y = e.clientY - box.top
    return !!b && x > b[0] && x < b[2] && y > b[1] && y < b[3]
  }
  function onMove(e) {
    alt = e.altKey
    if (drag) {
      if (e.pointerId !== drag.id) return
      if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 3) return
      stir()
      return move(e)
    }
    if (!press || e.pointerId !== press.id || Math.hypot(e.clientX - press.x, e.clientY - press.y) < (press.touch ? 8 : 4)) return
    const r = press.rec
    if (!r || (press.touch && r.id !== chosen)) return letGo()          // 这是在转视角
    start(r, 'body', { pointerId: press.id, clientX: press.x, clientY: press.y })
    clearTimeout(press.timer)
    stir()
    move(e)
  }
  function onUp(e) {
    if (drag) {
      if (e.pointerId !== drag.id) return
      // 从目录里拖进来的, 松手时又拖出了画面: 不要了
      const keep = drag.moved && e.type !== 'pointercancel' && !(drag.fresh && !host.parentElement.contains(document.elementFromPoint(e.clientX, e.clientY)))
      letGo()
      return finish(keep)
    }
    const p = press
    letGo()
    if (!p || p.num || e.pointerId !== p.id || e.type === 'pointercancel' || e.timeStamp - p.t > 600) return
    const next = target(p.hit, true)
    if (!next || (next.isRoom && rec && !rec.isRoom)) return onSelect?.(null)          // 点空地: 先放下手里这件
    if (next.id === chosen) { if (rec) stage.select(chosen, false); redraw() } else onSelect?.(next.id)
  }
  // 横平竖直的四个朝向里, 哪个最接近正对着镜头
  function squareTo(base) {
    const az = Math.atan2(camera.position.x - controls.target.x, camera.position.z - controls.target.z) / RAD
    return base + Math.round((-az - base) / 90) * 90
  }
  // 从目录里拖进来的新家具: 按下是在别处按下的, 从这里接着拖
  function carry(id, e) {
    const r = stage.recs.get(id)
    if (!r) return false
    press = press0(e)
    start(r, 'body', e)
    // 不靠墙的时候正面朝着我们
    const base = drag.room?.info.rotDeg || 0
    Object.assign(drag, { off: [0, 0], first: null, home: null, low: null, fresh: true, from: { ...pose, rot: norm(squareTo(base)) } })
    stir()
    move(e)
    return true
  }
  host.addEventListener('pointerdown', onDown, true)
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onUp)
  const onBlur = () => { letGo(); if (drag) finish(false) }
  window.addEventListener('blur', onBlur)

  // ---------- 按钮和键盘 ----------
  const plain = () => rec && pose && !drag
  function spinBy(deg) {
    if (!plain()) return
    if (inside(rec)) {
      const at = stage.landed(landOf(rec, pose), pose, norm(pose.rot + deg - stage.pieceOf(rec.parent).rot))
      show(at.shown)
      return commit(at.shown, { land: at, step: 'turn' })
    }
    const along = riders(rec, pose), kept = { ...pose, rot: norm(pose.rot + deg) }, p = rec.room && !rec.isRoom ? keepInside(kept, rec.room.outline) : kept
    show(p, along)
    return commit(p, { along, step: 'turn' })
  }
  function backToWall() {
    if (!plain() || !rec.room || rec.isRoom || inside(rec)) return
    const along = riders(rec, pose), p = toWall(pose, rec.room.outline, others(rec, rec.room, new Set([...family(rec), ...along.map((r) => r.rec.id)])))
    if (!p) return
    show(p, along)
    return commit(p, { along })
  }
  // 方向键: 照着画面里的上下左右挪, 不管镜头转到了哪边
  function nudge(dx, dy, by) {
    if (!plain()) return
    if (inside(rec)) {
      const land = landOf(rec, pose), rot = norm(pose.rot - stage.pieceOf(land.rec).rot), at = stage.landed({ ...land, x: land.x + dx * by, z: land.z - dy * by }, pose, rot)
      if (same(at.shown, pose)) return
      show(at.shown)
      return commit(at.shown, { land: at, step: 'nudge' })
    }
    const along = riders(rec, pose), hung = manner(rec, pose) === 'hung'
    let p
    if (hung && dy) p = { ...pose, y: rise(pose, pose.y + dy * by, { floor: rec.room.info.y, ceiling: rec.room.info.geo.h, free: true }) }
    else {
      const [x, z] = turn(dx * by, -dy * by, hung ? pose.rot : squareTo(rec.room?.info.rotDeg || 0))
      p = { ...pose, x: Math.round((pose.x + x) * 1000) / 1000, z: Math.round((pose.z + z) * 1000) / 1000 }
      if (rec.room && !rec.isRoom) p = keepInside(p, rec.room.outline)
    }
    if (same(p, pose)) return
    show(p, along)
    return commit(p, { along, step: 'nudge' })
  }

  // ---------- 直接填数字 ----------
  let asking = null
  function ask(key) {
    if (!plain()) return
    asking = key
    input.hidden = false
    input.value = nums[key].dataset.value || ''
    input.setAttribute('aria-label', nums[key].getAttribute('aria-label') || '')
    place()
    input.focus(); input.select()
  }
  function close(apply = false) {
    if (!asking) return
    const key = asking, v = parseFloat(input.value) / 100, was = parseFloat(nums[key].dataset.value) / 100
    asking = null
    input.hidden = true
    if (!apply || !(v >= 0) || Math.abs(v - was) < 5e-4 || !plain()) return redraw()
    const along = riders(rec, pose), room = rec.isRoom || inside(rec) ? null : rec.room, kids = rec.isRoom ? kidsOf(rec) : null
    let p = pose
    if (SIDES.includes(key)) p = shift(pose, key, was - v)
    else if (key === 'y') p = { ...pose, y: rise(pose, (room?.info.y || 0) + v, { floor: room?.info.y || 0, ceiling: room?.info.geo.h || 2.7, free: true }) }
    else p = resize(pose, key, v, around?.gaps)
    if (room) p = keepInside(p, room.outline)
    show(p, along, kids)
    commit(p, { resized: /^[wdh]$/.test(key), along, kids, land: inside(rec) ? landOf(rec, p) : null })
  }
  input.addEventListener('keydown', (e) => {
    e.stopPropagation()
    if (e.key === 'Enter') { e.preventDefault(); close(true) } else if (e.key === 'Escape') { e.preventDefault(); close() }
  })
  input.addEventListener('blur', () => close(true))

  // ---------- 画把手 ----------
  const V = new THREE.Vector3()
  let W = 0, H = 0
  function toScreen(x, y, z) {
    V.set(x, y, z).project(seen)            // 照画面上现在这幅的镜头摆, 见 lite.js 的 seen
    return V.z < 1 && V.z > -1 ? [(V.x + 1) / 2 * canvas.clientWidth, (1 - V.y) / 2 * canvas.clientHeight] : null
  }
  const draw = (pts, shut) => (pts.some((p) => !p) ? '' : `M${pts.map((p) => `${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join('L')}${shut ? 'Z' : ''}`)
  const put = (el, at) => { el.style.display = at ? '' : 'none'; if (at) el.style.transform = `translate(${at[0].toFixed(1)}px, ${at[1].toFixed(1)}px) translate(-50%, -50%)` }
  // 这件东西在画面上正中间那一块, 留给手指
  function core(p) {
    const all = [-1, 1].flatMap((x) => [0, 1].flatMap((y) => [-1, 1].map((z) => { const [a, b] = turn(x * p.w / 2, z * p.d / 2, p.rot); return toScreen(p.x + a, p.y + y * p.h, p.z + b) })))
    if (all.some((q) => !q)) return null
    const [x, y] = [0, 1].map((i) => { const v = all.map((q) => q[i]); return (Math.min(...v) + Math.max(...v)) / 2 })
    return [x - GRAB, y - GRAB, x + GRAB, y + GRAB]
  }
  // 数字写在 a → b 这条线上, 从 k 那儿往远端找, 第一个不压着别的东西的地方。都压着就不写, 凑近了自然有地方
  let taken = []
  function clearSpot(a, b, k, text) {
    const w = ([...text].reduce((n, c) => n + (c > 'ÿ' ? 12.5 : 7), 14)) / 2 + 4, h = 16
    for (; k <= 1.001; k += 0.1) {
      const x = a[0] + (b[0] - a[0]) * k, y = a[1] + (b[1] - a[1]) * k
      if (taken.some((t) => x + w > t[0] && x - w < t[2] && y + h > t[1] && y - h < t[3])) continue
      taken.push([x - w, y - h, x + w, y + h])
      return [x, y]
    }
    return null
  }
  function number(key, at, value, text, label) {
    const el = nums[key]
    put(el, asking === key ? null : at)
    if (asking === key && at) put(input, at)
    if (!at) return
    el.dataset.value = value
    if (el.textContent !== text) { el.textContent = text; el.setAttribute('aria-label', label) }
  }

  const overlap = () => (around?.clash ? `和「${around.clash.name}」叠在一起了` : '')
  function intoWhat({ rec: r, onTop, slot }) {
    if (onTop) return `放在「${r.loc.name}」上面`
    return `放进「${r.loc.name}」${r.info.geo.levels > 1 ? `第 ${slot.level} 层` : ''}${slot.cols > 1 ? `左起第 ${slot.col} 格` : ''}`
  }

  // 每画一帧就跟着镜头重新摆一遍
  function place() {
    const shown = on && rec && pose
    layer.classList.toggle('on', !!shown)
    if (!shown) return
    W = canvas.clientWidth; H = canvas.clientHeight
    const p = pose, how = drag?.how, busy = !!drag?.moved, room = rec.isRoom
    const land = drag ? drag.land : inside(rec) ? landOf(rec, p) : null, hung = !room && !land && (drag ? how === 'hung' : manner(rec, p) === 'hung')
    const spot = (x, y, z) => { const [a, b] = turn(x, z, p.rot); return toScreen(p.x + a, p.y + y, p.z + b) }
    const floor = around?.floor ?? p.y, lifted = !!around && p.y - floor > 0.02

    // 转盘: 画面上至少有这么大, 不然手指捏不住。塞在柜子里的用下面的按钮转
    const ring = !room && !hung && !sizing && (!land || land.onTop) && (!busy || how === 'turn')
    const r = Math.max(0.28, Math.hypot(p.w, p.d) / 2 + 0.1, 54 * perPixel(p))
    const circle = ring ? draw(Array.from({ length: 49 }, (_, i) => spot(Math.sin(i * Math.PI / 24) * r, 0.005, Math.cos(i * Math.PI / 24) * r))) : ''
    line.halo.setAttribute('d', circle); line.ring.setAttribute('d', circle)
    const knob = ring ? spot(0, 0.005, r) : null
    put(knobs.turn, knob)

    // 离地: 底下一圈影子 + 一根竖线
    const down = lifted ? [spot(0, 0, p.d / 2), spot(0, floor - p.y, p.d / 2)] : null
    line.drop.setAttribute('d', down ? draw(down) : '')
    const foot = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, z]) => spot(x * p.w / 2, floor - p.y + 0.004, z * p.d / 2))
    line.foot.setAttribute('d', !room && (busy || lifted) ? draw(foot, true) : '')
    layer.classList.toggle('bad', !!around?.clash)
    const top = spot(0, p.h, 0), canLift = !sizing && !!around
    const liftAt = canLift && top && (!busy || how === 'lift') ? [top[0], clamp(top[1] - 36, 26, H - 26)] : null
    put(knobs.lift, liftAt)
    taken = [core(p), ...[knob, liftAt].map((q) => q && [q[0] - 20, q[1] - 20, q[0] + 20, q[1] + 20])].filter(Boolean)
    const showY = down && down[0] && down[1] && !sizing && Math.hypot(down[0][0] - down[1][0], down[0][1] - down[1][1]) > 14, high = `离地 ${cm(p.y - floor)}`
    number('y', showY ? clearSpot(...down, 0.5, high) : null, cm(p.y - floor), high, `${high} 厘米，点一下改`)

    // 离四周多远
    const lines = []
    for (const side of SIDES) {
      const g = !sizing && !(hung && side === 'front') && how !== 'turn' && how !== 'lift' && around?.gaps.find((x) => x.side === side && x.dist >= 0.02)
      const a = g && toScreen(g.from[0], p.y + 0.005, g.from[1]), b = g && toScreen(g.to[0], p.y + 0.005, g.to[1]), len = a && b ? Math.hypot(a[0] - b[0], a[1] - b[1]) : 0
      if (len) lines.push(draw([a, b]))
      const text = g ? cm(g.dist) : ''
      number(side, len > 24 ? clearSpot(a, b, 0.5, text) : null, text, text, g ? `离${FACING[side]} ${text} 厘米，点一下改` : '')
    }
    line.gap.setAttribute('d', lines.join(''))
    line.guide.setAttribute('d', (busy && drag.guides || []).map((g) => draw(g.map(([x, z]) => toScreen(x, p.y + 0.005, z)))).join(''))

    // 改尺寸: 每一面一个把手。画出来的多边形房间在平面图里拖墙角
    const size = sizing && !(room && rec.loc.geometry?.polygon), mid = knobHeight(p), at = { left: spot(-p.w / 2, mid, 0), right: spot(p.w / 2, mid, 0), back: spot(0, mid, -p.d / 2), front: spot(0, mid, p.d / 2), top: spot(0, p.h, 0) }
    for (const k of [...SIDES, 'top']) put(knobs[k], size && (!busy || how === k) && !(room && k === 'top') ? at[k] : null)
    const tag = (q, dx, dy) => q && [q[0] + dx, q[1] + dy]
    number('w', size ? tag(at.right, 0, 26) : null, cm(p.w), `宽 ${cm(p.w)}`, `宽 ${cm(p.w)} 厘米，点一下改`)
    number('d', size ? tag(at.front, 0, 26) : null, cm(p.d), `深 ${cm(p.d)}`, `深 ${cm(p.d)} 厘米，点一下改`)
    number('h', size && !room ? tag(at.top, 0, -26) : null, cm(p.h), `高 ${cm(p.h)}`, `高 ${cm(p.h)} 厘米，点一下改`)
    put(knobs.grip, room && !sizing ? toScreen(p.x, p.y, p.z) : null)

    // 一句话说清会怎样
    const word = !busy ? overlap()
      : how === 'turn' ? `${Math.round(norm(p.rot - (drag.room?.info.rotDeg || 0)))}°`
        : drag.nowhere ? '电视要放在柜子上，或者挂在墙上'
          : drag.land ? intoWhat(drag.land)
            : overlap() || (how === 'small' && inside(rec) ? `放到「${drag.room?.loc.name || '外面'}」地上` : '')
    if (tip.textContent !== word) tip.textContent = word
    put(tip, word && top ? [clamp(top[0], 90, Math.max(90, W - 90)), Math.max(20, top[1] - (busy ? 34 : 72))] : null)
  }

  // ---------- 鼠标移上去 ----------
  function hover(hit, x, y) {
    if (!on) return null
    const r = target(hit)
    canvas.style.cursor = (r && !r.isRoom) || onChosen({ clientX: x, clientY: y }) ? 'grab' : ''
    return r && !r.isRoom && !drag ? { type: 'location', id: r.id, name: r.loc.name } : null
  }

  return {
    get on() { return on },
    get dragging() { return !!drag },
    get picked() { return !!rec && !rec.isRoom },
    get busy() { return !!drag || saving > 0 },
    setOn(v) { on = !!v; if (!on) { letGo(); if (drag) finish(false) } refresh(); redraw() },
    setSizing(v) { sizing = !!v; close(); redraw() },
    setSnap(v) { snapping = !!v },
    select, refresh, place, hover, carry, spinBy, backToWall, nudge,
    cancel() { if (!drag) return false; letGo(); finish(false); return true },
    dispose() {
      letGo()
      host.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      window.removeEventListener('blur', onBlur)
      layer.remove()
    },
  }
}
