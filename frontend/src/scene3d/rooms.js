// 房间: 实体地面 + 有厚度的墙 + 踢脚线。
//
// 用户画的房间只是一个个多边形, 彼此可能共边、留缝、甚至重叠。这里按"墙外面是不是另一个房间"
// 把每条边切成外墙和隔墙两种: 外墙往外加厚, 隔墙由两边的房间各出一半, 拼起来正好一道。
//
// 墙按单位高度建模, 高度交给 scale.y —— 挡住视线的墙要降下来, 改一个数就行, 不用重建几何。
import * as THREE from 'three'
import { Builder, lin } from './geom.js'
import { pointInPolygon } from '../composables/sceneLayout.js'

const OUTER = 0.12          // 外墙厚
const HALF = 0.035          // 两个房间紧挨着时, 隔墙每侧的半厚
const REACH = 0.36          // 隔着多宽的缝还算同一道墙
const WET = /卫|厕|浴|厨|阳台|露台|洗|淋|院|车库|bath|kitchen|balcony|garage/i

const signedArea = (p) => p.reduce((s, [x, z], i) => {
  const [x2, z2] = p[(i + 1) % p.length]
  return s + (x * z2 - x2 * z) / 2
}, 0)

// 每条边切成若干段: { a, b, n(朝外法线), u(沿边方向), from, to(相对边线的厚度范围), outer, edge }
function splitWalls(poly, others) {
  const segs = []
  poly.forEach((a, i) => {
    const b = poly[(i + 1) % poly.length]
    const L = Math.hypot(b[0] - a[0], b[1] - a[1])
    if (L < 1e-3) return
    const u = [(b[0] - a[0]) / L, (b[1] - a[1]) / L], n = [u[1], -u[0]]
    const taken = (t, e) => {
      const x = a[0] + u[0] * t + n[0] * e, z = a[1] + u[1] * t + n[1] * e
      return others.some((o) => pointInPolygon(x, z, o))
    }
    const steps = Math.max(1, Math.round(L / 0.1))
    const runs = []
    for (let k = 0; k < steps; k++) {
      const t = (k + 0.5) / steps * L
      let gap = -1
      for (let e = 0.012; e <= REACH; e += 0.04) {
        if (!taken(t, e)) continue
        let lo = Math.max(0, e - 0.04), hi = e
        for (let q = 0; q < 5; q++) { const m = (lo + hi) / 2; if (taken(t, m)) hi = m; else lo = m }
        gap = hi < 0.013 ? 0 : hi
        break
      }
      const last = runs[runs.length - 1]
      if (last && (last.gap < 0) === (gap < 0) && Math.abs(last.gap - gap) < 0.05) last.to = k + 1
      else runs.push({ gap, from: k, to: k + 1 })
    }
    // 不到 20cm 的碎段并进旁边那段, 不然墙上会出现一小截莫名其妙的台阶
    for (let k = 0; runs.length > 1 && k < runs.length;) {
      if ((runs[k].to - runs[k].from) / steps * L >= 0.2) { k++; continue }
      const into = runs[k - 1] || runs[k + 1]
      into.from = Math.min(into.from, runs[k].from); into.to = Math.max(into.to, runs[k].to)
      runs.splice(k, 1)
    }
    for (const r of runs) {
      const p = (k) => [a[0] + u[0] * L * k / steps, a[1] + u[1] * L * k / steps]
      const outer = r.gap < 0
      segs.push({
        a: p(r.from), b: p(r.to), u, n, outer, edge: i,
        from: outer ? 0 : Math.min(0, r.gap / 2 - HALF), to: outer ? OUTER : r.gap / 2,
      })
    }
  })
  return segs
}

// 相邻两段在拐角处斜接: 各自偏移后的边线求交。平行就垂直收口; 很尖的角限制伸出长度。
function corner(p, s, e, so, eo) {
  const A = [p[0] + s.n[0] * so, p[1] + s.n[1] * so]
  const cross = s.u[0] * e.u[1] - s.u[1] * e.u[0]
  if (s.edge === e.edge || Math.abs(cross) < 0.08) return null
  const B = [p[0] + e.n[0] * eo, p[1] + e.n[1] * eo]
  const t = ((B[0] - A[0]) * e.u[1] - (B[1] - A[1]) * e.u[0]) / cross
  const q = [A[0] + s.u[0] * t, A[1] + s.u[1] * t]
  const d = Math.hypot(q[0] - p[0], q[1] - p[1]), max = 2.5 * Math.max(Math.abs(so), Math.abs(eo), HALF)
  return d > max ? [p[0] + (q[0] - p[0]) * max / d, p[1] + (q[1] - p[1]) * max / d] : q
}

function footprint(segs, i, near, far) {
  const s = segs[i], prev = segs[(i - 1 + segs.length) % segs.length], next = segs[(i + 1) % segs.length]
  const off = (p, k) => [p[0] + s.n[0] * k, p[1] + s.n[1] * k]
  // 外墙一直砌到两间房的分界线上。只砌到隔墙表面的话, 隔墙降下来以后墙上会留一道竖槽。
  const beside = (t) => (s.outer && !t.outer ? 0 : near(t))
  return [
    corner(s.a, prev, s, beside(prev), near(s)) || off(s.a, near(s)),
    corner(s.b, s, next, near(s), beside(next)) || off(s.b, near(s)),
    corner(s.b, s, next, far(s), far(next)) || off(s.b, far(s)),
    corner(s.a, prev, s, far(prev), far(s)) || off(s.a, far(s)),
  ]
}

// 四边形底面拉起来的柱体。q 按 [内a, 内b, 外b, 外a] 排。rows = [[高度, 遮蔽], …]
function prism(b, mat, q, rows, side, top) {
  const s = b.set(mat), c = lin(side), t = lin(top)
  for (let i = 0; i < 4; i++) {
    const p = q[i], r = q[(i + 1) % 4], dx = r[0] - p[0], dz = r[1] - p[1], l = Math.hypot(dx, dz)
    if (l < 1e-4) continue
    const nx = -dz / l, nz = dx / l
    const base = s.p.length / 3
    for (const [y, a] of rows) {
      b.occlusion = a
      b.vert(s, p[0], y, p[1], nx, 0, nz, 0, y, c)
      b.vert(s, r[0], y, r[1], nx, 0, nz, l, y, c)
    }
    for (let k = 0; k < rows.length - 1; k++) {
      const o = base + k * 2
      s.i.push(o, o + 1, o + 2, o + 2, o + 1, o + 3)
    }
  }
  b.occlusion = 1
  const y = rows[rows.length - 1][0]
  const o = q.map(([x, z]) => b.vert(s, x, y, z, 0, 1, 0, x, z, t))
  s.i.push(o[0], o[1], o[2], o[0], o[2], o[3])
}

// room: { name, poly(世界坐标), toLocal, tint, order }; others: 其他房间的世界坐标多边形
export function buildRoom(room, others) {
  let poly = room.poly
  if (signedArea(poly) < 0) poly = [...poly].reverse()
  const local = (q) => q.map(room.toLocal)

  const floor = new Builder()
  const mat = WET.test(room.name) ? 'tile' : 'floor'
  const pts = local(poly)
  const xs = pts.map((p) => p[0]), zs = pts.map((p) => p[1])
  const along = Math.max(...xs) - Math.min(...xs) >= Math.max(...zs) - Math.min(...zs)    // 地板顺着房间长边铺
  const k = mat === 'tile' ? 1 / 1.2 : 1 / 1.7
  const s = floor.set(mat)
  // 重叠的房间错开一点点高度, 地面才不会闪
  const ids = pts.map(([x, z]) => floor.vert(s, x, room.order * 0.0015, z, 0, 1, 0, (along ? x : z) * k, (along ? z : x) * k, [1, 1, 1]))
  for (const tri of THREE.ShapeUtils.triangulateShape(pts.map(([x, z]) => new THREE.Vector2(x, z)), [])) {
    const [a, b, c] = tri.map((i) => ids[i])
    s.i.push(...(signedArea(tri.map((i) => pts[i])) > 0 ? [a, c, b] : [a, b, c]))      // 一律朝上
  }

  const segs = splitWalls(poly, others)
  const paint = room.tint || '#f1ece3'
  const trim = new Builder()
  const walls = segs.map((seg, i) => {
    const b = new Builder()
    prism(b, 'wall', local(footprint(segs, i, (w) => w.from, (w) => w.to)), [[0, 0.5], [0.05, 0.75], [0.2, 0.95], [1, 1]], paint, '#d9d2c6')
    prism(trim, 'paint', local(footprint(segs, i, (w) => w.from - 0.012, (w) => w.from + 0.001)), [[0, 0.6], [0.07, 0.9]], '#f4f1ea', '#f4f1ea')
    return { parts: b.build(), n: seg.n, p: [(seg.a[0] + seg.b[0]) / 2, (seg.a[1] + seg.b[1]) / 2], ends: [seg.a, seg.b], outer: seg.outer }
  })
  return { floor: floor.build(), trim: trim.build(), walls }
}
