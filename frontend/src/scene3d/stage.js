// 把"位置 + 物品"变成一屋子东西, 管着门的开合、墙的升降、谁该高亮。镜头和渲染不归它管。
//
// 每个位置一个节点, 父子关系和数据一致 —— 拖柜子时里面的药箱跟着走:
//   node  数据坐标系: 位置 = 在父级里的偏移, 转角 = 用户填的 rot
//     └ body  正面朝 +z 的家具坐标系 (和 node 差 facingMap 给的 0/90/180/270)。
//             家具、门、抽屉、里面的东西都挂在这里。
import * as THREE from 'three'
import { ownColor, pointInPolygon } from '../composables/sceneLayout.js'
import { outlineOf, roomPolygon, sceneWorld } from '../composables/autoLayout.js'
import { Builder } from './geom.js'
import { buildFurniture } from './furniture/index.js'
import { buildRoom } from './rooms.js'
import { stock } from './items.js'

const RAD = Math.PI / 180
const LOW = 0.3                // 挡视线的墙降到多高 (米)
const DOOR_TIME = 0.6, WALL_TIME = 0.4

const ease = (t) => t * t * (3 - 2 * t)
const step1 = (v, to, d) => (v < to ? Math.min(to, v + d) : Math.max(to, v - d))
const clamp = (v, a, b) => (a > b ? (a + b) / 2 : Math.max(a, Math.min(b, v)))
function turn(x, z, deg) {
  const a = deg * RAD, c = Math.cos(a), s = Math.sin(a)
  return [x * c - z * s, x * s + z * c]
}

export function createStage({ scene, materials, labels }) {
  const root = new THREE.Group()
  scene.add(root)

  const recs = new Map()                 // 位置 id → 记录
  const models = new Map()               // 家具几何缓存: 数据刷新时没变的家具不重建
  const opened = new Map()               // 位置 id → 开门程度, 数据刷新后接着来
  let walls = []
  let itemHome = new Map()               // 物品 id → 所在位置的记录
  let world = new Map()                  // 每个位置算好的世界坐标, 连不画出来的"家"也在里面
  let openRooms = new Set(), hot = new Set(), hotLoc = null, selected = null, ghosts = new Set()
  let shut = false, guest = null         // 摆家具时: 选中的柜子先不开门; 有东西正要往哪个柜子里放, 就把它打开

  // 屋外的地面: 一大片圆, 越远越淡进背景。
  const groundGeo = new THREE.CircleGeometry(1, 72).rotateX(-Math.PI / 2)
  groundGeo.setAttribute('color', new THREE.Float32BufferAttribute(
    Array.from({ length: groundGeo.attributes.position.count }, () => [0.72, 0.69, 0.64, 1]).flat(), 4))
  const ground = new THREE.Mesh(groundGeo, materials.ground)
  ground.receiveShadow = true
  ground.position.y = -0.012
  scene.add(ground)

  // ---------- 小工具 ----------
  function meshes(parent, parts, out) {
    for (const [name, geo] of parts) {
      const m = new THREE.Mesh(geo, materials[name])
      m.castShadow = name !== 'glass' && name !== 'print'
      m.receiveShadow = true
      m.userData.material = materials[name]
      parent.add(m)
      out.push(m)
    }
  }
  const drop = (list) => { for (const m of list) m.removeFromParent(); list.length = 0 }
  const roomOf = (rec) => (rec.isRoom ? rec : rec.room)
  function* chain(rec) { for (let r = rec; r; r = r.parent) yield r }

  function modelOf(rec, split) {
    const [w, h, d] = rec.size, g = rec.info.geo, name = rec.loc.name || ''
    const spec = { kind: rec.kind, id: rec.id, name, room: rec.room?.loc.name || '', w, h, d, levels: g.levels, tiers: g.tiers || null, y: rec.info.y, color: ownColor(rec.loc) }
    const key = JSON.stringify([spec, split])
    let m = models.get(key)
    if (!m) models.set(key, m = { model: buildFurniture(spec, split) })
    m.used = true
    return m.model
  }

  // ---------- 搭场景 ----------
  // 数据变了就照着重搭一遍。一件一件地做: 头一回要造的多, viewer.js 会边搭边让页面喘口气。没跑完之前别的都不能碰
  function* build({ locations = [], items = [], activeHomeId = null }) {
    for (const r of recs.values()) opened.set(r.id, r.open)
    clear()
    labels.reset()

    let facing
    ;({ world, facing } = sceneWorld(locations))
    const homeOf = (id) => {
      for (let i = world.get(id), n = 0; i && n < 50; i = world.get(i.loc.parent_id), n++) if (i.loc.kind === 'home') return i.loc.id
      return null
    }
    const shown = new Set([...world.keys()].filter((id) => world.get(id).loc.kind !== 'home' && (activeHomeId == null || homeOf(id) === activeHomeId)))
    const byLoc = new Map()
    for (const it of items) {
      if (!it.location_id || !(it.quantity > 0 || it.quantity == null)) continue
      if (!byLoc.has(it.location_id)) byLoc.set(it.location_id, [])
      byLoc.get(it.location_id).push(it)
    }

    const outlines = new Map()
    for (const id of shown) if (world.get(id).loc.kind === 'room') outlines.set(id, outlineOf(world.get(id)))
    const roomAt = (i) => [...outlines.keys()].find((id) => pointInPolygon(i.x, i.z, outlines.get(id)))

    const make = (id) => {
      if (recs.has(id)) return recs.get(id)
      if (!shown.has(id)) return null
      const info = world.get(id), { geo, loc } = info
      const parent = loc.parent_id ? make(loc.parent_id) : null
      const isRoom = loc.kind === 'room', extra = isRoom ? 0 : facing.get(id) || 0
      const rec = {
        id, loc, info, parent, isRoom, extra, kind: loc.shape || loc.kind,
        room: isRoom ? null : parent ? roomOf(parent) : make(roomAt(info)),       // 没填上级的家具, 站在哪间就算哪间的
        size: extra % 180 ? [geo.d, geo.h, geo.w] : [geo.w, geo.h, geo.d],
        node: new THREE.Group(), body: new THREE.Group(), kids: [],
        meshes: [], movers: [], contents: [], items: byLoc.get(id) || [], spots: null,
        slot: null, exposed: true, nudge: [0, 0, 0], open: 0, want: 0, split: false,
      }
      if (isRoom) { rec.poly = roomPolygon(geo); rec.outline = outlines.get(id) }
      rec.body.rotation.y = -extra * RAD
      rec.node.add(rec.body)
      if (parent) {
        parent.node.add(rec.node)
        parent.kids.push(rec)
        rec.node.position.set(...info.off)
        rec.node.rotation.y = -(geo.rot || 0) * RAD
        if (!parent.isRoom) seat(rec, parent)
      } else {
        root.add(rec.node)
        rec.node.position.set(info.x, info.y, info.z)
        rec.node.rotation.y = -info.rotDeg * RAD
      }
      rec.base = rec.node.position.clone()
      if (!isRoom) rec.model = modelOf(rec, false)
      recs.set(id, rec)
      for (const it of rec.items) itemHome.set(it.id, rec)
      return rec
    }
    for (const id of shown) { make(id); yield }

    const roomRecs = [...recs.values()].filter((r) => r.isRoom)
    for (const [order, r] of roomRecs.entries()) { buildShell(r, order, roomRecs); yield }
    for (const r of recs.values()) if (!r.isRoom) { dress(r); fill(r); yield }
    for (const r of roomRecs) { fill(r); yield }

    for (const [key, m] of models) {
      if (!m.used) { disposeModel(m.model); models.delete(key) } else m.used = false
    }
    // 上次开着的门这次直接是开着的, 不重新播一遍
    decide()
    for (const r of recs.values()) {
      const was = opened.get(r.id)
      if (was && r.want) { r.open = was; toSplit(r); fill(r); r.filled = true; pose(r) }
    }
    opened.clear()
    reveal()
    remark()
    placeGround()
  }

  // 放在别的家具里: 找到在哪一格, 修正显示位置 (底板有厚度、柜子有侧板), 比那一层还高就压低一点。
  function seat(rec, parent) {
    const [ox, oy, oz] = rec.info.off, level = rec.info.geo.level, ph = parent.size[1], { slots, lift } = parent.model
    const onTop = oy >= ph - 0.02, [bx, bz] = turn(ox, oz, -parent.extra)
    const inLevel = onTop ? [] : slots.filter((s) => level && s.level === level && !s.spare)
    const below = slots.filter((s) => s.y <= oy + Math.max(lift, 0.05) + 0.01 && s.y < ph - 0.03), highest = Math.max(...below.map((s) => s.y))
    const slot = onTop ? topOf(parent) : cellAt(inLevel, bx) || cellAt(below.filter((s) => s.y > highest - 0.005), bx)
    if (!slot) { rec.exposed = true; return }
    rec.slot = slot
    rec.slotIndex = slots.indexOf(slot)
    rec.exposed = slot.open || (slot.spare && slot.mover < 0)
    const y = slot.y > oy && slot.y - oy < 0.2 ? slot.y : oy
    if (!onTop) rec.size[1] = Math.min(rec.size[1], Math.max(0.03, slot.y + slot.h - y - 0.01))
    const [x, z, hw] = settleIn(slot, rec.size, rec.info.geo.rot || 0, bx, bz, onTop)
    rec.taken = [x - hw, x + hw]
    const [nx, nz] = turn(x, z, parent.extra)
    rec.nudge = [nx - ox, y - oy, nz - oz]
    rec.node.position.set(nx, y, nz)
  }
  const topOf = (rec) => rec.model.slots.find((s) => s.mover < 0 && s.open && Math.abs(s.y - rec.size[1]) < 0.03)
  // 一层隔成几格时, 挑横向上对得上的那格
  const cellAt = (list, x) => list.find((s) => x >= s.x0 - 0.01 && x <= s.x1 + 0.01) || [...list].sort((a, b) => Math.abs(a.x0 + a.x1 - 2 * x) - Math.abs(b.x0 + b.x1 - 2 * x))[0]
  // 摆在顶上的可以探出去一点; 里面的不能戳穿侧板和背板, 太深就让前面露出来
  function settleIn(slot, [w, , d], rot, bx, bz, onTop) {
    const a = rot * RAD, c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a)), hw = (w * c + d * s) / 2, hd = (w * s + d * c) / 2
    const x = onTop ? clamp(bx, slot.x0, slot.x1) : clamp(bx, slot.x0 + hw, slot.x1 - hw)
    const z = onTop ? clamp(bz, slot.z0, slot.z1) : slot.z0 + hd > slot.z1 - hd ? slot.z0 + hd : clamp(bz, slot.z0 + hd, slot.z1 - hd)
    return [x, z, hw]
  }

  function buildShell(rec, order, all) {
    const { x, z, rotDeg, y } = rec.info, tint = ownColor(rec.loc)
    const shell = buildRoom({
      name: rec.loc.name || '', poly: rec.outline, order,
      toLocal: ([px, pz]) => turn(px - x, pz - z, -rotDeg),
      tint: tint && '#' + new THREE.Color('#f6f3ee').lerp(new THREE.Color(tint), 0.35).getHexString(),
    }, all.filter((r) => r !== rec && Math.abs(r.info.y - y) < 1).map((r) => r.outline))
    meshes(rec.body, shell.floor, rec.meshes)
    rec.floor = rec.meshes[0]
    rec.floor.castShadow = false
    meshes(rec.body, shell.trim, rec.meshes)
    for (const w of shell.walls) {
      const list = []
      meshes(rec.body, w.parts, list)
      for (const mesh of list) {
        walls.push({ mesh, rec, n: w.n, p: w.p, ends: w.ends, outer: w.outer, top: rec.info.geo.h || 2.7, t: 0, want: 0, hides: new Map() })
        rec.meshes.push(mesh)
      }
    }
    for (const w of walls) if (w.rec === rec) raise(w)
  }
  function raise(w) { w.mesh.scale.y = LOW + (Math.max(w.top, LOW) - LOW) * ease(w.t) }

  // 换上整件 / 换上门能动的那一份。两份的形状、木纹完全一样, 看不出切换。
  function dress(rec) {
    drop(rec.meshes)
    for (const m of rec.movers) m.group.removeFromParent()
    rec.model = modelOf(rec, rec.split)
    meshes(rec.body, rec.model.parts, rec.meshes)
    rec.movers = !rec.split ? [] : rec.model.movers.map((mv) => {
      const group = new THREE.Group(), inner = new THREE.Group()
      group.position.set(...mv.pivot); group.rotation.order = 'YXZ'
      inner.position.set(-mv.pivot[0], -mv.pivot[1], -mv.pivot[2])
      group.add(inner); rec.body.add(group)
      meshes(inner, mv.parts, rec.meshes)
      // 四开门的柜子打开后, 中间那两扇正好立在当中挡视线
      const mid = mv.type === 'swing' && mv.amount[1] && Math.abs(mv.pivot[0]) < rec.size[0] / 2 - 0.08
      if (mid) for (const m of inner.children) m.userData.fade = true
      return { ...mv, group, inner }
    })
    nameplate(rec)
    dim(rec)
    remarkOne(rec)
  }

  // 收纳箱上印名字的那块牌子
  function nameplate(rec) {
    const L = rec.model.label
    if (!L) return
    const b = new Builder()
    b.decal(labels.rect(rec.loc.name || ''), L.x - L.w / 2, L.y - L.h / 2, L.x + L.w / 2, L.y + L.h / 2, L.z + 0.0006, L.frame ? '#f4efe2' : '#fbf8f1')
    meshes(rec.body, b.build(), rec.meshes)
  }
  function toSplit(rec) { if (!rec.split) { rec.split = true; dress(rec) } }

  // ---------- 里面的东西 ----------
  const visibleSpot = (rec, p) => p.slot.open || (p.slot.spare && p.slot.mover < 0) || rec.open > 0 || rec.want > 0

  function spotsOf(rec) {
    const must = new Set(rec.items.filter((i) => hot.has(i.id)).map((i) => i.id))
    if (rec.isRoom) {
      const list = openRooms.has(rec.id) ? rec.items : rec.items.filter((i) => must.has(i.id))
      return list.length ? stock(floorSlots(rec), list, { must }) : []
    }
    let slots = rec.model.slots
    if (!slots.length) {                       // 电视、绿植这类放不了东西的: 只有要找的那件摆在顶上
      if (!must.size) return []
      const [w, h, d] = rec.size
      slots = [{ level: 0, x0: -w / 2, x1: w / 2, z0: -d / 2, z1: d / 2, y: h, h: 0.4, mover: -1, open: true }]
      return stock(slots, rec.items.filter((i) => must.has(i.id)), { must })
    }
    const taken = slots.map(() => [])
    for (const k of rec.kids) if (k.taken) taken[k.slotIndex].push(k.taken)
    return stock(slots, rec.items, { must, taken })
  }

  // 直接放在房间里、没说放哪件家具的东西: 沿墙找几处没被家具占着的地面。
  function floorSlots(rec) {
    const blocked = rec.kids.filter((k) => !k.isRoom && k.info.off[1] < 0.3).map((k) => ({ x: k.info.off[0], z: k.info.off[2], r: k.info.geo.rot || 0, w: k.info.geo.w / 2 + 0.2, d: k.info.geo.d / 2 + 0.2 }))
    const xs = rec.poly.map((p) => p[0]), zs = rec.poly.map((p) => p[1]), out = []
    const clearOf = (x, z) => blocked.every((b) => { const [lx, lz] = turn(x - b.x, z - b.z, -b.r); return Math.abs(lx) > b.w || Math.abs(lz) > b.d })
    const inRoom = (x, z, m) => [[0, 0], [m, 0], [-m, 0], [0, m], [0, -m]].every(([a, b]) => pointInPolygon(x + a, z + b, rec.poly))
    for (let z = Math.min(...zs) + 0.3; z < Math.max(...zs); z += 0.45) {
      for (let x = Math.min(...xs) + 0.3; x < Math.max(...xs); x += 0.45) {
        if (inRoom(x, z, 0.24) && clearOf(x, z)) out.push({ x, z, wall: inRoom(x, z, 0.75) ? 1 : 0 })
      }
    }
    return out.sort((a, b) => a.wall - b.wall).map(({ x, z }) => ({ level: 0, x0: x - 0.2, x1: x + 0.2, z0: z - 0.2, z1: z + 0.2, y: 0, h: 1.8, mover: -1, open: true, single: true }))
  }

  function fill(rec) {
    for (const m of rec.contents) m.geometry.dispose()
    drop(rec.contents)
    rec.spots = rec.items.length ? spotsOf(rec) : null
    aim(rec)
    if (!rec.spots) return
    const sets = new Map()
    for (const p of rec.spots) {
      if (!visibleSpot(rec, p)) continue
      const mover = rec.movers[p.slot.mover] ? p.slot.mover : -1, mark = hot.has(p.item.id)
      const key = mark ? `${mover}:${p.item.id}` : mover
      if (!sets.has(key)) sets.set(key, { mover, mark, b: new Builder({ n: rec.id * 13 % 97 }) })
      const { b } = sets.get(key)
      b.at(p.x, p.y, p.z, p.rot, () => p.draw(b, labels))
    }
    for (const { mover, mark, b } of sets.values()) {
      const list = []
      meshes(mover < 0 ? rec.body : rec.movers[mover].inner, b.build(), list)
      if (mark) for (const m of list) m.layers.enable(1)
      rec.contents.push(...list)
    }
    if (ghosts.has(rec.id)) dim(rec)
  }

  // ---------- 开合 ----------
  function decide() {
    const want = new Set()
    const openUp = (rec) => { for (const r of chain(rec)) want.add(r.id) }
    for (const id of hot) if (itemHome.has(id)) openUp(itemHome.get(id))
    if (hotLoc != null && recs.has(hotLoc)) openUp(recs.get(hotLoc))
    if (recs.has(selected)) openUp(shut ? recs.get(selected).parent : recs.get(selected))
    if (recs.has(guest)) openUp(recs.get(guest))
    let changed = false
    for (const r of recs.values()) {
      r.led = want.has(r.id)
      const to = r.model?.movers.length && (want.has(r.id) || (r.room && openRooms.has(r.room.id))) ? 1 : 0
      if (to !== r.want) { r.want = to; changed = true }
    }
    return changed
  }

  // 要找的东西放在这件家具的哪几个抽屉里 (-1 = 不在抽屉里)
  function targets(rec) {
    const at = new Set()
    for (const p of rec.spots || []) if (hot.has(p.item.id)) at.add(p.slot.mover)
    for (const k of rec.kids) if (k.led && k.slot) at.add(k.slot.mover)
    return at
  }
  // 有目标就只拉开装着它的抽屉, 别的拉开只会挡住它; 没有具体目标时全拉开, 越往下拉得越出, 免得一层盖住一层。
  function aim(rec) {
    if (!rec.want) return false              // 正在关, 就让它们各自退回去
    const at = targets(rec), rows = rec.movers.map((mv, i) => i).filter((i) => rec.movers[i].type === 'slide')
    const on = rec.model?.slots.filter((s) => rows.includes(s.mover) && (!at.size || at.has(s.mover))).sort((a, b) => a.y - b.y).map((s) => s.mover) || []
    let changed = false
    for (const i of rows) {
      const mv = rec.movers[i], n = on.indexOf(i), reach = n < 0 ? 0 : on.length > 1 ? 1 - 0.6 * n / (on.length - 1) : 1
      if (reach === mv.reach) continue
      mv.reach = reach; changed = true
      if (!rec.open || mv.at == null) mv.at = reach
    }
    return changed
  }
  function aimAll() { let changed = false; for (const r of recs.values()) if (r.movers.length && aim(r)) changed = true; return changed }
  const settling = (rec) => rec.movers.some((mv) => mv.at !== mv.reach)

  function pose(rec) {
    const t = ease(rec.open)
    rec.movers.forEach((mv) => {
      if (mv.type === 'swing') mv.group.rotation.set(mv.amount[0] * t, mv.amount[1] * t, mv.amount[2] * t)
      else mv.group.position.z = mv.pivot[2] + mv.amount * ease(mv.at ?? 1) * t
    })
    for (const k of rec.kids) settle(k)
    if (rec.model?.pull) settle(rec)
  }

  // 在抽屉里的跟着抽屉走; 架子上的箱子要开盖, 先从架子上抽出来一截。返回朝柜子正面挪出来多少。
  function pulled(rec) {
    const p = rec.parent
    if (!p || p.isRoom || !p.model) return 0
    const mv = rec.slot && p.movers[rec.slot.mover]
    if (mv?.type === 'slide') return mv.group.position.z - mv.pivot[2]
    return rec.model?.pull && rec.slot && rec.slot.y < p.size[1] - 0.03 ? ease(rec.open) * rec.size[2] * 0.97 : 0
  }
  function settle(rec) {
    if (rec.loose) return                    // 正拖着呢, 位置听手的
    const [dx, dz] = turn(0, pulled(rec), rec.parent?.extra || 0)
    rec.node.position.set(rec.base.x + dx, rec.base.y, rec.base.z + dz)
  }

  // 关着门的柜子里的东西不用画
  function reveal() {
    for (const r of recs.values()) r.node.visible = !r.parent || r.parent.isRoom || r.exposed || r.parent.open > 0
  }

  function step(dt) {
    let busy = false
    for (const r of recs.values()) {
      if (r.open === r.want && !settling(r)) continue
      if (!r.split) { toSplit(r); fill(r) } else if (r.want && !r.filled) fill(r)
      r.filled = true
      for (const mv of r.movers) if (mv.at !== mv.reach) mv.at = step1(mv.at, mv.reach, dt / DOOR_TIME)
      r.open = step1(r.open, r.want, dt / DOOR_TIME)
      if (r.open === 0) { r.split = r.filled = false; dress(r); fill(r) }
      pose(r)
      busy = true
    }
    if (busy) reveal()
    for (const w of walls) {
      if (w.t === w.want) continue
      w.t = step1(w.t, w.want, dt / WALL_TIME)
      raise(w)
      busy = true
    }
    return busy
  }

  // ---------- 墙 ----------
  // 朝着镜头的外墙降成矮边, 背后的升起来当背景; 走进某个房间时它的隔墙也升起来。
  const crosses = (a, b, c, d) => {
    const s = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
    return s(a, b, c) * s(a, b, d) < 0 && s(c, d, a) * s(c, d, b) < 0
  }
  // 户型画得零散时, 前面那间的后墙会把后面那间整个挡住。(dx, dz) 指向镜头, 约 15° 一档记下来。
  function hides(w, dx, dz) {
    const key = Math.round(Math.atan2(dx, dz) * 4)
    if (!w.hides.has(key)) {
      const ux = Math.sin(key / 4), uz = Math.cos(key / 4), [a, b] = w.ends
      let n = 0
      for (const t of [0.2, 0.5, 0.8]) for (const far of [0.4, 1, 1.7]) {
        const x = a[0] + (b[0] - a[0]) * t - ux * far, z = a[1] + (b[1] - a[1]) * t - uz * far
        for (const r of recs.values()) if (r.isRoom && r !== w.rec && pointInPolygon(x, z, r.outline)) { n++; break }
      }
      w.hides.set(key, n >= 3)
    }
    return w.hides.get(key)
  }
  function updateWalls(eye, target, near) {
    const inside = near ? [...recs.values()].find((r) => r.isRoom && pointInPolygon(target.x, target.z, r.outline)) : null
    let changed = false
    for (const w of walls) {
      // > 0: 镜头在墙的外侧。看全屋时按方向判断, 同一条线上的几段墙才会一起升降;
      // 凑近看时按位置判断, 站在哪面墙的外头就放倒哪面。
      const side = near
        ? (eye.x - w.p[0]) * w.n[0] + (eye.z - w.p[1]) * w.n[1]
        : ((eye.x - target.x) * w.n[0] + (eye.z - target.z) * w.n[1]) / (Math.hypot(eye.x - target.x, eye.z - target.z) || 1)
      const slack = near ? 0.15 : 0.04
      let want = side < (w.want ? slack : -slack) && (w.outer || w.rec === inside) ? 1 : 0
      if (want && (near
        ? crosses([eye.x, eye.z], [target.x, target.z], w.ends[0], w.ends[1])       // 凹形户型: 别的房间的外墙可能正好挡在中间
        : hides(w, eye.x - target.x, eye.z - target.z))) want = 0
      if (want !== w.want) { w.want = want; changed = true }
    }
    return changed
  }

  // 这间房朝屋里 n 方向的那面墙, 在 (x, z) 这一段立着没有
  const wallUp = (rec, n, x, z) => walls.some(({ rec: r, t, n: m, ends: [a, b] }) => {
    if (r !== rec || t <= 0.5 || m[0] * n[0] + m[1] * n[1] > -0.99 || Math.abs((x - a[0]) * m[0] + (z - a[1]) * m[1]) > 0.1) return false
    const u = [b[0] - a[0], b[1] - a[1]], len = Math.hypot(...u), s = ((x - a[0]) * u[0] + (z - a[1]) * u[1]) / len
    return s > -0.05 && s < len + 0.05
  })

  // ---------- 标记 ----------
  function remarkOne(rec) {
    const list = rec.isRoom ? [rec.floor] : rec.meshes
    for (const m of list) {
      const solid = !m.userData.fade        // 变淡的门不描边
      if (solid && hotLoc === rec.id) m.layers.enable(1); else m.layers.disable(1)
      if (solid && selected === rec.id) m.layers.enable(2); else m.layers.disable(2)
    }
  }
  function remark() { for (const r of recs.values()) if (r.isRoom || r.meshes.length) remarkOne(r) }

  // 该淡的淡掉: 整件挡着镜头的家具, 以及打开后立在柜子当中的门
  function dim(rec) {
    const all = ghosts.has(rec.id)
    for (const m of [...rec.meshes, ...rec.contents]) {
      const on = all || m.userData.fade
      m.material = all ? materials.ghost : on ? materials.ajar : m.userData.material
      m.castShadow = !on && m.material !== materials.glass && m.material !== materials.print
    }
  }
  // 挡在镜头和目标之间的家具只留一层淡影
  function setGhosts(ids) {
    const all = new Set(), was = ghosts
    const spread = (r) => { all.add(r.id); r.kids.forEach(spread) }
    for (const id of ids) if (recs.has(id)) spread(recs.get(id))
    const changed = [...recs.values()].filter((r) => !r.isRoom && all.has(r.id) !== was.has(r.id))
    ghosts = all
    changed.forEach(dim)
    return changed.length > 0
  }

  // ---------- 量一量、点一点 ----------
  const v = new THREE.Vector3(), inv = new THREE.Matrix4(), local = new THREE.Ray()
  function corners(rec, b, out) {
    for (let i = 0; i < 8; i++) out.expandByPoint(v.set(b[i & 1 ? 3 : 0], b[i & 2 ? 4 : 1], b[i & 4 ? 5 : 2]).applyMatrix4(rec.body.matrixWorld))
    return out
  }
  // 门都开到位之后的样子 (镜头要按最终位置取景)
  function atRest(fn) {
    const moving = [...recs.values()].filter((r) => r.open !== r.want || settling(r))
    for (const r of moving) if (!r.split) { toSplit(r); fill(r); r.filled = true }
    const was = moving.map((r) => [r.open, r.movers.map((mv) => mv.at)])
    for (const r of moving) { r.open = r.want; for (const mv of r.movers) mv.at = mv.reach; pose(r) }
    root.updateMatrixWorld(true)
    const out = fn()
    moving.forEach((r, i) => { r.open = was[i][0]; r.movers.forEach((mv, k) => { mv.at = was[i][1][k] }); pose(r) })
    if (moving.length) root.updateMatrixWorld(true)
    return out
  }
  function outer(rec) {
    const [w, h, d] = rec.size
    if (!rec.isRoom) return [-w / 2, 0, -d / 2, w / 2, h, d / 2]
    const xs = rec.poly.map((p) => p[0]), zs = rec.poly.map((p) => p[1])
    return [Math.min(...xs), 0, Math.min(...zs), Math.max(...xs), h, Math.max(...zs)]
  }
  function boundsOf(id, out = new THREE.Box3()) {
    const rec = recs.get(id)
    return rec ? atRest(() => corners(rec, outer(rec), out)) : out
  }
  function shift(rec, p) { const mv = rec.movers[p.slot.mover]; return mv?.type === 'slide' ? mv.group.position.z - mv.pivot[2] : 0 }
  const spotBox = (rec, p) => { const s = shift(rec, p), b = p.box; return [b[0], b[1], b[2] + s, b[3], b[4], b[5] + s] }
  function itemBounds(id, out = new THREE.Box3()) {
    const rec = itemHome.get(id)
    if (!rec) return out
    return atRest(() => {
      const p = (rec.spots || []).find((s) => s.item.id === id)
      return corners(rec, p ? spotBox(rec, p) : outer(rec), out)
    })
  }
  // 正面朝哪 (世界坐标)
  function frontOf(id) {
    const r = recs.get(id)
    const [x, z] = r ? turn(0, 1, r.info.rotDeg + r.extra) : [0, 1]
    return new THREE.Vector3(x, 0, z)
  }
  function bounds() {
    root.updateMatrixWorld(true)
    const box = new THREE.Box3()
    for (const r of recs.values()) if (r.node.visible) corners(r, outer(r), box)
    return box
  }
  // 从 (dx, dz) 那边看过来时画面里真正有东西的地方: 背后的墙是高的, 面前的墙降下去了。取景用。
  function silhouette(dx, dz) {
    const out = []
    for (const r of recs.values()) {
      if (r.isRoom) for (const [x, z] of r.outline) out.push(new THREE.Vector3(x, r.info.y, z), new THREE.Vector3(x, r.info.y + LOW, z))
      else if (!r.parent) { const b = corners(r, outer(r), new THREE.Box3()); out.push(b.min.clone(), b.max.clone()) }
    }
    for (const w of walls) {
      if (!w.outer || dx * w.n[0] + dz * w.n[1] > 0) continue
      for (const [x, z] of w.ends) for (const k of [-0.12, 0.12]) out.push(new THREE.Vector3(x + w.n[0] * 0.12 - w.n[1] * k, w.rec.info.y + w.top, z + w.n[1] * 0.12 + w.n[0] * k))      // 墙角要算上墙厚
    }
    return out
  }

  function hitBox(ray, b) {
    let near = -Infinity, far = Infinity
    for (let i = 0; i < 3; i++) {
      const o = ray.origin.getComponent(i), k = ray.direction.getComponent(i)
      if (Math.abs(k) < 1e-9) { if (o < b[i] || o > b[i + 3]) return null; continue }
      const t0 = (b[i] - o) / k, t1 = (b[i + 3] - o) / k
      near = Math.max(near, Math.min(t0, t1)); far = Math.min(far, Math.max(t0, t1))
    }
    return near <= far && far > 0 ? [Math.max(0, near), far] : null
  }
  const seen = (rec) => { for (const r of chain(rec)) if (!r.node.visible) return false; return true }

  // 只和一堆盒子求交, 不打三角形: 指针每动一下都要查一遍。
  function pick(raycaster) {
    root.updateMatrixWorld()
    let best = null
    const offer = (d, what) => { if (d < (best ? best.d : Infinity)) best = { d, ...what } }
    const solid = walls.filter((w) => w.t > 0.5).map((w) => w.mesh)
    const wall = raycaster.intersectObjects(solid, false)[0]?.distance ?? Infinity
    for (const rec of recs.values()) {
      if (ghosts.has(rec.id) || !seen(rec)) continue
      local.copy(raycaster.ray).applyMatrix4(inv.copy(rec.body.matrixWorld).invert())
      for (const p of rec.spots || []) {
        if (!visibleSpot(rec, p)) continue
        const h = hitBox(local, spotBox(rec, p))
        if (h) offer(h[0], { type: 'item', id: p.item.id, name: p.item.name, locationId: rec.id })
      }
      if (rec.isRoom) {
        const t = -local.origin.y / local.direction.y
        if (t > 0 && pointInPolygon(local.origin.x + local.direction.x * t, local.origin.z + local.direction.z * t, rec.poly)) offer(t, { type: 'location', id: rec.id, name: rec.loc.name })
        continue
      }
      // 敞着的东西按"穿出去"的那一面算, 里面放着的自然排在它前面
      const airy = rec.open > 0.5 || rec.model.slots.some((s) => s.open && !s.spare)
      for (const b of rec.model.hit) {
        const h = hitBox(local, b)
        if (h) offer(airy ? h[1] - 0.02 : h[0], { type: 'location', id: rec.id, name: rec.loc.name })      // 减一点: 穿出去的地方常常正好是地板
      }
    }
    return best && best.d < wall ? best : null
  }

  // ---------- 摆放 ----------
  // 看到的样子: 世界坐标、正面朝哪、站在正面看的宽高深。摆放规则 (placing.js) 只认这个
  function pieceOf(rec) {
    rec.node.updateWorldMatrix(true, false)
    const e = rec.node.matrixWorld.elements, [w, h, d] = rec.size
    return { id: rec.id, kind: rec.kind, name: rec.loc.name || '', x: e[12], y: e[13], z: e[14], rot: (((rec.info.rotDeg + rec.extra) % 360) + 360) % 360, w, h, d }
  }
  // 拖着的时候只挪节点, 存好了才重建。大小先拉伸着看: 只拉家具本身, 里面的箱子不跟着变形
  function put(rec, p) {
    const up = rec.node.parent
    up.updateWorldMatrix(true, false)
    rec.node.position.copy(up.worldToLocal(v.set(p.x, p.y, p.z)))
    rec.node.rotation.y = -(p.rot - rec.extra - (rec.parent ? rec.parent.info.rotDeg : 0)) * RAD
    rec.body.scale.set(p.w / rec.size[0], p.h / rec.size[1], p.d / rec.size[2])
  }
  // 小件顺着视线会落在哪: 柜子的某一格、桌面、柜顶。skip: 自己和自己里面的
  // by: 哪一格由 ray 定, 搁在这一格的什么位置由 by 定 (手指按着的和东西的底面不是同一点)
  function landing(ray, { w: sw, d: sd }, skip, by = ray) {
    root.updateMatrixWorld()
    let best = null
    for (const rec of recs.values()) {
      if (rec.isRoom || skip.has(rec.id) || !seen(rec) || !rec.model.slots.length || /^(box|other|chair|plant)$/.test(rec.kind)) continue
      const [w, h, d] = rec.size
      if (sw * sd > w * d * 1.02) continue                    // 比它还大的放不下
      local.copy(ray).applyMatrix4(inv.copy(rec.body.matrixWorld).invert())
      const o = local.origin, k = local.direction, hit = hitBox(local, [-w / 2, 0, -d / 2, w / 2, h, d / 2])
      if (!hit || hit[0] <= 0 || (best && hit[0] >= best.t)) continue
      const at = v.copy(k).multiplyScalar(hit[0]).add(o), inner = rec.model.slots.filter((s) => !s.spare && s.y < h - 0.03)
      const onTop = k.y < 0 && (at.y > h - 0.005 || (!inner.length && at.y > h - 0.1)), top = onTop && topOf(rec)
      const levels = [...new Set(inner.filter((s) => s.x1 - s.x0 >= Math.min(sw, sd) * 0.9).map((s) => s.y))].sort((a, b) => a - b)
      const y = levels.filter((q) => q <= at.y + 0.02).pop() ?? levels[0]
      const slot = onTop ? top : y != null && cellAt(inner.filter((s) => s.y === y && s.x1 - s.x0 >= Math.min(sw, sd) * 0.9), at.x)
      if (!slot) continue
      if (by !== ray) local.copy(by).applyMatrix4(inv)
      const down = k.y < -1e-3 ? (slot.y - o.y) / k.y : 0
      best = { t: hit[0], rec, slot, onTop: !!onTop, x: down > 0 ? o.x + k.x * down : at.x, z: down > 0 ? o.z + k.z * down : (slot.z0 + slot.z1) / 2 }
    }
    return best
  }
  // 落在这一格里的样子。rot: 比柜子的正面多转多少。抽屉拉出来了, 里面的跟着在外头
  function landed({ rec, slot, onTop, x, z }, p, rot = 0) {
    const [bx, bz] = settleIn(slot, [p.w, p.h, p.d], rot, x, z, onTop), mv = rec.movers[slot.mover]
    const out = mv?.type === 'slide' ? mv.group.position.z - mv.pivot[2] : 0
    rec.body.updateWorldMatrix(true, false)
    const q = v.set(bx, onTop ? rec.size[1] : slot.y, bz + out).applyMatrix4(rec.body.matrixWorld)
    return { rec, slot, onTop, x: bx, z: bz, shown: { ...p, x: q.x, y: q.y, z: q.z, rot: (pieceOf(rec).rot + rot) % 360 } }
  }
  // 视线落在哪间房的地上
  function floorAt(ray) {
    let best = null
    for (const rec of recs.values()) {
      if (!rec.isRoom) continue
      const t = (rec.info.y - ray.origin.y) / ray.direction.y
      if (!(t > 0) || (best && t >= best.t)) continue
      const x = ray.origin.x + ray.direction.x * t, z = ray.origin.z + ray.direction.z * t
      if (pointInPolygon(x, z, rec.outline)) best = { t, rec, x, z }
    }
    return best
  }

  // 从 eye 看 target, 中间隔着哪些家具
  function blockers(eye, target, keep) {
    root.updateMatrixWorld()
    const out = new Set(), dir = new THREE.Vector3().subVectors(target, eye), dist = dir.length()
    const ray = new THREE.Ray(eye.clone(), dir.normalize())
    const safe = new Set(keep.flatMap((id) => (recs.has(id) ? [...chain(recs.get(id))].map((r) => r.id) : [])))
    for (const rec of recs.values()) {
      if (rec.isRoom || safe.has(rec.id) || !seen(rec)) continue
      local.copy(ray).applyMatrix4(inv.copy(rec.body.matrixWorld).invert())
      if (rec.model.hit.some((b) => { const h = hitBox(local, b); return h && h[0] < dist - 0.05 })) out.add(rec.id)
    }
    return out
  }

  function placeGround() {
    const s = bounds().getBoundingSphere(new THREE.Sphere())
    if (!(s.radius > 0)) s.set(new THREE.Vector3(), 4)
    const r = Math.max(9, s.radius * 3.2)
    ground.scale.set(r, 1, r)
    ground.position.x = s.center.x; ground.position.z = s.center.z
    materials.groundUniforms.uFade.value.set(s.center.x, s.center.z, r)
  }

  function disposeModel(m) {
    for (const g of m.parts.values()) g.dispose()
    for (const mv of m.movers) for (const g of mv.parts?.values() || []) g.dispose()
  }
  function clear() {
    const cached = new Set()
    for (const { model } of models.values()) {
      for (const g of model.parts.values()) cached.add(g)
      for (const mv of model.movers) for (const g of mv.parts?.values() || []) cached.add(g)
    }
    root.traverse((o) => { if (o.isMesh && !cached.has(o.geometry)) o.geometry.dispose() })
    root.clear()
    recs.clear(); itemHome = new Map(); walls = []; ghosts = new Set()
  }

  return {
    root, recs, build, step, pieceOf, put, pulled, topOf, landing, landed, floorAt, updateWalls, wallUp, setGhosts, blockers, pick, boundsOf, itemBounds, frontOf, bounds, silhouette, remark,
    get walls() { return walls },
    homeOfItem: (id) => itemHome.get(id) || null,
    infoOf: (id) => world.get(id) || null,
    // 要看的东西在抽屉里, 得从上往下看
    inDrawer(rec) {
      if (rec.slot?.mover >= 0) return true
      const at = targets(rec)
      return at.size ? Math.max(...at) >= 0 : !!rec.model?.movers.length && rec.model.movers.every((m) => m.type === 'slide')
    },
    // 下面几个返回"有没有东西要动"
    setOpenRooms(ids) {
      openRooms = new Set(ids)
      for (const r of recs.values()) if (r.isRoom) fill(r)
      return decide()
    },
    setHighlight({ itemIds = [], locationId = null } = {}) {
      const touched = new Set([...hot, ...itemIds].map((id) => itemHome.get(id)).filter(Boolean))
      hot = new Set(itemIds); hotLoc = locationId
      const moving = decide()
      for (const r of touched) fill(r)
      aimAll()
      remark()
      return moving || touched.size > 0
    },
    select(id, closed = false) {
      selected = id; shut = closed
      const moving = decide(), pulling = aimAll()
      remark()
      return moving || pulling
    },
    // 有东西正悬在这个柜子上方: 先把它打开。null = 没有了
    welcome(id) {
      if (guest === id) return false
      guest = id
      const moving = decide(), pulling = aimAll()
      return moving || pulling
    },
    get marked() { return hot.size > 0 || hotLoc != null || selected != null },
    get highlighted() { return { itemIds: [...hot], locationId: hotLoc } },
    dispose() {
      clear()
      for (const { model } of models.values()) disposeModel(model)
      models.clear()
      groundGeo.dispose()
      root.removeFromParent(); ground.removeFromParent()
    },
  }
}
