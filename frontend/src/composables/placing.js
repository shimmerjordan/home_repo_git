// 摆家具的规则: 拖到这儿该贴哪面墙、和谁对齐、离四周多远、最后存成什么。只算不画。
//
// 这里说的一件东西 (piece) 是"看到的样子":
//   x, y, z  底面中心在世界里的位置      rot  正面朝哪 (角度约定同 autoLayout, 正面 = 局部 +z)
//   w, h, d  站在正面看的宽、高、深
// 数据里还有一层"没设过朝向就自动背靠墙"。拖动时不管它, 存的时候一次换算清楚 (见 asStored)。
import { corners, facingDeg, overlap, turn, wallsOf } from './autoLayout.js'
import { pointInPolygon } from './sceneLayout.js'

export const GAP = 0.015                 // 背板离墙留一点, 和自动摆放一样
const SIDES = { right: [1, 0], left: [-1, 0], front: [0, 1], back: [0, -1] }

// 这些四面都能朝人, 靠近墙也不替它转身
export const hugsWall = (kind) => !/^(table|chair|plant|box|other|room)$/.test(kind)
// 小件: 拖到桌面、柜顶、搁板上就放在上面
export const isSmall = (kind) => /^(box|other|plant|microwave|tv|stove)$/.test(kind)

const dot = (a, b) => a[0] * b[0] + a[1] * b[1]
const clamp = (v, lo, hi) => (lo > hi ? (lo + hi) / 2 : Math.max(lo, Math.min(hi, v)))
const round = (v) => Math.round(v * 1000) / 1000
export const norm = (deg) => ((Math.round(deg * 10) / 10) % 360 + 360) % 360
// 从中心到边, 沿 q 这个方向有多远
const reachOf = (p, q) => Math.abs(dot(turn(1, 0, p.rot), q)) * p.w / 2 + Math.abs(dot(turn(0, 1, p.rot), q)) * p.d / 2
const parallel = (a, b) => { const k = (((a - b) % 90) + 90) % 90; return k < 1 || k > 89 }
const box = (p) => ({ x: p.x, z: p.z, w: p.w, d: p.d, rot: p.rot, y0: p.y, y1: p.y + p.h })
const besides = (a, b) => a.y < b.y + b.h - 0.01 && b.y < a.y + a.h - 0.01          // 高度上碰得着

// ---------- 不出屋 ----------
// 点跑到墙外时, 换成墙上离它最近的那一点
function intoRoom(x, z, poly, walls) {
  if (pointInPolygon(x, z, poly)) return [x, z]
  let best = [x, z], least = Infinity
  for (const { a, u, n, len } of walls) {
    const t = clamp((x - a[0]) * u[0] + (z - a[1]) * u[1], 0, len), q = [a[0] + u[0] * t + n[0] * 0.001, a[1] + u[1] * t + n[1] * 0.001]
    const far = Math.hypot(x - q[0], z - q[1])
    if (far < least) { least = far; best = q }
  }
  return best
}
// 有一截伸进墙里就推回来。每次只管伸得最少的那面墙, L 形房间的内角才不会推错方向
export function keepInside(p, poly) {
  const walls = wallsOf(poly), out = { ...p }
  for (let n = 0; n < 8; n++) {
    const foot = corners(out)
    let least = null
    for (const { a, u, n: m, len } of walls) {
      const along = foot.map(([x, z]) => (x - a[0]) * u[0] + (z - a[1]) * u[1]), off = foot.map(([x, z]) => (x - a[0]) * m[0] + (z - a[1]) * m[1])
      if (Math.min(Math.max(...along), len) - Math.max(Math.min(...along), 0) < 0.01) continue      // 不挨着这面墙
      const by = -Math.min(...off)
      if (by > 1e-4 && Math.max(...off) > 0 && (!least || by < least.by)) least = { by, m }
    }
    if (!least) break
    out.x += least.m[0] * least.by; out.z += least.m[1] * least.by
  }
  return out
}

// ---------- 对齐 ----------
// 沿 axis 方向挪一点点就能贴上或对齐的, 挑挪得最少的。贴着优先于对齐。
function align(p, axis, { walls = [], others = [], reach, gap = GAP }) {
  const q = turn(...axis, p.rot), r = [-q[1], q[0]]
  const c = dot([p.x, p.z], q), e = reachOf(p, q), cr = dot([p.x, p.z], r), er = reachOf(p, r)
  let best = null
  const offer = (by, touch, line) => {
    const far = Math.abs(by) - (touch ? 0.02 : 0)
    if (Math.abs(by) <= reach && (!best || far < best.far)) best = { by, far, line }
  }
  for (const { a, b, n } of walls) {
    const s = dot(n, q), ends = [dot(a, r), dot(b, r)]
    if (Math.abs(s) < 0.999 || Math.max(...ends) < cr - er + 0.02 || Math.min(...ends) > cr + er - 0.02) continue
    offer(dot(a, q) + s * (gap + e) - c, true)
  }
  for (const o of others) {
    if (!parallel(o.rot, p.rot)) continue
    const oc = dot([o.x, o.z], q), oe = reachOf(o, q), or = dot([o.x, o.z], r), oer = reachOf(o, r), apart = Math.abs(or - cr) - oer - er
    if (apart > 2.5) continue
    const line = (at) => {
      const from = Math.min(cr - er, or - oer), to = Math.max(cr + er, or + oer)
      return [[q[0] * at + r[0] * from, q[1] * at + r[1] * from], [q[0] * at + r[0] * to, q[1] * at + r[1] * to]]
    }
    if (apart < 0.05 && besides(o, p)) { offer(oc + oe + e - c, true); offer(oc - oe - e - c, true) }
    offer(oc - oe + e - c, false, line(oc - oe)); offer(oc + oe - e - c, false, line(oc + oe)); offer(oc - c, false, line(oc))
  }
  return best && { x: q[0] * best.by, z: q[1] * best.by, line: best.line }
}

// ---------- 椅子 ----------
// 靠近桌子就转过去对着桌子, 再塞进去一点
function toTable(p, tables, reach) {
  let best = null
  for (const t of tables) {
    const [lx, lz] = turn(p.x - t.x, p.z - t.z, -t.rot), ox = Math.abs(lx) - t.w / 2, oz = Math.abs(lz) - t.d / 2
    const out = Math.max(ox, oz)
    if (out > p.d / 2 + 0.3 || out < -0.3 || Math.min(ox, oz) > 0 || (best && out > best.out)) continue
    const side = ox > oz, sx = lx > 0 ? 1 : -1, sz = lz > 0 ? 1 : -1, seat = p.d / 2 - 0.12
    const near = Math.abs(out - seat) < reach * 2 ? seat : out
    const at = side ? [sx * (t.w / 2 + near), lz] : [lx, sz * (t.d / 2 + near)]
    best = { out, at: turn(...at, t.rot), t, rot: t.rot + (side ? (sx > 0 ? 90 : 270) : sz > 0 ? 180 : 0) }
  }
  return best && { x: best.t.x + best.at[0], z: best.t.z + best.at[1], rot: norm(best.rot) }
}

// ---------- 在地上拖 ----------
// 拖到 at: 靠近墙就背过去贴上, 靠近别的家具就对齐, 不会出屋。没贴着墙时朝向就是 p.rot ——
// 一路拖过来的每一下都给它原来的朝向, 路过的墙就不会把它转走。
//   reach  多近算"靠近" (米), 画面离得远就大一点
//   free   吸附关着: 只保证不出屋
//   held   这会儿贴着哪面墙: 要拉远一点才松开, 不会在墙角来回跳
//   skip   不替它转身的墙 (用户特意侧着放的)
export function slide(p, at, { poly, others = [], reach = 0.1, free = false, held = null, skip } = {}) {
  const walls = poly ? wallsOf(poly) : [], [x, z] = poly ? intoRoom(at.x, at.z, poly, walls) : [at.x, at.z]
  let out = { ...p, x, z }, wall = null
  const guides = [], take = (by) => { if (by) { out.x += by.x; out.z += by.z; if (by.line) guides.push(by.line) } }
  if (!free) {
    if (hugsWall(p.kind)) {
      const zone = clamp(reach * 2.5, 0.12, 0.35)
      let least = Infinity
      walls.forEach((w, i) => {
        const along = (x - w.a[0]) * w.u[0] + (z - w.a[1]) * w.u[1], gap = (x - w.a[0]) * w.n[0] + (z - w.a[1]) * w.n[1] - p.d / 2 - (i === held ? zone * 0.6 : 0)
        if (skip?.has(i) || w.len < p.w - 0.02 || along < -0.05 || along > w.len + 0.05 || gap > zone || gap >= least) return
        least = gap; wall = i
      })
    }
    const chair = p.kind === 'chair' && toTable(out, others.filter((o) => /^(table|desk)$/.test(o.kind)), reach)
    if (wall != null) {
      const w = walls[wall], along = clamp((x - w.a[0]) * w.u[0] + (z - w.a[1]) * w.u[1], p.w / 2, w.len - p.w / 2), off = p.d / 2 + GAP
      out = { ...out, rot: norm(facingDeg(...w.n)), x: w.a[0] + w.u[0] * along + w.n[0] * off, z: w.a[1] + w.u[1] * along + w.n[1] * off }
      take(align(out, [1, 0], { walls, others, reach }))
    } else if (chair) Object.assign(out, chair)
    else {
      const gap = p.kind === 'room' ? 0 : GAP
      take(align(out, [1, 0], { walls, others, reach, gap })); take(align(out, [0, 1], { walls, others, reach, gap }))
    }
  }
  if (poly) out = keepInside(out, poly)
  return { ...out, x: round(out.x), z: round(out.z), wall, guides }
}

// 抓起来那一刻: 背靠着哪面墙; 挨着哪些墙却没背对它 (那是用户特意摆的, 顺着拖不替他转)
export function touching(p, poly) {
  const skip = new Set()
  let held = null
  wallsOf(poly).forEach((w, i) => {
    const gap = (p.x - w.a[0]) * w.n[0] + (p.z - w.a[1]) * w.n[1] - reachOf(p, w.n), along = (p.x - w.a[0]) * w.u[0] + (p.z - w.a[1]) * w.u[1]
    if (gap > 0.35 || along < 0 || along > w.len) return
    const back = norm(p.rot - facingDeg(...w.n))
    if (back > 1 && back < 359) skip.add(i); else if (gap < 0.12) held = i
  })
  return { held, skip }
}
// 已经离开了的墙不再特殊对待, 再靠过去就照常
export function forget(skip, p, poly) {
  const walls = wallsOf(poly), far = Math.max(p.w, p.d) / 2 + 0.4
  for (const i of skip) { const w = walls[i]; if (!w || (p.x - w.a[0]) * w.n[0] + (p.z - w.a[1]) * w.n[1] > far) skip.delete(i) }
}

// 推到最近的墙边, 背对着它。那儿已经有东西了就顺着墙让开; 哪儿都放不下时才叠着放。
export function toWall(p, poly, others = []) {
  let best = null
  const offer = (q, extra) => { const far = Math.hypot(q.x - p.x, q.z - p.z) + extra; if (!best || far < best.far) best = { far, q } }
  for (const w of wallsOf(poly)) {
    if (w.len < p.w - 0.02) continue
    const from = p.w / 2 + GAP, to = w.len - p.w / 2 - GAP, off = p.d / 2 + GAP, here = clamp((p.x - w.a[0]) * w.u[0] + (p.z - w.a[1]) * w.u[1], from, to)
    const at = (s) => keepInside({ ...p, rot: norm(facingDeg(...w.n)), x: w.a[0] + w.u[0] * s + w.n[0] * off, z: w.a[1] + w.u[1] * s + w.n[1] * off }, poly)
    offer(at(here), clash(at(here), others) ? 100 : 0)
    for (const way of [0.05, -0.05]) for (let s = here + way; s > from - 1e-6 && s < to + 1e-6; s += way) if (!clash(at(s), others)) { offer(at(s), 0); break }
  }
  return best && { ...best.q, x: round(best.q.x), z: round(best.q.z) }
}

// ---------- 挂在墙上 ----------
// 从镜头看过去先碰到哪面墙的里侧。rooms: [{ id, poly, y, h }], ray: { from: [x,y,z], to: [dx,dy,dz] }
// seen(room, wall, x, z): 那一段墙这会儿看得见吗 —— 挡着视线放倒了的, 视线直接穿过去
export function wallHit({ from, to }, rooms, seen = () => true) {
  let best = null
  for (const room of rooms) wallsOf(room.poly).forEach((w, i) => {
    const k = to[0] * w.n[0] + to[2] * w.n[1]
    if (k > -1e-4) return                              // 从背后看过去的不算
    const t = ((w.a[0] - from[0]) * w.n[0] + (w.a[1] - from[2]) * w.n[1]) / k
    if (t <= 0 || (best && t >= best.t)) return
    const x = from[0] + to[0] * t, z = from[2] + to[2] * t, along = (x - w.a[0]) * w.u[0] + (z - w.a[1]) * w.u[1], up = from[1] + to[1] * t - room.y
    if (along >= 0 && along <= w.len && up >= 0 && up <= room.h && seen(room, w, x, z)) best = { t, room, i, along, up }
  })
  return best
}
// 沿着这面墙上下左右挪
export function hang(p, wall, along, up, { room, others = [], reach = 0.08, free = false }) {
  const off = p.d / 2 + GAP, a = clamp(along, p.w / 2, wall.len - p.w / 2)
  let out = { ...p, rot: norm(facingDeg(...wall.n)), x: wall.a[0] + wall.u[0] * a + wall.n[0] * off, z: wall.a[1] + wall.u[1] * a + wall.n[1] * off }
  out.y = rise(out, room.y + up, { floor: room.y, ceiling: room.h, others, reach, free })
  const guides = []
  if (!free) {
    const by = align(out, [1, 0], { walls: wallsOf(room.poly), others, reach })
    if (by) { out.x += by.x; out.z += by.z; if (by.line) guides.push(by.line) }
  }
  out = keepInside(out, room.poly)
  return { ...out, x: round(out.x), z: round(out.z), guides }
}

// ---------- 离地 ----------
const above = (a, b) => overlap({ ...box(a), y0: 0, y1: 1 }, { ...box(b), y0: 0, y1: 1 })
// 抬到 y: 落地、搁在别的家具顶上、和旁边挂着的齐平, 靠近了就吸过去
export function rise(p, y, { floor = 0, ceiling = 2.7, others = [], reach = 0.05, free = false } = {}) {
  const top = floor + Math.max(0, ceiling - p.h)
  const to = clamp(y, floor, top)
  if (free) return round(to)
  const marks = [floor, top]
  for (const o of others) {
    if (above(p, o)) marks.push(o.y + o.h, o.y - p.h)
    else if (o.y > floor + 0.3 && Math.hypot(o.x - p.x, o.z - p.z) < 2.5) marks.push(o.y, o.y + o.h - p.h)
  }
  let best = Math.round((to - floor) * 100) / 100 + floor, least = reach
  for (const m of marks) if (m >= floor - 1e-6 && m <= top + 1e-6 && Math.abs(m - to) < least) { least = Math.abs(m - to); best = m }
  return round(best)
}
// 顶面拉到多高: 和旁边的齐平, 靠近了就吸过去。返回新的高度
export function taller(p, h, { floor = 0, ceiling = 2.7, others = [], reach = 0.05, free = false, min = 0.05 } = {}) {
  const most = Math.max(min, floor + ceiling - p.y), to = clamp(h, min, most)
  if (free) return round(to)
  let best = Math.round(to * 100) / 100, least = reach
  for (const m of [most, ...others.filter((o) => Math.hypot(o.x - p.x, o.z - p.z) < 3).map((o) => o.y + o.h - p.y)]) {
    if (m >= min && m <= most + 1e-6 && Math.abs(m - to) < least) { least = Math.abs(m - to); best = m }
  }
  return round(best)
}
// 是不是搁在别的家具顶上
export const standsOn = (p, others) => others.find((o) => Math.abs(o.y + o.h - p.y) < 0.03 && p.y > 0.05 && above({ ...p, w: 0.02, d: 0.02 }, o)) || null

// 搁在它顶上的 (柜子上的电视) 跟着一起走: 记下各自离它多远, 挪完再照着放回去
export const ridersOf = (p, others) => others.filter((o) => standsOn(o, [p])).map((o) => {
  const [x, z] = turn(o.x - p.x, o.z - p.z, -p.rot)
  return { piece: o, x, z, up: o.y - p.y - p.h, rot: o.rot - p.rot }
})
export function riding(r, p) {
  const [x, z] = turn(r.x, r.z, p.rot)
  return { ...r.piece, x: p.x + x, y: p.y + p.h + r.up, z: p.z + z, rot: norm(p.rot + r.rot) }
}

// ---------- 转 ----------
// 15 度一档, 靠近正方向和墙的方向时更容易停住
export function spin(deg, { base = 0, poly, free = false } = {}) {
  const a = deg - base
  if (free) return norm(Math.round(a) + base)
  for (const w of poly ? wallsOf(poly) : []) {
    const at = facingDeg(...w.n), off = Math.abs(((deg - at) % 90 + 135) % 90 - 45)
    if (off < 6) return norm(at + Math.round((deg - at) / 90) * 90)
  }
  const square = Math.round(a / 90) * 90
  return norm((Math.abs(a - square) < 7 ? square : Math.round(a / 15) * 15) + base)
}

// ---------- 改大小 ----------
// 拉一个面, 对面不动。to = 这一面拉到的位置: 离原来的中心、沿这一面朝外的方向有多远
export function stretch(p, side, to, { poly, others = [], reach = 0.05, free = false, min = 0.05 } = {}) {
  const axis = SIDES[side], key = axis[0] ? 'w' : 'd', q = turn(...axis, p.rot), fixed = -p[key] / 2
  let edge = Math.max(to, fixed + min)
  if (!free) {
    // 借用对齐: 把要拉的这一面当成一片很薄的东西, 看它会贴到谁上
    const flat = { ...p, [key]: 0.0001, x: p.x + q[0] * edge, z: p.z + q[1] * edge }
    const by = align(flat, axis, { walls: poly ? wallsOf(poly) : [], others, reach, gap: p.kind === 'room' ? 0 : GAP })
    const snapped = by && edge + by.x * q[0] + by.z * q[1]
    edge = by && snapped - fixed >= min ? snapped : fixed + Math.max(min, Math.round((edge - fixed) * 100) / 100)
  }
  const size = round(edge - fixed), shift = fixed + size / 2
  return { ...p, [key]: size, x: round(p.x + q[0] * shift), z: round(p.z + q[1] * shift) }
}

// 把宽、深或高改成 size: 背靠着墙就往外加深, 一头顶着墙就往另一头加宽, 不然两边一起加
export function resize(p, key, size, sides = []) {
  if (key === 'h') return { ...p, h: round(clamp(size, 0.02, 6)) }
  const [a, b] = key === 'w' ? ['left', 'right'] : ['back', 'front'], tight = (side) => (sides.find((g) => g.side === side)?.dist ?? 9) < 0.05
  const v = clamp(size, 0.05, 20), side = tight(a) && !tight(b) ? b : tight(b) && !tight(a) ? a : null
  return side ? stretch(p, side, v - p[key] / 2, { free: true }) : { ...p, [key]: round(v) }
}

// ---------- 离四周多远 ----------
// 每一面正前方最近的墙或家具, 量整条边的宽度。用来标数字, 也用来按数字挪。
export function gaps(p, { poly, others = [] } = {}) {
  const out = []
  for (const side of Object.keys(SIDES)) {
    const q = turn(...SIDES[side], p.rot), r = [-q[1], q[0]]
    const edge = dot([p.x, p.z], q) + reachOf(p, q), cr = dot([p.x, p.z], r), half = Math.max(0.005, reachOf(p, r) - 0.01)
    let best = null
    const look = (a, b, id) => {
      let [ra, rb, qa, qb] = [dot(a, r) - cr, dot(b, r) - cr, dot(a, q), dot(b, q)]
      if (ra > rb) [ra, rb, qa, qb] = [rb, ra, qb, qa]
      const lo = Math.max(ra, -half), hi = Math.min(rb, half)
      if (lo > hi || rb - ra < 1e-6) return
      const at = (t) => qa + (qb - qa) * (t - ra) / (rb - ra), [m, n] = [at(lo), at(hi)], dist = Math.min(m, n) - edge
      if (dist > -0.02 && (!best || dist < best.dist - 1e-6)) best = { side, id, dist: Math.max(0, dist), along: Math.abs(m - n) < 0.005 ? (lo + hi) / 2 : m < n ? lo : hi }
    }
    for (const w of poly ? wallsOf(poly) : []) if (dot(w.n, q) < -0.05) look(w.a, w.b, null)
    for (const o of others) {
      if (!besides(o, p)) continue
      const c = corners(o)
      c.forEach((a, i) => { const b = c[(i + 1) % 4]; if (((a[0] + b[0]) / 2 - o.x) * q[0] + ((a[1] + b[1]) / 2 - o.z) * q[1] < -1e-6) look(a, b, o.id) })
    }
    if (!best) continue
    const from = [q[0] * edge + r[0] * (cr + best.along), q[1] * edge + r[1] * (cr + best.along)]
    out.push({ side, id: best.id, dist: round(best.dist), from, to: [from[0] + q[0] * best.dist, from[1] + q[1] * best.dist] })
  }
  return out
}
// 朝某一面挪多少米 (负的就是往回退)
export function shift(p, side, by) {
  const q = turn(...SIDES[side], p.rot)
  return { ...p, x: round(p.x + q[0] * by), z: round(p.z + q[1] * by) }
}

// 和谁叠在一起了。桌子底下是空的: 椅子、矮柜子塞进去不算
export function clash(p, others) {
  const under = (a, b) => /^(table|desk)$/.test(a.kind) && b.y < a.y + 0.05 && (b.kind === 'chair' || b.y + b.h < a.y + a.h - 0.03)
  return others.find((o) => !under(o, p) && !under(p, o) && overlap(box({ ...p, w: p.w - 0.02, d: p.d - 0.02 }), box(o))) || null
}

// ---------- 存 ----------
// 看到的样子 → 相对上级的坐标。
//   up     上级在世界里的 { x, y, z, rotDeg }, 没有上级就不给
//   extra  上级是家具时, 它的正面比数据里多转了多少 (里面的东西跟着转)
// 直接放在房间里的, 朝向从此以 rot 为准 (faced 记 0), 不再替他猜
export function asStored(p, old, up, extra = null, keep = false) {
  const [lx, lz] = up ? turn(p.x - up.x, p.z - up.z, -up.rotDeg) : [p.x, p.z], across = !!extra && extra % 180 !== 0
  const g = { ...old, x: round(lx), y: round(p.y - (up ? up.y : 0)), z: round(lz), rot: norm(p.rot - (extra || 0) - (up ? up.rotDeg : 0)), w: round(across ? p.d : p.w), h: round(p.h), d: round(across ? p.w : p.d), level: 0, slot: 0 }
  if (extra == null) g.faced = 0; else if (keep) g.faced = extra; else delete g.faced
  return g
}
