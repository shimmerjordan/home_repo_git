// 程序化建模的小工具。
//
// Builder 收集"材质名 → 顶点", 一件家具画完再一次性合成几块 BufferGeometry。
// 所有尺寸都是米, 坐标用最小角/最大角, 不用中心 —— 量家具时就是这么量的。
//
// 真实感一半来自这里: 边角都有倒角 (现实里没有绝对锋利的边, 倒角才接得住高光)、
// 木纹顺着板材的长边走、柜内和桌下按遮蔽压暗。
import * as THREE from 'three'

// 贴图每米铺几次。
const DENSITY = { wood: 1, fabric: 2.2, stone: 0.9, floor: 1 / 1.7, tile: 1 / 1.2 }

const scratch = new THREE.Color()
const linear = new Map()
export function lin(css) {
  let v = linear.get(css)
  if (!v) { scratch.set(css); linear.set(css, v = [scratch.r, scratch.g, scratch.b]) }
  return v
}

// 0..1 的确定性伪随机。同一件家具每次重建都长得一样, 不会一刷新就换一副木纹。
export function hash(n) {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453
  return s - Math.floor(s)
}

// ---- 倒角盒的拓扑 (模块加载时算一次) ----
// 8 个角各 3 个顶点, 分属三个面、法线就是面的朝向; 倒角带共用这些顶点, 法线一插值就像圆边。
const BOX_VERTS = []   // [sx, sy, sz, 面所在的轴]
const BOX_INDEX = []
{
  const at = (s, axis) => ((s[0] > 0 ? 4 : 0) + (s[1] > 0 ? 2 : 0) + (s[2] > 0 ? 1 : 0)) * 3 + axis
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
    for (let a = 0; a < 3; a++) BOX_VERTS.push([sx, sy, sz, a])
  }
  const pos = BOX_VERTS.map(([x, y, z, a]) => [x, y, z].map((s, i) => (i === a ? s : s * 0.8)))
  const tri = (a, b, c) => {
    const [p, q, r] = [pos[a], pos[b], pos[c]]
    const u = q.map((v, i) => v - p[i]), v = r.map((w, i) => w - p[i])
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
    const out = n.reduce((s, k, i) => s + k * (p[i] + q[i] + r[i]), 0) > 0
    BOX_INDEX.push(a, ...(out ? [b, c] : [c, b]))
  }
  const quad = (a, b, c, d) => { tri(a, b, c); tri(a, c, d) }
  for (let a = 0; a < 3; a++) {
    const b = (a + 1) % 3, c = (a + 2) % 3
    const sign = (sa, sb, sc) => { const s = [0, 0, 0]; s[a] = sa; s[b] = sb; s[c] = sc; return s }
    for (const s of [-1, 1]) quad(...[[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([p, q]) => at(sign(s, p, q), a)))
    for (const p of [-1, 1]) for (const q of [-1, 1]) {
      quad(at(sign(-1, p, q), b), at(sign(1, p, q), b), at(sign(1, p, q), c), at(sign(-1, p, q), c))
    }
  }
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
    tri(...[0, 1, 2].map((a) => at([sx, sy, sz], a)))
  }
}

// 圆角矩形的一圈点 (逆时针, 从 +y 往下看), 每个角 n+1 个点。
export function roundRect(w, d, r, n = 4, cx = 0, cz = 0) {
  r = Math.max(1e-4, Math.min(r, w / 2 - 1e-4, d / 2 - 1e-4))
  const pts = []
  for (const [sx, sz, a0] of [[1, 1, 0], [-1, 1, 90], [-1, -1, 180], [1, -1, 270]]) {
    for (let i = 0; i <= n; i++) {
      const a = (a0 + 90 * i / n) * Math.PI / 180
      pts.push([cx + sx * (w / 2 - r) + Math.cos(a) * r, cz + sz * (d / 2 - r) + Math.sin(a) * r])
    }
  }
  return pts
}

export function ellipse(rx, rz, n = 28, cx = 0, cz = 0) {
  return Array.from({ length: n }, (_, i) => {
    const a = i / n * Math.PI * 2
    return [cx + Math.cos(a) * rx, cz + Math.sin(a) * rz]
  })
}

// 平滑曲线上的点, 给管子和枝条用。
export function curve(points, n = 12) {
  return new THREE.CatmullRomCurve3(points.map((p) => new THREE.Vector3(...p))).getPoints(n).map((v) => [v.x, v.y, v.z])
}

const V = (x, y, z) => new THREE.Vector3(x, y, z)

export class Builder {
  // pieces: 画到第几块料, 决定木纹从贴图的哪里截。门单独成一个 Builder 时把计数器传过去,
  // 开门前后木纹才不会跳。
  constructor(pieces = { n: 0 }) {
    this.sets = new Map()
    this.matrix = new THREE.Matrix4()
    this.occlusion = 1
    this.pieces = pieces
  }

  set(mat) {
    let s = this.sets.get(mat)
    if (!s) this.sets.set(mat, s = { p: [], n: [], u: [], c: [], i: [] })
    return s
  }

  // 在局部坐标里画。rot 是绕 y 的弧度, 或 [rx, ry, rz]; k 是整体缩放。
  at(x, y, z, rot, fn, k = 1) {
    const prev = this.matrix
    const e = Array.isArray(rot) ? new THREE.Euler(rot[0], rot[1], rot[2], 'YXZ') : new THREE.Euler(0, rot || 0, 0)
    this.matrix = prev.clone().multiply(new THREE.Matrix4().makeRotationFromEuler(e).setPosition(x, y, z).scale(V(k, k, k)))
    fn()
    this.matrix = prev
    return this
  }

  // 这段里画的东西处在多暗的地方。值 0..1, 或 (x,y,z,nx,ny,nz) => 值 (坐标是家具自己的)。
  ao(value, fn) {
    const prev = this.occlusion
    this.occlusion = value
    fn()
    this.occlusion = prev
    return this
  }

  vert(s, x, y, z, nx, ny, nz, u, v, c) {
    const e = this.matrix.elements
    const px = e[0] * x + e[4] * y + e[8] * z + e[12]
    const py = e[1] * x + e[5] * y + e[9] * z + e[13]
    const pz = e[2] * x + e[6] * y + e[10] * z + e[14]
    const qx = e[0] * nx + e[4] * ny + e[8] * nz
    const qy = e[1] * nx + e[5] * ny + e[9] * nz
    const qz = e[2] * nx + e[6] * ny + e[10] * nz
    const a = typeof this.occlusion === 'function' ? this.occlusion(px, py, pz, qx, qy, qz) : this.occlusion
    s.p.push(px, py, pz)
    s.n.push(qx, qy, qz)
    s.u.push(u, v)
    s.c.push(c[0], c[1], c[2], a)
    return s.p.length / 3 - 1
  }

  // 倒角盒。r 是倒角半径; grain 是木纹走向 (0/1/2 = x/y/z), 不给就顺最长的边。
  box(mat, color, x0, y0, z0, x1, y1, z1, { r = 0.003, grain } = {}) {
    const s = this.set(mat), c = lin(color), base = s.p.length / 3
    const mid = [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2]
    const half = [Math.abs(x1 - x0) / 2, Math.abs(y1 - y0) / 2, Math.abs(z1 - z0) / 2]
    r = Math.min(r, half[0] * 0.8, half[1] * 0.8, half[2] * 0.8)
    const long = grain ?? half.indexOf(Math.max(...half))
    const k = DENSITY[mat] || 1
    const id = ++this.pieces.n, ou = hash(id) * 7, ov = hash(id + 0.5) * 7
    for (const v of BOX_VERTS) {
      const a = v[3]
      const p = [0, 1, 2].map((i) => mid[i] + v[i] * (i === a ? half[i] : half[i] - r))
      const n = [0, 0, 0]; n[a] = v[a]
      let u = long
      if (u === a) u = half[(a + 1) % 3] > half[(a + 2) % 3] ? (a + 1) % 3 : (a + 2) % 3
      const w = 3 - a - u
      this.vert(s, p[0], p[1], p[2], n[0], n[1], n[2], (p[u] - mid[u]) * k + ou, (p[w] - mid[w]) * k + ov, c)
    }
    for (const i of BOX_INDEX) s.i.push(base + i)
    return this
  }

  // 两点之间的圆杆 (可以上下不一样粗)。
  rod(mat, color, a, b, r0, r1 = r0, { seg = 12, caps = true } = {}) {
    const s = this.set(mat), c = lin(color), k = DENSITY[mat] || 1
    const p = V(...a), q = V(...b), dir = q.clone().sub(p), len = dir.length()
    if (len < 1e-6) return this
    dir.divideScalar(len)
    const side = (Math.abs(dir.y) < 0.9 ? V(0, 1, 0) : V(1, 0, 0)).cross(dir).normalize()
    const up = dir.clone().cross(side)
    const slope = (r0 - r1) / len, ou = hash(++this.pieces.n) * 7
    const base = s.p.length / 3
    for (let i = 0; i <= seg; i++) {
      const t = i / seg * Math.PI * 2, cs = Math.cos(t), sn = Math.sin(t)
      const r = V(0, 0, 0).addScaledVector(side, cs).addScaledVector(up, sn)
      const n = r.clone().addScaledVector(dir, slope).normalize()
      const v = i / seg * Math.PI * 2 * Math.max(r0, r1) * k
      this.vert(s, p.x + r.x * r0, p.y + r.y * r0, p.z + r.z * r0, n.x, n.y, n.z, ou, v, c)
      this.vert(s, q.x + r.x * r1, q.y + r.y * r1, q.z + r.z * r1, n.x, n.y, n.z, ou + len * k, v, c)
    }
    for (let i = 0; i < seg; i++) {
      const o = base + i * 2
      s.i.push(o, o + 2, o + 1, o + 1, o + 2, o + 3)
    }
    if (caps) {
      for (const [o, r, sgn] of [[p, r0, -1], [q, r1, 1]]) {
        if (r < 1e-4) continue
        const n = dir.clone().multiplyScalar(sgn)
        const m = this.vert(s, o.x, o.y, o.z, n.x, n.y, n.z, ou, ou, c)
        for (let i = 0; i < seg; i++) {
          const t = i / seg * Math.PI * 2, cs = Math.cos(t) * r, sn = Math.sin(t) * r
          this.vert(s, o.x + side.x * cs + up.x * sn, o.y + side.y * cs + up.y * sn, o.z + side.z * cs + up.z * sn,
            n.x, n.y, n.z, ou + cs * k, ou + sn * k, c)
        }
        for (let i = 0; i < seg; i++) {
          const g = m + 1 + i, h = m + 1 + (i + 1) % seg
          if (sgn > 0) s.i.push(m, g, h); else s.i.push(m, h, g)
        }
      }
    }
    return this
  }

  cyl(mat, color, x, y0, y1, z, r0, r1 = r0, opt) {
    return this.rod(mat, color, [x, y0, z], [x, y1, z], r0, r1, opt)
  }

  // 车削: profile = [[半径, 高度], …], 从下往上、从外往里。折角大于 crease 的地方保持硬边。
  lathe(mat, color, profile, { x = 0, y = 0, z = 0, seg = 28, crease = 0.75 } = {}) {
    const s = this.set(mat), c = lin(color), k = DENSITY[mat] || 1
    const nor = []
    for (let i = 1; i < profile.length; i++) {
      const dr = profile[i][0] - profile[i - 1][0], dy = profile[i][1] - profile[i - 1][1]
      const l = Math.hypot(dr, dy) || 1
      nor.push([dy / l, -dr / l])
    }
    const rows = []       // [r, y, nr, ny, 沿轮廓的长度]
    let run = 0
    for (let i = 0; i < profile.length; i++) {
      const [r, h] = profile[i]
      if (i) run += Math.hypot(r - profile[i - 1][0], h - profile[i - 1][1])
      const a = nor[i - 1], b = nor[i]
      if (a && b && a[0] * b[0] + a[1] * b[1] > crease) {
        const l = Math.hypot(a[0] + b[0], a[1] + b[1])
        rows.push([r, h, (a[0] + b[0]) / l, (a[1] + b[1]) / l, run, false])
      } else {
        if (a) rows.push([r, h, a[0], a[1], run, false])
        if (b) rows.push([r, h, b[0], b[1], run, true])
      }
    }
    const base = s.p.length / 3
    for (const [r, h, nr, ny, l] of rows) {
      const flat = mat === 'wood' && Math.abs(ny) > 0.7        // 圆桌面是整块板裁出来的, 木纹是直的, 不会绕圈
      for (let i = 0; i <= seg; i++) {
        const t = i / seg * Math.PI * 2, cs = Math.cos(t), sn = Math.sin(t)
        const u = flat ? cs * r : i / seg * 6.28 * Math.max(r, 0.02), v = flat ? sn * r : l
        this.vert(s, x + cs * r, y + h, z + sn * r, cs * nr, ny, sn * nr, u * k, v * k, c)
      }
    }
    for (let j = 1; j < rows.length; j++) {
      if (rows[j][5] && rows[j][4] === rows[j - 1][4]) continue     // 硬边处的重复行, 中间没有面
      for (let i = 0; i < seg; i++) {
        const o = base + (j - 1) * (seg + 1) + i, q = o + seg + 1
        s.i.push(o, q, o + 1, o + 1, q, q + 1)
      }
    }
    return this
  }

  // 沿折线走的管子。
  tube(mat, color, path, r, { seg = 8, closed = false } = {}) {
    const s = this.set(mat), c = lin(color), k = DENSITY[mat] || 1
    const pts = path.map((p) => V(...p)), n = pts.length
    const tan = pts.map((_, i) => {
      const a = closed ? pts[(i - 1 + n) % n] : pts[Math.max(0, i - 1)]
      const b = closed ? pts[(i + 1) % n] : pts[Math.min(n - 1, i + 1)]
      return b.clone().sub(a).normalize()
    })
    let side = (Math.abs(tan[0].y) < 0.9 ? V(0, 1, 0) : V(1, 0, 0)).cross(tan[0]).normalize()
    const base = s.p.length / 3
    let run = 0
    for (let i = 0; i < n; i++) {
      side = side.addScaledVector(tan[i], -side.dot(tan[i])).normalize()
      const up = tan[i].clone().cross(side)
      if (i) run += pts[i].distanceTo(pts[i - 1])
      const rr = typeof r === 'function' ? r(i / (n - 1)) : r
      for (let j = 0; j <= seg; j++) {
        const t = j / seg * Math.PI * 2, cs = Math.cos(t), sn = Math.sin(t)
        const x = side.x * cs + up.x * sn, y = side.y * cs + up.y * sn, z = side.z * cs + up.z * sn
        this.vert(s, pts[i].x + x * rr, pts[i].y + y * rr, pts[i].z + z * rr, x, y, z, run * k, j / seg * 6.28 * rr * k, c)
      }
    }
    const rows = closed ? n : n - 1
    for (let i = 0; i < rows; i++) {
      for (let j = 0; j < seg; j++) {
        const o = base + i * (seg + 1) + j, q = base + ((i + 1) % n) * (seg + 1) + j
        s.i.push(o, o + 1, q, q, o + 1, q + 1)
      }
    }
    return this
  }

  // 一圈圈截面连成的曲面。rings[i] = [[x,y,z], …], 每圈点数相同、绕向一致 (从 +y 看逆时针, 圈从下往上)。
  // 法线按面积加权求平均, 长直边上不会因为和小圆角相邻而发虚。
  loft(mat, color, rings, { capTop = false, capBottom = false, flip = false } = {}) {
    const s = this.set(mat), c = lin(color), k = DENSITY[mat] || 1
    const m = rings[0].length, n = rings.length
    const nor = rings.map((r) => r.map(() => [0, 0, 0]))
    const faces = []
    const add = (ids) => {
      const [a, b, d] = ids.map(([i, j]) => rings[i][j])
      const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [d[0] - a[0], d[1] - a[1], d[2] - a[2]]
      const x = u[1] * v[2] - u[2] * v[1], y = u[2] * v[0] - u[0] * v[2], z = u[0] * v[1] - u[1] * v[0]
      for (const [i, j] of ids) { nor[i][j][0] += x; nor[i][j][1] += y; nor[i][j][2] += z }
      faces.push(ids)
    }
    for (let i = 0; i < n - 1; i++) {
      for (let j = 0; j < m; j++) {
        const q = (j + 1) % m
        const [a, b, d, e] = [[i, j], [i, q], [i + 1, q], [i + 1, j]]
        if (flip) { add([a, b, d]); add([a, d, e]) } else { add([a, d, b]); add([a, e, d]) }
      }
    }
    const base = s.p.length / 3
    const ou = hash(++this.pieces.n) * 7
    for (let i = 0; i < n; i++) {
      let run = 0
      for (let j = 0; j < m; j++) {
        const p = rings[i][j], q = nor[i][j], l = Math.hypot(...q) || 1
        if (j) run += Math.hypot(p[0] - rings[i][j - 1][0], p[1] - rings[i][j - 1][1], p[2] - rings[i][j - 1][2])
        // 朝上的面按水平投影贴图, 侧面按周长贴 —— 坐垫顶面的布纹才不会拉成放射状。
        const flat = Math.abs(q[1] / l) > 0.6
        this.vert(s, p[0], p[1], p[2], q[0] / l, q[1] / l, q[2] / l,
          (flat ? p[0] : run) * k + ou, (flat ? p[2] : p[1]) * k + ou, c)
      }
    }
    for (const f of faces) for (const [i, j] of f) s.i.push(base + i * m + j)
    for (const [on, i, sgn] of [[capBottom, 0, -1], [capTop, n - 1, 1]]) {
      if (!on) continue
      const ring = rings[i]
      const mid = [0, 1, 2].map((a) => ring.reduce((t, p) => t + p[a], 0) / m)
      const ny = flip ? -sgn : sgn
      const o = this.vert(s, mid[0], mid[1], mid[2], 0, ny, 0, mid[0] * k, mid[2] * k, c)
      for (const p of ring) this.vert(s, p[0], p[1], p[2], 0, ny, 0, p[0] * k, p[2] * k, c)
      for (let j = 0; j < m; j++) {
        const g = o + 1 + j, h = o + 1 + (j + 1) % m
        if (ny > 0) s.i.push(o, h, g); else s.i.push(o, g, h)
      }
    }
    return this
  }

  // 软包: 四周圆角、顶面微微鼓起。坐垫、床垫、靠垫都是它。
  cushion(mat, color, x0, y0, z0, x1, y1, z1, { r = 0.05, corner = 0.05, bulge = 0.02, n = 4 } = {}) {
    const w = x1 - x0, h = y1 - y0, d = z1 - z0, cx = (x0 + x1) / 2, cz = (z0 + z1) / 2
    r = Math.min(r, h / 2 - 1e-3, w / 2 - 1e-3, d / 2 - 1e-3)
    const ring = (inset, y, lift = 0) => roundRect(w - inset * 2, d - inset * 2, Math.max(corner, r) - Math.min(inset, corner * 0.7), 4, cx, cz)
      .map(([x, z]) => {
        const u = (x - cx) / (w / 2), v = (z - cz) / (d / 2)
        return [x, y + lift * (1 - u * u) * (1 - v * v), z]
      })
    const rings = []
    for (let i = 0; i <= n; i++) {
      const a = i / n * Math.PI / 2
      rings.push(ring(r * (1 - Math.sin(a)), y0 + r * (1 - Math.cos(a))))
    }
    for (let i = 0; i <= n; i++) {
      const a = i / n * Math.PI / 2
      rings.push(ring(r * (1 - Math.cos(a)), y1 - r * (1 - Math.sin(a)), bulge * Math.sin(a)))
    }
    const short = Math.min(w, d) / 2
    for (const t of [0.75, 0.5, 0.25, 0.04]) rings.push(ring(short - (short - r) * t, y1, bulge))
    return this.loft(mat, color, rings, { capTop: true, capBottom: true })
  }

  // 枕头/抱枕: 中间鼓、四边收薄、四角略尖。平放在 y=0 上。
  pillow(mat, color, w, d, h, { n = 14, rim = 0.5 } = {}) {
    const s = this.set(mat), c = lin(color), k = DENSITY[mat] || 1
    const f = (t) => Math.pow(Math.max(0, 1 - Math.pow(Math.abs(t), 3.2)), 0.62)
    const pt = (i, j, sgn) => {
      const u = i / n * 2 - 1, v = j / n * 2 - 1
      const pull = 1 - 0.07 * (1 - Math.abs(u) ** 2) * v * v, pull2 = 1 - 0.07 * (1 - Math.abs(v) ** 2) * u * u
      return [u * w / 2 * pull2, h * rim + h * (sgn > 0 ? 1 - rim : -rim) * f(u) * f(v), v * d / 2 * pull]
    }
    for (const sgn of [-1, 1]) {
      const base = s.p.length / 3
      for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) {
        const p = pt(i, j, sgn), e = 0.5
        const a = pt(i + e, j, sgn), b = pt(i - e, j, sgn), q = pt(i, j + e, sgn), t = pt(i, j - e, sgn)
        const ux = a[0] - b[0], uy = a[1] - b[1], uz = a[2] - b[2], vx = q[0] - t[0], vy = q[1] - t[1], vz = q[2] - t[2]
        let nx = vy * uz - vz * uy, ny = vz * ux - vx * uz, nz = vx * uy - vy * ux
        const l = Math.hypot(nx, ny, nz) * sgn || 1
        nx /= l; ny /= l; nz /= l
        this.vert(s, p[0], p[1], p[2], nx, ny, nz, p[0] * k + 0.3, p[2] * k, c)
      }
      for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
        const o = base + i * (n + 1) + j, q = o + n + 1
        if (sgn > 0) s.i.push(o, o + 1, q, q, o + 1, q + 1); else s.i.push(o, q, o + 1, q, q + 1, o + 1)
      }
    }
    return this
  }

  // 任意高度场: fn(u, v) → [x, y, z], u/v ∈ 0..1。被子、搭着的布用它。
  sheet(mat, color, fn, nu, nv, { flip = false } = {}) {
    const s = this.set(mat), c = lin(color), k = DENSITY[mat] || 1, base = s.p.length / 3, e = 1e-3
    const g = flip ? -1 : 1
    for (let i = 0; i <= nu; i++) for (let j = 0; j <= nv; j++) {
      const u = i / nu, v = j / nv, p = fn(u, v)
      const a = fn(u + e, v), b = fn(u - e, v), q = fn(u, v + e), t = fn(u, v - e)
      const ux = a[0] - b[0], uy = a[1] - b[1], uz = a[2] - b[2], vx = q[0] - t[0], vy = q[1] - t[1], vz = q[2] - t[2]
      const nx = vy * uz - vz * uy, ny = vz * ux - vx * uz, nz = vx * uy - vy * ux
      const l = (Math.hypot(nx, ny, nz) || 1) * g
      this.vert(s, p[0], p[1], p[2], nx / l, ny / l, nz / l, p[0] * k, (p[2] - p[1]) * k, c)
    }
    for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) {
      const o = base + i * (nv + 1) + j, q = o + nv + 1
      if (g > 0) s.i.push(o, o + 1, q, q, o + 1, q + 1); else s.i.push(o, q, o + 1, q, q + 1, o + 1)
    }
    return this
  }

  // 一片叶子: 从根部伸出去, 越往外越下垂, 中脉略凹。len/width 米, lift 起始仰角, droop 弯下去多少弧度。
  leaf(color, len, width, lift, droop, { n = 6, notch = 0 } = {}) {
    const s = this.set('leaf'), c = lin(color), base = s.p.length / 3
    let x = 0, y = 0
    for (let i = 0; i <= n; i++) {
      const t = i / n, a = lift - droop * t
      if (i) { x += Math.cos(a) * len / n; y += Math.sin(a) * len / n }
      let half = width / 2 * Math.pow(Math.sin(Math.PI * Math.min(1, 0.06 + t * 0.94)), 0.75)
      if (notch && i % 2) half *= 1 - notch
      const shade = 0.8 + 0.35 * t
      const cc = [c[0] * shade, c[1] * shade, c[2] * shade]
      for (const e of [-1, 0, 1]) {
        const nl = V(-Math.sin(a), Math.cos(a), -e * 0.35).normalize()
        this.vert(s, x, y + Math.abs(e) * half * 0.22, e * half, nl.x, nl.y, nl.z, t, e, cc)
      }
    }
    for (let i = 0; i < n; i++) for (const j of [0, 1]) {
      const o = base + i * 3 + j
      s.i.push(o, o + 1, o + 3, o + 3, o + 1, o + 4)
    }
    return this
  }

  // 朝 +z 的贴面 (标签、屏幕、书脊)。rect 是图集里的 [u0, v0, u1, v1]。
  decal(rect, x0, y0, x1, y1, z, color = '#ffffff') {
    const s = this.set('print'), c = lin(color)
    const o = this.vert(s, x0, y0, z, 0, 0, 1, rect[0], rect[1], c)
    this.vert(s, x1, y0, z, 0, 0, 1, rect[2], rect[1], c)
    this.vert(s, x1, y1, z, 0, 0, 1, rect[2], rect[3], c)
    this.vert(s, x0, y1, z, 0, 0, 1, rect[0], rect[3], c)
    s.i.push(o, o + 1, o + 2, o, o + 2, o + 3)
    return this
  }

  // 包在圆柱上的贴面 (瓶身标签), 正对 +z, 左右各转 half 弧度。
  wrap(rect, r, y0, y1, half = 1, color = '#ffffff', seg = 8) {
    const s = this.set('print'), c = lin(color), base = s.p.length / 3
    for (let i = 0; i <= seg; i++) {
      const t = i / seg, a = -half + 2 * half * t, x = Math.sin(a), z = Math.cos(a)
      const u = rect[0] + (rect[2] - rect[0]) * t
      this.vert(s, x * r, y0, z * r, x, 0, z, u, rect[1], c)
      this.vert(s, x * r, y1, z * r, x, 0, z, u, rect[3], c)
    }
    for (let i = 0; i < seg; i++) {
      const o = base + i * 2
      s.i.push(o, o + 2, o + 1, o + 1, o + 2, o + 3)
    }
    return this
  }

  build() {
    const out = new Map()
    for (const [mat, s] of this.sets) {
      if (!s.i.length) continue
      const g = new THREE.BufferGeometry()
      g.setAttribute('position', new THREE.Float32BufferAttribute(s.p, 3))
      g.setAttribute('normal', new THREE.Float32BufferAttribute(s.n, 3))
      g.setAttribute('uv', new THREE.Float32BufferAttribute(s.u, 2))
      g.setAttribute('color', new THREE.Float32BufferAttribute(s.c, 4))
      g.setIndex(s.i)
      out.set(mat, g)
    }
    return out
  }
}
