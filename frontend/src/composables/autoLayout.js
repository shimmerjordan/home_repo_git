// 没摆过的位置画在哪, 以及家具朝哪边。平面图和 3D 用的是同一份结果。
//
// 位置可以只有一个名字 (列表里加的、CSV 导入的)。这里给它们一个确定的临时排布: 房间拼成一套
// 户型, 家具贴墙朝里, 箱子放进柜子的格子。只算不存, 用户亲手摆过一件才写进数据库。
import { buildWorldMap, catalogFor, effectiveGeometry, levelEdges, pointInPolygon, seenWidth, xInCell } from './sceneLayout.js'

const RAD = Math.PI / 180
const isRoomy = (loc) => loc.kind === 'room' || loc.kind === 'home'
const round = (v) => Math.round(v * 1000) / 1000

// ---------- 看名字认家具 ----------
// 从列表里建的位置大多是默认的"收纳箱"类型, 名字却写着"电视柜""冰箱"。
const BY_NAME = [
  [/冰箱|冰柜|冷柜/, 'fridge'], [/洗衣机|烘干机/, 'washer'], [/微波炉|烤箱/, 'microwave'], [/电视(机)?$/, 'tv'], [/空调$/, 'ac'],
  [/(箱|盒|篮|筐|袋|桶|包)子?$/, 'box'],                    // "衣柜顶上的箱子"是箱子
  [/马桶|坐便/, 'toilet'], [/浴缸/, 'bathtub'], [/淋浴/, 'shower'], [/洗手台|洗手盆|洗脸盆|水槽|水池/, 'sink'], [/燃气灶|灶台|煤气灶/, 'stove'],
  [/衣柜|衣橱/, 'wardrobe'], [/抽屉|斗柜/, 'drawer'], [/架/, 'shelf'], [/柜|橱/, 'cabinet'], [/书桌|电脑桌|办公桌|写字台|工位|梳妆台/, 'desk'],
  [/桌|茶几|操作台/, 'table'], [/沙发/, 'sofa'], [/床$/, 'bed'], [/椅|凳/, 'chair'], [/绿植|盆栽|花盆/, 'plant'],
]
// geometry.plain: 用户亲手选了"收纳箱", 别再按名字猜。
function shapeOf(loc, inRoom) {
  if (!inRoom || loc.geometry?.plain || (loc.kind !== 'box' && loc.kind !== 'other' && catalogFor(loc.kind))) return loc.kind
  return BY_NAME.find(([re]) => re.test(loc.name || ''))?.[1] || loc.kind
}

// 没填尺寸时, 名字比类型更说明大小: 电视柜和衣柜都算"柜子", 高矮差得远。[宽, 高, 深, 层数, 离地]
const SIZE_BY_NAME = [
  [/电视柜/, [1.8, 0.48, 0.42, 2]], [/餐边柜|玄关柜|矮柜/, [1.3, 0.85, 0.4, 2]], [/床头柜|边柜|边几/, [0.48, 0.52, 0.4, 2]], [/鞋柜/, [1, 1.05, 0.35, 3]],
  [/吊柜/, [1.4, 0.65, 0.35, 2, 1.5]], [/镜柜/, [0.75, 0.7, 0.16, 2, 1.25]], [/橱柜|地柜|灶台柜/, [1.8, 0.85, 0.6, 2]],
  [/洗漱柜|浴室柜|洗手柜|台盆柜/, [0.8, 0.82, 0.46, 2]], [/茶几/, [1.1, 0.42, 0.6]],
]

const ROOM_AREA = [[/客厅|起居|living/i, 22], [/主卧/, 16], [/卧|bedroom/i, 13], [/书房|办公|study/i, 10], [/餐/, 10], [/厨|kitchen/i, 8],
  [/卫|厕|浴|bath/i, 5], [/阳台|露台|balcony/i, 6], [/玄关|门厅|走廊|过道/, 5], [/储|杂物|衣帽/, 6], [/车库/, 18]]

// ---------- 几何小工具 ----------
// 角度约定同平面图: 局部 (x, z) → (x·cos − z·sin, x·sin + z·cos); 正面朝局部 +z。
export const turn = (x, z, deg) => { const c = Math.cos(deg * RAD), s = Math.sin(deg * RAD); return [x * c - z * s, x * s + z * c] }
export const facingDeg = (nx, nz) => Math.round(Math.atan2(-nx, nz) / RAD * 100) / 100

export const rectPolygon = (w, d) => [[-w / 2, -d / 2], [w / 2, -d / 2], [w / 2, d / 2], [-w / 2, d / 2]]
export const roomPolygon = (g) => g.polygon || rectPolygon(g.w, g.d)

export const corners = (r) => rectPolygon(r.w, r.d).map(([x, z]) => { const p = turn(x, z, r.rot); return [r.x + p[0], r.z + p[1]] })
export function overlap(a, b) {
  if (a.y0 >= b.y1 - 0.01 || b.y0 >= a.y1 - 0.01) return false
  const far = (Math.hypot(a.w, a.d) + Math.hypot(b.w, b.d)) / 2
  if ((a.x - b.x) ** 2 + (a.z - b.z) ** 2 > far * far) return false          // 离得远的占大多数, 不用细算
  const A = corners(a), B = corners(b)
  for (const deg of [a.rot, a.rot + 90, b.rot, b.rot + 90]) {
    const [ux, uz] = turn(1, 0, deg)
    const span = (P) => { const v = P.map(([x, z]) => x * ux + z * uz); return [Math.min(...v), Math.max(...v)] }
    const [a0, a1] = span(A), [b0, b1] = span(B)
    if (a1 <= b0 + 0.01 || b1 <= a0 + 0.01) return false
  }
  return true
}
function within(r, poly) {
  const k = { ...r, w: Math.max(0.01, r.w - 0.03), d: Math.max(0.01, r.d - 0.03) }
  const c = corners(k)
  return c.every((p, i) => {
    const q = c[(i + 1) % 4]
    return pointInPolygon(p[0], p[1], poly) && pointInPolygon((p[0] + q[0]) / 2, (p[1] + q[1]) / 2, poly)
  })
}

// 屋子的每面墙: 从 a 沿 u 走 len 米, n 朝屋里。
export const wallsOf = (poly) => poly.map((a, i) => {
  const b = poly[(i + 1) % poly.length], len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1e-6
  const u = [(b[0] - a[0]) / len, (b[1] - a[1]) / len]
  let n = [-u[1], u[0]]
  if (!pointInPolygon((a[0] + b[0]) / 2 + n[0] * 0.02, (a[1] + b[1]) / 2 + n[1] * 0.02, poly)) n = [-n[0], -n[1]]
  return { a, b, u, n, len }
})

// 按面积把一块长方形切成若干间, 每间尽量方正, 相邻的共用一道墙。
function treemap(list, x, z, w, d) {
  const out = []
  list = [...list]
  while (list.length) {
    const side = Math.min(w, d), row = []
    let sum = 0, worst = Infinity
    while (list.length) {
      const thick = (sum + list[0].area) / side
      const ratio = Math.max(...[...row, list[0]].map((r) => Math.max(r.area / thick / thick, thick * thick / r.area)))
      if (ratio > worst) break
      worst = ratio
      sum += list[0].area
      row.push(list.shift())
    }
    const thick = sum / side
    let at = 0
    for (const r of row) {
      const len = r.area / thick
      out.push(w >= d ? { ...r, x0: x, z0: z + at, x1: x + thick, z1: z + at + len } : { ...r, x0: x + at, z0: z, x1: x + at + len, z1: z + thick })
      at += len
    }
    if (w >= d) { x += thick; w -= thick } else { z += thick; d -= thick }
  }
  return out
}

// ---------- 房间里的家具 ----------
export const HANGS = { ac: 2.2, tv: 0.9 }              // 没有柜子托着的时候挂多高
// 站在地上的大件和空调: 推到桌子底下、从柜子上方经过, 都不算放进柜子
export const LOOSE = /^(chair|sofa|bed|table|desk|fridge|washer|sink|toilet|bathtub|shower|ac)$/
// 电视、微波炉、灶具、盆栽放到矮柜子上, 是搁在柜面上, 不是收进柜子里
export const goesOnTop = (kind, high) => catalogFor(kind)?.container === false && high < 1.4
const ORDER = ['bed', 'wardrobe', 'sofa', 'fridge', 'bathtub', 'shower', 'shelf', 'cabinet', 'toilet', 'sink', 'stove', 'washer', 'desk', 'drawer',
  'table', 'chair', 'tv', 'ac', 'microwave', 'other', 'box', 'plant']
const rank = (k) => { const i = ORDER.indexOf(k); return i < 0 ? ORDER.indexOf('other') : i }

function furnish(poly, todo, placed) {
  // 正面留出开柜门、拉抽屉的地方
  const withFront = (r) => {
    const reach = r.shape === 'box' || r.shape === 'plant' || r.y0 > 1 ? 0 : 0.55, [fx, fz] = turn(0, r.d / 2 + reach / 2, r.rot)
    return { ...r, front: reach ? { ...r, x: r.x + fx, z: r.z + fz, d: reach, y0: 0, y1: 1.6 } : null }
  }
  const busy = placed.map(withFront)
  const edges = wallsOf(poly)
  const longest = Math.max(...edges.map((e) => e.len))
  const xs = poly.map((p) => p[0]), zs = poly.map((p) => p[1])
  const rectOf = (it, x, z, rot) => ({ x, z, w: it.w, d: it.d, rot, y0: it.y, y1: it.y + it.h })

  function byWall(it) {
    let best = null
    for (const e of edges) {
      if (e.len < it.w - 0.01) continue
      const rot = facingDeg(e.n[0], e.n[1])
      const from = it.w / 2 + 0.02, to = Math.max(from, e.len - it.w / 2 - 0.02), steps = Math.ceil((to - from) / 0.08)
      for (let k = 0; k <= steps; k++) {
        const s = steps ? from + (to - from) * k / steps : from
        const off = it.d / 2 + 0.015
        const r = rectOf(it, e.a[0] + e.u[0] * s + e.n[0] * off, e.a[1] + e.u[1] * s + e.n[1] * off, rot)
        if (!within(r, poly) || busy.some((b) => overlap(r, b))) continue
        // 先靠里侧 (北、西) 的墙: 默认视角从南边看过来, 正面都朝着人。
        let score = (e.n[1] < -0.5 ? 1.1 : 0) + (e.n[0] < -0.5 ? 0.5 : 0)
        if (it.shape === 'bed' || it.shape === 'sofa') score += Math.abs(s - e.len / 2) * 0.35 + (longest - e.len) * 0.5
        else {
          let near = Math.min(s - it.w / 2, e.len - s - it.w / 2)
          for (const b of busy) near = Math.min(near, Math.max(0, Math.hypot(b.x - r.x, b.z - r.z) - (b.w + it.w) / 2))
          score += near * 0.6
        }
        for (const b of busy) if (b.front && overlap(r, b.front)) score += 3
        if (it.y < 1 && it.shape !== 'box' && it.shape !== 'plant') {
          const [fx, fz] = turn(0, it.d / 2 + 0.3, rot)
          const front = { ...r, x: r.x + fx, z: r.z + fz, d: 0.6 }
          for (const b of busy) if (overlap(front, b)) score += 2
        }
        if (!best || score < best.score - 1e-6) best = { score, r }
      }
    }
    return best && best.r
  }

  // 离墙和别的家具都最远的空地。
  function inMiddle(it) {
    let best = null
    for (let x = Math.min(...xs) + it.w / 2; x <= Math.max(...xs) - it.w / 2 + 1e-6; x += 0.15) {
      for (let z = Math.min(...zs) + it.d / 2; z <= Math.max(...zs) - it.d / 2 + 1e-6; z += 0.15) {
        const r = rectOf(it, x, z, 0)
        if (!within(r, poly) || busy.some((b) => overlap(r, b))) continue
        let room = Infinity
        for (const e of edges) room = Math.min(room, Math.abs((x - e.a[0]) * e.n[0] + (z - e.a[1]) * e.n[1]))
        for (const b of busy) room = Math.min(room, Math.hypot(b.x - x, b.z - z) - Math.min(b.w, b.d) / 2)
        if (!best || room > best.room + 1e-6) best = { room, r }
      }
    }
    return best && best.r
  }

  function atTable(it) {
    for (const t of busy.filter((b) => b.shape === 'table' || b.shape === 'desk')) {
      const long = t.w >= 1.15 ? [-t.w / 4, t.w / 4] : [0], out = it.d / 2 - 0.12
      const seats = long.map((x) => [x, t.d / 2 + out, 180])
      if (t.shape === 'desk') seats.splice(0, seats.length, [0, t.d / 2 + out, 180])
      else seats.push(...long.map((x) => [x, -t.d / 2 - out, 0]), [t.w / 2 + out, 0, 90], [-t.w / 2 - out, 0, 270])
      for (const [x, z, rot] of seats) {
        const [dx, dz] = turn(x, z, t.rot), r = rectOf(it, t.x + dx, t.z + dz, (t.rot + rot) % 360)
        if (within(r, poly) && !busy.some((b) => b !== t && overlap(r, b))) return r
      }
    }
    return null
  }

  // 顶上还空着的
  const top = (test) => busy.find((b) => b.y0 < 0.1 && test(b) && !busy.some((o) => overlap({ ...b, y0: b.y1, y1: b.y1 + 0.1 }, o)))
  function onTopOf(it, b) {
    it.y = b.y1
    return rectOf(it, b.x, b.z, b.rot)
  }

  const out = new Map()
  for (const it of [...todo].sort((a, b) => rank(a.shape) - rank(b.shape) || b.w - a.w || a.id - b.id)) {
    let r = null
    if (it.shape === 'tv') {
      const b = top((q) => q.shape === 'cabinet' && q.y1 <= 0.9) || top((q) => q.shape === 'cabinet' && q.y1 <= 1.2)
      if (b) r = onTopOf(it, b)
      else it.y = HANGS.tv
    } else if (it.shape === 'microwave') {
      const b = top((q) => /cabinet|drawer|table/.test(q.shape) && q.y1 <= 1.3 && q.w >= it.w)
      if (b) r = onTopOf(it, b)
    } else if (it.shape === 'stove' && it.h < 0.3) {          // 嵌在台面上的那种
      const b = top((q) => /cabinet|drawer/.test(q.shape) && q.y1 > 0.6 && q.y1 < 1.1 && q.w >= it.w)
      if (b) r = onTopOf(it, b)
    } else if (it.shape === 'ac') it.y = HANGS.ac
    r ||= it.shape === 'table' ? inMiddle(it) : it.shape === 'chair' ? atTable(it) : null
    r ||= byWall(it) || inMiddle(it)
    if (!r) {                     // 实在放不下: 摞在房间中间, 至少看得见
      const cx = xs.reduce((s, v) => s + v, 0) / xs.length, cz = zs.reduce((s, v) => s + v, 0) / zs.length
      r = rectOf(it, cx + (out.size % 3 - 1) * 0.3, cz + (Math.floor(out.size / 3) % 3 - 1) * 0.3, 0)
    }
    busy.push(withFront({ ...r, shape: it.shape }))
    out.set(it.id, { x: round(r.x), y: round(it.y), z: round(r.z), rot: ((r.rot % 360) + 360) % 360 })
  }
  return out
}

// ---------- 家具里的箱子 ----------
const DIGITS = '一二三四五六七八九十'
function levelFromName(name, n) {
  const m = /第?\s*([一二三四五六七八九十]|\d+)\s*[层格]/.exec(name || '')
  if (m) return Math.min(n, DIGITS.includes(m[1]) ? DIGITS.indexOf(m[1]) + 1 : +m[1] || 1)
  if (/顶层|上层|最上/.test(name)) return n
  if (/底层|下层|最下/.test(name)) return 1
  if (/中层|中间/.test(name)) return Math.ceil(n / 2)
  return 0
}

// 一格一格从左往右放, 这一格满了换下一格。说过放在左起第几个的先放。左右都是站在柜子正面看的
function stow(host, hostTop, todo, kids) {
  const n = host.levels >= 2 && !hostTop ? host.levels : 1, edges = levelEdges(n > 1 ? host : { h: host.h })
  const cells = []
  for (let l = 1; l <= n; l++) {
    const cols = (!hostTop && host.tiers?.[l - 1]?.cols) || 1, w = host.w / cols
    for (let c = 0; c < cols; c++) cells.push({ l, w, n: cols > 1 ? c + 1 : 0, x0: c * w - host.w / 2, x1: (c + 1) * w - host.w / 2, used: 0.04, h: hostTop ? Infinity : edges[l] - edges[l - 1] })
  }
  for (const k of kids) {
    const mine = cells.filter((c) => c.l === Math.min(n, k.level || 1)), c = mine.find((q) => k.x < q.x1) || mine[mine.length - 1]
    c.used = Math.max(c.used, k.x + k.w / 2 + 0.03 - c.x0)
  }
  const out = new Map()
  for (const it of [...todo].sort((a, b) => (a.slot || 99) - (b.slot || 99))) {
    const fit = (v, max) => (it.sized ? v : Math.min(v, Math.max(0.08, max)))
    const level = n > 1 ? Math.min(n, it.level || 0) || levelFromName(it.name, n) : 0, row = level ? cells.filter((c) => c.l === level) : cells
    const slot = (it.level && it.slot) || 0, open = slot && row[0].n ? [row[Math.min(slot, row.length) - 1]] : row
    const wide = (c) => fit(it.w, c.w - 0.08)
    const cell = open.find((c) => c.used + wide(c) <= c.w - 0.03) || open.reduce((a, c) => (c.used < a.used ? c : a))
    const w = wide(cell), h = fit(it.h, cell.h - 0.07), d = fit(it.d, host.d - 0.06)
    const x = Math.min(cell.x1 - w / 2, cell.x0 + cell.used + w / 2)
    cell.used += w + 0.03
    out.set(it.id, { x: round(x), y: hostTop ? round(host.h) : n > 1 ? round(edges[cell.l - 1]) : 0, z: 0, w: round(w), h: round(h), d: round(d), rot: 0, level: n > 1 ? cell.l : 0, slot: n > 1 ? cell.n || slot : 0 })
  }
  return out
}

// ---------- 汇总 ----------
const cache = new WeakMap()

// 返回一份"每个位置都有坐标"的列表。原本就有坐标的保留; 补出来的带 auto: true。
// 按名字认出来的类型记在 shape 里 (数据里的 kind 不动), 画图时一律用 shape || kind。
export function resolveLayout(locations) {
  if (cache.has(locations)) return cache.get(locations)
  const byId = new Map(locations.map((l) => [l.id, l]))
  const kids = new Map()
  for (const l of [...locations].sort((a, b) => a.id - b.id)) {
    const p = byId.has(l.parent_id) ? l.parent_id : 0
    if (!kids.has(p)) kids.set(p, [])
    kids.get(p).push(l)
  }
  // 两个以上的兄弟都正好在原点 = 其实没摆过 (旧版"一键排布"和位置页保存时会写成 0,0)。
  const loose = new Set()
  for (const list of kids.values()) {
    const zero = list.filter((l) => {
      const g = l.geometry
      if (!g || !Number.isFinite(g.x) || !Number.isFinite(g.z)) { loose.add(l.id); return false }
      return !g.x && !g.z && !g.polygon && !g.level
    })
    if (zero.length > 1 && !isLayered(byId.get(list[0].parent_id))) for (const l of zero) loose.add(l.id)
  }
  const inRoom = (l) => !byId.get(l.parent_id) || isRoomy(byId.get(l.parent_id))
  const shapes = new Map(locations.map((l) => [l.id, shapeOf(l, inRoom(l))]))
  const guessed = (l) => shapes.get(l.id) !== l.kind

  const geo = new Map()
  const of = (l) => geo.get(l.id) || (guessed(l) ? { ...effectiveGeometry(l), ...spec(l) } : effectiveGeometry(l))
  const spec = (l) => {
    const shape = shapes.get(l.id), stock = effectiveGeometry({ kind: l.kind })
    let own = l.geometry || {}
    // 旧版保存位置时会把"收纳箱"的默认尺寸一起写进去。衣柜不可能只有箱子那么大, 当没填。
    if (guessed(l) && ['w', 'h', 'd'].every((k) => +own[k] === stock[k])) own = { ...own, w: 0, h: 0, d: 0, levels: undefined }
    const g = effectiveGeometry({ kind: shape, geometry: own })
    if (shape === 'stove' && !own.h) g.h = 0.85          // 没有台面给它嵌, 就画成独立的灶
    const usual = inRoom(l) && /^(cabinet|table)$/.test(shape) && SIZE_BY_NAME.find(([re]) => re.test(l.name || ''))?.[1]
    if (usual) ['w', 'h', 'd', 'levels', 'y'].forEach((k, i) => { if (!own[k] && usual[i] && !(k === 'levels' && g.tiers)) g[k] = usual[i] })
    return { id: l.id, name: l.name, shape, w: g.w, h: g.h, d: g.d, y: +g.y || 0, levels: g.levels, ...(g.tiers && { tiers: g.tiers }), level: g.level, slot: g.slot, sized: !!(own.w && own.h && own.d) }
  }
  // 柜子后来改少了层数: 原来在更高层的算在最上面那层, 没有层了就落到柜底或者台面上
  const settle = (l) => {
    const p = byId.get(l.parent_id), level = +l.geometry?.level || 0
    if (level < 2 || !p || isRoomy(p)) return null
    const { levels, h } = of(p)
    if (level <= levels) return null
    return levels >= 2 ? { level: levels } : { level: 0, y: catalogFor(shapes.get(p.id))?.placement === 'top' ? h : 0 }
  }
  if (!loose.size && !locations.some((l) => guessed(l) || settle(l))) { cache.set(locations, locations); return locations }

  const fill = (l, s, at) => geo.set(l.id, { ...(l.geometry || {}), w: s.w, h: s.h, d: s.d, levels: s.levels, level: 0, slot: 0, rot: 0, ...at })

  function rooms(list, origin) {
    const box = { x0: Infinity, z0: Infinity, x1: -Infinity, z1: -Infinity }
    const grow = (g) => {
      for (const [px, pz] of roomPolygon(g)) {
        const [x, z] = turn(px, pz, g.rot || 0)
        box.x0 = Math.min(box.x0, g.x + x); box.x1 = Math.max(box.x1, g.x + x)
        box.z0 = Math.min(box.z0, g.z + z); box.z1 = Math.max(box.z1, g.z + z)
      }
    }
    list.filter((l) => !loose.has(l.id)).forEach((l) => grow(effectiveGeometry(l)))
    const free = list.filter((l) => loose.has(l.id))
    const auto = [], fixed = []
    for (const l of free) {
      if (l.geometry?.polygon || (l.geometry?.w && l.geometry?.d)) { fixed.push(l); continue }
      const list = kids.get(l.id) || [], need = list.reduce((s, k) => s + spec(k).w, 0)
      const usual = ROOM_AREA.find(([re]) => re.test(l.name || ''))?.[1] || 12
      auto.push({ l, id: l.id, area: Math.max(usual * Math.min(1, 0.55 + list.length * 0.1), (need / 2.6) ** 2) })      // 东西少就小一点, 不然空得慌
    }
    if (auto.length) {
      const total = auto.reduce((s, r) => s + r.area, 0), w = Math.sqrt(total * 1.35), d = total / w
      const x = box.x1 > -Infinity ? box.x1 + 0.8 : origin.x - w / 2, z = box.x1 > -Infinity ? box.z0 : origin.z - d / 2
      const snap = (v) => Math.round(v * 20) / 20
      for (const r of treemap(auto.sort((a, b) => b.area - a.area || a.id - b.id), x, z, w, d)) {
        const [x0, x1, z0, z1] = [r.x0, r.x1, r.z0, r.z1].map(snap)
        fill(r.l, { w: round(x1 - x0), h: effectiveGeometry(r.l).h, d: round(z1 - z0), levels: 0 }, { x: round((x0 + x1) / 2), y: 0, z: round((z0 + z1) / 2) })
        grow(geo.get(r.l.id))
      }
    }
    for (const l of fixed) {
      const g = effectiveGeometry(l), x = box.x1 > -Infinity ? box.x1 : origin.x - g.w / 2, z = box.x1 > -Infinity ? box.z0 : origin.z - g.d / 2
      fill(l, { w: g.w, h: g.h, d: g.d, levels: 0 }, { x: round(x + g.w / 2), y: 0, z: round(z + g.d / 2) })
      grow(geo.get(l.id))
    }
    return box
  }

  // 不属于任何房间的家具: 在房子前面排成一排。那儿已经摆着别的, 就排到它右边。
  function outside(list, box) {
    let x = box.x1 > -Infinity ? box.x0 : 0
    const z = box.x1 > -Infinity ? box.z1 + 0.9 : 0
    const there = list.filter((l) => !loose.has(l.id)).map(of).map((g) => ({ ...g, y0: 0, y1: 9 }))
    for (const l of list.filter((q) => loose.has(q.id))) {
      const s = spec(l), hit = () => there.find((g) => overlap({ x: x + s.w / 2, z: z + s.d / 2, w: s.w, d: s.d, rot: 0, y0: 0, y1: 9 }, g))
      for (let g = hit(); g; g = hit()) x = Math.max(...corners(g).map((c) => c[0])) + 0.35
      fill(l, s, { x: round(x + s.w / 2), y: s.y, z: round(z + s.d / 2) })
      x += s.w + 0.35
    }
  }

  // 已经站在这间房里的, 照画面上看到的算: 存的位置在墙外的会推回屋里, 没登记在哪间房的也可能正站在这儿。
  let seen = null
  function standing(room) {
    if (!seen) {
      const world = buildWorldMap(rows().filter((l) => inRoom(l) && (!loose.has(l.id) || geo.has(l.id))))
      shiftAll(world, intoRooms(world))
      seen = { world, facing: facingMap(world) }
    }
    const up = seen.world.get(room.id), poly = outlineOf(up)
    const here = ({ loc, x, z }) => loc.parent_id === room.id || (byId.get(loc.parent_id)?.kind !== 'room' && pointInPolygon(x, z, poly))
    return [...seen.world.values()].filter((i) => !isRoomy(i.loc) && here(i)).map((i) => {
      const e = seen.facing.get(i.loc.id) || 0, [x, z] = turn(i.x - up.x, i.z - up.z, -up.rotDeg), [w, d] = e % 180 ? [i.geo.d, i.geo.w] : [i.geo.w, i.geo.d]
      return { x, z, w, d, rot: i.rotDeg + e - up.rotDeg, y0: i.y - up.y, y1: i.y - up.y + i.geo.h, shape: shapes.get(i.loc.id) }
    })
  }

  const hosts = []
  function contents(parent) {
    const list = kids.get(parent.id) || []
    if (!list.length) return
    if (!isRoomy(parent)) { hosts.push(parent); return }          // 柜子里的等家具都有了位置再放: 得先知道柜子正面朝哪
    const todo = list.filter((l) => loose.has(l.id))
    if (todo.length) {
      const specs = todo.map(spec), spots = furnish(roomPolygon(of(parent)), specs, standing(parent))
      todo.forEach((l, i) => fill(l, specs[i], spots.get(l.id)))
    }
    list.forEach(contents)
  }
  // 从正面看着排, 再换算回数据里的坐标: 柜子自动转过 90° 的, 两边的宽和深是反的
  function inside(parent, facing) {
    const list = kids.get(parent.id) || [], todo = list.filter((l) => loose.has(l.id))
    if (todo.length) {
      const e = facing.get(parent.id) || 0, flip = (s) => (e % 180 ? { ...s, w: s.d, d: s.w } : s)
      const placed = list.filter((l) => !loose.has(l.id)).map(effectiveGeometry).map((k) => ({ ...flip(k), x: turn(k.x, k.z, -e)[0] }))
      const spots = stow(flip(of(parent)), catalogFor(shapes.get(parent.id))?.placement === 'top', todo.map(spec), placed)
      for (const l of todo) {
        const s = flip(spots.get(l.id)), [x, z] = turn(s.x, s.z, e), at = { ...s, x: round(x), z: round(z) }
        fill(l, { ...at, levels: effectiveGeometry(l).levels }, at)
      }
    }
    list.forEach((l) => inside(l, facing))
  }

  const roots = kids.get(0) || []
  const homes = roots.filter((l) => l.kind === 'home')
  let right = -Infinity
  for (const home of homes) {
    const inside = kids.get(home.id) || []
    const box = rooms(inside.filter((l) => l.kind === 'room'), { x: 0, z: 0 })
    outside(inside.filter((l) => l.kind !== 'room'), box)
    const w = box.x1 > -Infinity ? box : { x0: 0, x1: 0 }
    let at = effectiveGeometry(home)
    if (loose.has(home.id)) {
      at = { x: right > -Infinity ? round(right + 3 - w.x0) : 0, y: 0, z: 0 }
      geo.set(home.id, { ...(home.geometry || {}), ...at, w: 0, h: 0, d: 0, rot: 0 })
    }
    right = Math.max(right, at.x + w.x1)
  }
  const free = roots.filter((l) => l.kind !== 'home')
  const box = rooms(free.filter((l) => l.kind === 'room'), { x: right > -Infinity ? right + 6 : 0, z: 0 })
  outside(free.filter((l) => l.kind !== 'room'), box)

  const rows = () => locations.map((l) => {
    const g = geo.get(l.id), lower = !g && settle(l)
    if (!g && !guessed(l)) return lower ? { ...l, geometry: { ...l.geometry, ...lower } } : l
    const row = guessed(l) ? { ...l, shape: shapes.get(l.id) } : { ...l }
    if (g) return { ...row, geometry: g, auto: true }
    const { w, h, d, levels } = spec(l)
    return { ...row, geometry: { ...l.geometry, w, h, d, levels, ...lower } }
  })
  for (const home of homes) (kids.get(home.id) || []).forEach(contents)      // 房间都定了再往里摆
  free.forEach(contents)
  if (hosts.length) { const facing = facingMap(buildWorldMap(rows())); hosts.forEach((h) => inside(h, facing)) }
  const result = rows()
  cache.set(locations, result)
  return result
}

function isLayered(parent) {
  return !!parent && !isRoomy(parent) && effectiveGeometry(parent).levels >= 2
}

// 眼下由程序排的那些, 各自排在哪。用户亲手摆了一件时, 照这个把别的一起定下来。
export function arrangeUpdates(locations) {
  return resolveLayout(locations).filter((l) => l.auto).map((l) => ({ id: l.id, geometry: l.geometry }))
}

// ---------- 画到墙外的家具 ----------
export const outlineOf = (i) => roomPolygon(i.geo).map(([x, z]) => { const p = turn(x, z, i.rotDeg); return [i.x + p[0], i.z + p[1]] })
const roomsOf = (world) => [...world.values()].filter((i) => i.loc.kind === 'room').map((i) => ({ id: i.loc.id, poly: outlineOf(i) }))

// 有的柜子画得压着墙, 甚至整个在墙外面。算出推回屋里、背板贴着墙要挪多少: Map(id → [dx, dz])。
// 平面图照数据原样画, 只有 3D 用得上 —— 那里墙是实的, 不挪就只剩柜门戳在墙上。
export function intoRooms(world) {
  const rooms = roomsOf(world), out = new Map()
  for (const i of world.values()) {
    const parent = world.get(i.loc.parent_id)
    if (isRoomy(i.loc) || (parent && !isRoomy(parent.loc))) continue
    const poly = (rooms.find((r) => r.id === i.loc.parent_id) || rooms.find((r) => pointInPolygon(i.x, i.z, r.poly)))?.poly
    if (!poly) continue
    const foot = corners({ x: i.x, z: i.z, w: i.geo.w, d: i.geo.d, rot: i.rotDeg }), move = [0, 0], walls = wallsOf(poly)
    for (let pass = 0; pass < 2; pass++) walls.forEach(({ a, u, n, len }) => {
      const span = (q) => { const v = foot.map(([x, z]) => (x + move[0] - a[0]) * q[0] + (z + move[1] - a[1]) * q[1]); return [Math.min(...v), Math.max(...v)] }
      const [lo, hi] = span(u), [near, far] = span(n)
      if (Math.min(hi, len) - Math.max(lo, 0) < Math.min(0.3, (hi - lo) / 2)) return     // 不挨着这面墙
      if (near > -0.02 || far < -0.3) return                                            // 没出墙; 或者离得太远, 不关这面墙的事
      move[0] -= n[0] * near; move[1] -= n[1] * near
    })
    if (move[0] || move[1]) out.set(i.loc.id, move)
  }
  return out
}

// ---------- 家具朝哪边 ----------
// 大多数人只拖位置、不设朝向, 照 rot 画出来柜门会贴着墙开。这里看家具背靠哪面墙, 算出正面还要
// 再转多少度 (0/90/180/270)。只影响怎么画, 不改数据; 占地不变 —— 转 90° 时宽和深互换。
// 亲手转过的不再替他决定: 那一刻多转了多少记在 geometry.faced 里, 以后一直照它画。
const TOUCH = 0.15
export function facingMap(world) {
  const rooms = roomsOf(world), push = intoRooms(world)
  const kindOf = (i) => i.loc.shape || i.loc.kind
  const tables = [...world.values()].filter((i) => /^(table|desk)$/.test(kindOf(i)))
  const extra = new Map()

  function toWall(room, x, z, dx, dz) {
    let best = Infinity
    room.poly.forEach((a, i) => {
      const b = room.poly[(i + 1) % room.poly.length], ex = b[0] - a[0], ez = b[1] - a[1]
      const det = dx * -ez + ex * dz
      if (Math.abs(det) < 1e-9) return
      const t = ((a[0] - x) * -ez + ex * (a[1] - z)) / det, u = (dx * (a[1] - z) - dz * (a[0] - x)) / det
      if (t > 0 && u >= -1e-6 && u <= 1 + 1e-6) best = Math.min(best, t)
    })
    return best
  }

  function solve(id) {
    if (extra.has(id)) return extra.get(id)
    const i = world.get(id), kind = i && kindOf(i)
    if (!i || kind === 'room' || kind === 'home') return 0
    extra.set(id, 0)                                    // 防环
    const parent = world.get(i.loc.parent_id)
    if (parent && !isRoomy(parent.loc)) {               // 放在别的家具里或上面: 跟着它
      const v = solve(i.loc.parent_id)
      extra.set(id, v)
      return v
    }
    const set = i.loc.geometry?.faced
    if (Number.isFinite(set)) { extra.set(id, set); return set }
    let v = 0
    const { w, d, rot } = i.geo
    if (kind === 'chair') {
      // 椅子对着最近的桌子
      let near = null, dist = 0.9 + Math.max(w, d) / 2
      for (const t of rot % 90 ? [] : tables) {
        const [lx, lz] = turn(i.x - t.x, i.z - t.z, -t.rotDeg)
        const qx = Math.max(-t.geo.w / 2, Math.min(t.geo.w / 2, lx)), qz = Math.max(-t.geo.d / 2, Math.min(t.geo.d / 2, lz))
        const far = Math.hypot(lx - qx, lz - qz)
        if (far < dist) { dist = far; near = turn(far > 0.05 ? qx - lx : -lx, far > 0.05 ? qz - lz : -lz, t.rotDeg) }
      }
      if (near) {
        const want = facingDeg(near[0], near[1]) - i.rotDeg
        v = ((Math.round(want / 90) * 90) % 360 + 360) % 360
      }
    } else {
      const by = push.get(id) || [0, 0], x = i.x + by[0], z = i.z + by[1]
      const room = rooms.find((r) => r.id === i.loc.parent_id && pointInPolygon(x, z, r.poly)) || rooms.find((r) => pointInPolygon(x, z, r.poly))
      if (room) {
        const at = (deg) => {                           // 朝这个方向的那一面贴着墙吗
          const [dx, dz] = turn(0, 1, i.rotDeg + deg)
          return toWall(room, x, z, dx, dz) - (deg % 180 ? w : d) / 2 <= TOUCH
        }
        const wall = { 0: at(0), 90: at(90), 180: at(180), 270: at(270) }
        const long = Math.max(w, d) / Math.min(w, d)
        const lengthwise = kind === 'bed' || kind === 'toilet'
        const wideFirst = lengthwise ? d >= w : w >= d  // 正面在局部 z 方向 (不用转 90°) 是否更合理
        const order = wideFirst ? [0, 180, 90, 270] : w === d ? [0, 180, 90, 270] : [90, 270, 0, 180]
        const usable = lengthwise || long > 3 ? order.slice(0, 2) : order
        const good = usable.filter((deg) => !wall[deg] && wall[(deg + 180) % 360])
        if (good.length && !good.includes(0)) v = good[0]
        else if (!good.length && !usable.includes(0)) v = usable.find((deg) => !wall[deg]) ?? usable[0]
      }
    }
    extra.set(id, v)
    return v
  }
  for (const id of world.keys()) solve(id)
  return extra
}

// 各自挪一点, 里面的东西跟着走。by: id → [x, z]
function shiftAll(world, by) {
  for (const i of world.values()) for (let p = i, n = 0; p && n < 50; p = world.get(p.loc.parent_id), n++) {
    const d = by.get(p.loc.id)
    if (!d) continue
    i.x += d[0]; i.z += d[1]
    if (p === i) { const [dx, dz] = turn(d[0], d[1], -(world.get(i.loc.parent_id)?.rotDeg || 0)); i.off = [i.off[0] + dx, i.off[1], i.off[2] + dz] }
  }
  return world
}
// "左起第几个" 说的是站在柜子正面看。buildWorldMap 只认数据里的坐标系, 柜子自动转过身的话这里照看到的正面重排
export function seatByFront(world, facing) {
  const rows = new Map(), by = new Map()
  for (const i of world.values()) {
    const up = world.get(i.loc.parent_id), { level, slot } = i.geo
    if (!up || isRoomy(up.loc) || !facing.get(up.loc.id) || !level || !slot || up.geo.levels < 2) continue
    const key = `${up.loc.id}/${level}`
    if (!rows.has(key)) rows.set(key, [])
    rows.get(key).push(i)
  }
  for (const row of rows.values()) {
    const up = world.get(row[0].loc.parent_id), e = facing.get(up.loc.id), across = e % 180 !== 0, width = across ? up.geo.d : up.geo.w
    const cols = up.geo.tiers?.[row[0].geo.level - 1]?.cols || 1
    let used = -width / 2
    for (const i of row.sort((a, b) => a.geo.slot - b.geo.slot)) {
      const w = seenWidth(i.geo, e), [sx, sz] = turn(i.geo.x, i.geo.z, -e)
      const [x, z] = turn(cols > 1 ? xInCell(width, cols, i.geo.slot, sx, w) : used + w / 2, sz, e)
      used += w
      by.set(i.loc.id, turn(x - i.off[0], z - i.off[2], up.rotDeg))
    }
  }
  return shiftAll(world, by)
}

// 3D 里看到的样子: 画到墙外的推回屋里, 没设过朝向的背靠墙。world 是新算的一份, 不碰原数据
export function sceneWorld(locations) {
  const world = buildWorldMap(resolveLayout(locations))
  shiftAll(world, intoRooms(world))
  const facing = facingMap(world)
  return { world: seatByFront(world, facing), facing }
}
