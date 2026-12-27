// 用 CPU 画 3D, 一点都不碰显卡。省电画质走这条路, 为什么要这样见 lite.js 开头。
//
// 画一遍分三步:
//   摊平  东西变动时才做: 所有零件换算到世界坐标, 每个顶点朝不朝太阳、多暗先算好
//   填格  每个像素只记两件事: 离镜头多近、看到的是哪个三角形。只有比较和赋值, 被挡住的白画了也不心疼
//   上色  每个像素只算一次: 从那个三角形插值出花纹和受光, 再查太阳照不照得到
//
// 镜头在动时画一遍就交差 (太阳 + 半球光)。停下来以后像 pipeline.js 那样一遍遍累积: 每遍换一个太阳位置、一个
// 天空方向, 画面错开不到一个像素, 平均下来影子是软的、墙角是暗的、边是光滑的。
//
// 循环一律拆小: 像素一行调用一次, 顶点和三角形一件调用一次, 不要写成一口气跑几十万遍的大循环。WebKit 的 JIT 会卡在
// 换档的半路上, 每转一圈都去问一次"编好了没", 慢十倍, 而且再也好不了 (iPadOS 17 同一代的 WebKit 17.4 里抓到的)。
//
// 没有依赖, 不碰 DOM: 工作线程里跑 (lite.worker.js), 单测直接在 node 里跑。

const NEAR = 0.05
const SPARE = 2048               // 穿过镜头平面的三角形要剪开, 剪出来的放在末尾, 给它们留的位置
const SUN_MAP = 1024, SKY_MAP = 512
const VERT = 6, LOOK = 8         // 一个顶点占几格: 位置和法线; 受光、花纹、阴影图坐标 (累积时每遍换的那份光也占这么多)

// 材质。per: 每米多少个花纹像素 (远处该用多小的花纹); k: 颜色系数 —— 都和 materials.js、geom.js 对得上。
const N = 1 / 0.62
export const MATERIALS = {
  wood: { tex: 'wood', per: 512, k: [N, N, N] },
  fabric: { tex: 'fabric', per: 256 * 2.2, k: [N, N, N] },
  stone: { tex: 'marble', per: 256 * 0.9, k: [N, N, N] },
  floor: { tex: 'floor', per: 512 / 1.7, k: [1.16, 1.21, 1.31] },
  tile: { tex: 'tile', per: 512 / 1.2, k: [1, 1, 1] },
  print: { tex: 'print', per: 1300, k: [1, 1, 1] },
  paint: {}, satin: {}, matte: {}, gloss: {}, metal: {}, chrome: {}, wall: {},
  leaf: { both: true },
  ground: {},
  glass: { alpha: 0.16 }, ghost: { edge: 0.26 }, ajar: { edge: 0.07 },      // 透得过去的
}
const NAMES = Object.keys(MATERIALS), LEAF = NAMES.indexOf('leaf'), GROUND = NAMES.indexOf('ground')

// sRGB ↔ 线性, 查表
const LINEAR = Float32Array.from({ length: 256 }, (_, i) => { const c = i / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 })
const STEPS = 4095
const DISPLAY = Uint8Array.from({ length: STEPS + 1 }, (_, i) => { const c = i / STEPS; return Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055)) })

// 每个像素各取各的随机数 (不然影子会一道道的), 每遍换下一个; 同一个像素连着取的点在圆盘里铺得均匀。
// 挨着的像素要取得尽量不一样, 眼睛一抹就平了 (Jimenez 的 interleaved gradient noise)
const GRAIN = new Uint8Array(4096), DISC = new Float32Array(512)
{
  for (let i = 0; i < 4096; i++) GRAIN[i] = 256 * ((52.9829189 * ((0.06711056 * (i & 63) + 0.00583715 * (i >> 6)) % 1)) % 1)
  for (let i = 0; i < 256; i++) {
    const a = (i * 0.7548776662466927) % 1 * 2 * Math.PI, r = Math.sqrt((i * 0.5698402909980532) % 1)
    DISC[i * 2] = Math.cos(a) * r; DISC[i * 2 + 1] = Math.sin(a) * r
  }
}

// 低差异序列: 前 n 个点总是铺得均匀, 随时停下来都不会偏向一边。
const R4 = [0.8566748838545029, 0.733891856627126, 0.6287067210378087, 0.5385972572236101]
const seq = (i, k) => (0.5 + (i + 1) * R4[k]) % 1

const cross = ([a, b, c], [d, e, f]) => [b * f - c * e, c * d - a * f, a * e - b * d]
const unit = (v) => { const l = Math.hypot(...v); return v.map((x) => x / l) }

// light: { dir, sun, up, down, sky, fillUp, fillDown, size, low, back }, 见 lite.js。颜色都是线性的、已经乘好强度。
export function createRaster(light) {
  let P = new Float32Array(0), A = P, Q = P, K = P                    // 顶点: 世界坐标和法线、样子、屏幕上的位置、天光
  let I = new Uint32Array(0), C = P, M = new Uint8Array(0)             // 三角形: 三个顶点、颜色、材质
  let nv = 0, nt = 0, ev = 0, et = 0                                  // 场景里有多少; 加上这一遍剪出来的有多少
  let parts = [], order = [], center = [0, 0, 0], radius = 8, late = true      // late: 东西挪过了, 太阳的影子还是旧的
  let W = 0, H = 0, D = P, S = I, rgb = P                             // 画面: 1/深度、三角形编号 + 1、线性颜色
  const sunMap = lamp(SUN_MAP), softMap = lamp(SUN_MAP), skyMap = lamp(SKY_MAP)
  const textures = new Map()

  function lamp(size) { return { size, map: null, x: [1, 0, 0], y: [0, 0, 1], z: [0, 1, 0], k: 1, ox: 0, oy: 0, bias: 0 } }

  // ---------- 花纹 ----------
  // 每一级缩一半, 远处用小的, 不然满地噪点。data 是 RGBA; v 朝上, 图的第一行在最上面。
  function setTexture(name, { width, height, data }) {
    const levels = []
    let px = new Uint32Array(data.buffer, data.byteOffset, width * height), w = width, h = height
    for (;;) {
      const wrap = name !== 'print'
      levels.push({ px, w, h, mx: wrap ? w - 1 : 0xffff, my: wrap ? h - 1 : 0xffff })
      if (w % 2 || h % 2 || w < 8 || h < 8) break
      const q = new Uint32Array(w * h / 4), nw = w / 2, nh = h / 2
      for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) {
        const o = y * 2 * w + x * 2, a = px[o], b = px[o + 1], c = px[o + w], d = px[o + w + 1]
        const mix = (s) => ((a >>> s & 255) + (b >>> s & 255) + (c >>> s & 255) + (d >>> s & 255) + 2) >> 2
        q[y * nw + x] = mix(0) | mix(8) << 8 | mix(16) << 16
      }
      px = q; w = nw; h = nh
    }
    textures.set(name, levels)
  }

  // ---------- 摊平 ----------
  // list: [{ geo: { pos, nor, uv, col, idx }, m: 4×4 (列优先), mat, cast }]。sphere: 影子要罩住的范围。
  // 还是上次那几件的话只重算挪了位置的: 转着看的时候墙一直在升降, 好给镜头让路。
  function setParts(list, sphere) {
    const same = list.length === parts.length && sphere.radius === radius && sphere.center.every((v, i) => v === center[i]) && list.every((p, i) => p.geo === parts[i].geo && p.mat === parts[i].mat)
    if (!same) {
      nv = nt = 0
      parts = list.map(({ geo, mat }) => {
        const kind = MATERIALS[mat], sides = kind.both ? 2 : 1, v0 = nv, from = nt
        nv += sides * geo.pos.length / 3; nt += sides * geo.idx.length / 3
        return { geo, mat, kind, v0, v1: nv, from, to: nt, clear: !!(kind.alpha || kind.edge), m: null, cast: false, mark: 0, box: null, far: 0 }
      })
      if (P.length < (nv + SPARE) * VERT) {
        const room = Math.ceil(nv * 1.1) + SPARE
        P = new Float32Array(room * VERT); A = new Float32Array(room * LOOK); Q = new Float32Array(room * 3); K = new Float32Array(room * LOOK)
      }
      if (I.length < (nt + SPARE) * 3) {
        const room = Math.ceil(nt * 1.1) + SPARE
        I = new Uint32Array(room * 3); C = new Float32Array(room * 3); M = new Uint8Array(room)
      }
      center = sphere.center; radius = sphere.radius
      aim(sunMap, light.dir, 1.4)
    }
    list.forEach(({ m, cast }, i) => {
      const p = parts[i]
      if (p.cast !== cast) { p.cast = cast; late = true }
      if (p.m && p.m.every((v, k) => v === m[k])) return
      p.m = m; late = true
      const n = p.geo.pos.length / 3
      lay(p, p.v0, p.from, 1)
      if (p.kind.both) lay(p, p.v0 + n, p.from + p.geo.idx.length / 3, -1)
      p.box = around(p.v0, p.v0 + n)
    })
  }
  function around(from, to) {
    const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
    for (let i = from; i < to; i++) for (let k = 0; k < 3; k++) {
      const q = P[i * VERT + k]
      if (q < box[k]) box[k] = q
      if (q > box[k + 3]) box[k + 3] = q
    }
    return box
  }

  function lay({ geo, m, mat }, v0, t0, side) {
    const { pos, nor, uv, col, idx } = geo, n = pos.length / 3, [kr, kg, kb] = MATERIALS[mat].k || [1, 1, 1], kind = NAMES.indexOf(mat)
    // 法线用余子式变换, 拉伸过的零件也对
    const c0 = m[5] * m[10] - m[6] * m[9], c1 = m[6] * m[8] - m[4] * m[10], c2 = m[4] * m[9] - m[5] * m[8]
    const c3 = m[2] * m[9] - m[1] * m[10], c4 = m[0] * m[10] - m[2] * m[8], c5 = m[1] * m[8] - m[0] * m[9]
    const c6 = m[1] * m[6] - m[2] * m[5], c7 = m[2] * m[4] - m[0] * m[6], c8 = m[0] * m[5] - m[1] * m[4]
    const [sx, sy, sz] = light.dir, { x: X, y: Y, z: Z, k, ox, oy, bias } = sunMap
    for (let i = 0; i < n; i++) {
      const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2], a = nor[i * 3], b = nor[i * 3 + 1], c = nor[i * 3 + 2]
      const wx = m[0] * x + m[4] * y + m[8] * z + m[12], wy = m[1] * x + m[5] * y + m[9] * z + m[13], wz = m[2] * x + m[6] * y + m[10] * z + m[14]
      let nx = c0 * a + c3 * b + c6 * c, ny = c1 * a + c4 * b + c7 * c, nz = c2 * a + c5 * b + c8 * c
      const l = side / (Math.sqrt(nx * nx + ny * ny + nz * nz) || 1)
      nx *= l; ny *= l; nz *= l
      const p = (v0 + i) * VERT, q = (v0 + i) * LOOK
      P[p] = wx; P[p + 1] = wy; P[p + 2] = wz; P[p + 3] = nx; P[p + 4] = ny; P[p + 5] = nz
      // 白的东西互相反光, 角落里没有深色的那么暗 (Jimenez 2016 的多次反弹近似), 按亮度算一个就够
      const ao = col[i * 4 + 3], g = 0.21 * col[i * 4] + 0.72 * col[i * 4 + 1] + 0.07 * col[i * 4 + 2]
      const dim = ((ao * (2.0404 * g - 0.3324) - 4.7951 * g + 0.6417) * ao + 2.7552 * g + 0.6903) * ao, dark = dim > ao ? dim : ao
      const h = 0.5 + 0.5 * ny
      A[q] = nx * sx + ny * sy + nz * sz
      A[q + 1] = dark * h; A[q + 2] = dark * (1 - h)
      A[q + 3] = kind === GROUND ? Math.hypot(x, z) : uv[i * 2]; A[q + 4] = uv[i * 2 + 1]
      const px = wx + nx * bias, py = wy + ny * bias, pz = wz + nz * bias
      A[q + 5] = (px * X[0] + py * X[1] + pz * X[2]) * k + ox
      A[q + 6] = (px * Y[0] + py * Y[1] + pz * Y[2]) * k + oy
      A[q + 7] = px * Z[0] + py * Z[1] + pz * Z[2]
    }
    let t = t0
    for (let i = 0; i < idx.length; i += 3, t++) {
      const a = idx[i], b = idx[side > 0 ? i + 1 : i + 2], c = idx[side > 0 ? i + 2 : i + 1]
      I[t * 3] = v0 + a; I[t * 3 + 1] = v0 + b; I[t * 3 + 2] = v0 + c
      C[t * 3] = (col[a * 4] + col[b * 4] + col[c * 4]) / 3 * kr
      C[t * 3 + 1] = (col[a * 4 + 1] + col[b * 4 + 1] + col[c * 4 + 1]) / 3 * kg
      C[t * 3 + 2] = (col[a * 4 + 2] + col[b * 4 + 2] + col[c * 4 + 2]) / 3 * kb
      M[t] = kind
    }
  }

  // ---------- 阴影图 ----------
  // 从光那边平着看过来, 每格记最靠近光的东西有多高。只画背光的面: 受光的面就不会自己挡自己。
  function aim(lamp, dir, texels) {
    lamp.z = dir
    lamp.x = unit(Math.abs(dir[1]) > 0.999 ? [1, 0, 0] : cross([0, 1, 0], dir)); lamp.y = cross(dir, lamp.x)
    const dot = (a) => a[0] * center[0] + a[1] * center[1] + a[2] * center[2]
    lamp.k = lamp.size / (2 * radius)
    lamp.ox = lamp.size / 2 - dot(lamp.x) * lamp.k; lamp.oy = lamp.size / 2 - dot(lamp.y) * lamp.k
    lamp.bias = texels / lamp.k
  }
  function shadows(lamp) {
    lamp.map ||= new Float32Array(lamp.size * lamp.size)
    lamp.map.fill(-1e9)
    for (const p of parts) if (p.cast) drop(p, lamp)
  }
  function drop({ v0, v1, from, to }, { size, map, x: X, y: Y, z: Z, k, ox, oy }) {
    for (let v = v0; v < v1; v++) {
      const o = v * VERT, x = P[o], y = P[o + 1], z = P[o + 2]
      Q[v * 3] = (x * X[0] + y * X[1] + z * X[2]) * k + ox
      Q[v * 3 + 1] = (x * Y[0] + y * Y[1] + z * Y[2]) * k + oy
      Q[v * 3 + 2] = x * Z[0] + y * Z[1] + z * Z[2]
    }
    for (let t = from * 3, end = to * 3; t < end; t += 3) {
      const a = I[t] * 3, b = I[t + 1] * 3, c = I[t + 2] * 3
      const ax = Q[a], ay = Q[a + 1], bx = Q[b], by = Q[b + 1], cx = Q[c], cy = Q[c + 1]
      if ((bx - ax) * (cy - ay) - (cx - ax) * (by - ay) < 0) fill(map, null, 0, size, size, ax, ay, Q[a + 2], bx, by, Q[b + 2], cx, cy, Q[c + 2])
    }
  }

  // ---------- 填格 ----------
  // 一个三角形: 按行扫, 只碰里面的格子。离得近 (z 大) 的留下; ids 里记编号, 不给就只记深度。depth 不给就是不管远近、全盖上。
  function fill(depth, ids, id, w, h, ax, ay, az, bx, by, bz, cx, cy, cz) {
    let q
    if (by < ay) { q = ax; ax = bx; bx = q; q = ay; ay = by; by = q; q = az; az = bz; bz = q }
    if (cy < ay) { q = ax; ax = cx; cx = q; q = ay; ay = cy; cy = q; q = az; az = cz; cz = q }
    if (cy < by) { q = bx; bx = cx; cx = q; q = by; by = cy; cy = q; q = bz; bz = cz; cz = q }
    let y = Math.ceil(ay - 0.5), end = Math.ceil(cy - 0.5)
    if (y < 0) y = 0
    if (end > h) end = h
    if (y >= end) return
    const dy = cy - ay, det = (bx - ax) * dy - (cx - ax) * (by - ay)
    if (det === 0) return
    const zx = ((bz - az) * dy - (cz - az) * (by - ay)) / det, zy = ((cz - az) * (bx - ax) - (bz - az) * (cx - ax)) / det
    const long = (cx - ax) / dy, upper = (bx - ax) / (by - ay), lower = (cx - bx) / (cy - by), z0 = az - ax * zx - ay * zy
    for (; y < end; y++) {
      const m = y + 0.5, p = ax + (m - ay) * long, r = m < by ? ax + (m - ay) * upper : bx + (m - by) * lower
      let i = Math.ceil((p < r ? p : r) - 0.5), e = Math.ceil((p < r ? r : p) - 0.5)
      if (i < 0) i = 0
      if (e > w) e = w
      if (i >= e) continue
      let z = z0 + (i + 0.5) * zx + m * zy
      i += y * w; e += y * w
      if (!depth) { ids.fill(id, i, e); continue }
      if (ids) { for (; i < e; i++, z += zx) if (z > depth[i]) { depth[i] = z; ids[i] = id } } else for (; i < e; i++, z += zx) if (z > depth[i]) depth[i] = z
    }
  }

  let eye = [0, 0, 0], vp = null, jx = 0, jy = 0
  function project({ v0, v1 }) { for (let v = v0; v < v1; v++) toScreen(v) }
  function toScreen(v) {
    const o = v * VERT, x = P[o], y = P[o + 1], z = P[o + 2], w = vp[3] * x + vp[7] * y + vp[11] * z + vp[15], q = v * 3
    if (w < NEAR) { Q[q + 2] = -1; return }
    const k = 1 / w
    Q[q] = ((vp[0] * x + vp[4] * y + vp[8] * z + vp[12]) * k * 0.5 + 0.5) * W + jx
    Q[q + 1] = (0.5 - (vp[1] * x + vp[5] * y + vp[9] * z + vp[13]) * k * 0.5) * H + jy
    Q[q + 2] = k
  }
  // 整个在画面外头的零件不用管
  function outside(box) {
    let l = 0, r = 0, u = 0, d = 0, n = 0, far = 0
    for (let i = 0; i < 8; i++) {
      const x = box[i & 1 ? 3 : 0], y = box[i & 2 ? 4 : 1], z = box[i & 4 ? 5 : 2]
      const w = vp[3] * x + vp[7] * y + vp[11] * z + vp[15], a = vp[0] * x + vp[4] * y + vp[8] * z + vp[12], b = vp[1] * x + vp[5] * y + vp[9] * z + vp[13]
      if (a < -w) l++
      if (a > w) r++
      if (b < -w) d++
      if (b > w) u++
      if (w < NEAR) n++
      far += w
    }
    return l === 8 || r === 8 || u === 8 || d === 8 || n === 8 ? -Infinity : far
  }
  // 在 NEAR 处剪开, 剪出来的一两个三角形放到末尾
  function clip(t) {
    const keep = [], w = (v) => vp[3] * P[v * VERT] + vp[7] * P[v * VERT + 1] + vp[11] * P[v * VERT + 2] + vp[15]
    for (let k = 0; k < 3; k++) {
      const a = I[t * 3 + k], b = I[t * 3 + (k + 1) % 3], wa = w(a) - NEAR, wb = w(b) - NEAR
      if (wa >= 0) keep.push(a)
      if (wa >= 0 === wb >= 0) continue
      if ((ev + 1) * VERT > P.length) return
      const f = wa / (wa - wb)
      for (let j = 0; j < VERT; j++) P[ev * VERT + j] = P[a * VERT + j] + (P[b * VERT + j] - P[a * VERT + j]) * f
      for (const T of [A, K]) for (let j = 0; j < LOOK; j++) T[ev * LOOK + j] = T[a * LOOK + j] + (T[b * LOOK + j] - T[a * LOOK + j]) * f
      toScreen(ev)
      if (Q[ev * 3 + 2] < 0) { const q = ev * 3; toScreenAtNear(ev); Q[q + 2] = 1 / NEAR }
      keep.push(ev++)
    }
    for (let k = 2; k < keep.length; k++) {
      if ((et + 1) * 3 > I.length) return
      I[et * 3] = keep[0]; I[et * 3 + 1] = keep[k - 1]; I[et * 3 + 2] = keep[k]
      for (let j = 0; j < 3; j++) C[et * 3 + j] = C[t * 3 + j]
      M[et++] = M[t]
    }
  }
  // 剪出来的点正好在边界上, 小数误差可能让它又算成"在镜头后面"
  function toScreenAtNear(v) {
    const o = v * VERT, x = P[o], y = P[o + 1], z = P[o + 2]
    Q[v * 3] = ((vp[0] * x + vp[4] * y + vp[8] * z + vp[12]) / NEAR * 0.5 + 0.5) * W + jx
    Q[v * 3 + 1] = (0.5 - (vp[1] * x + vp[5] * y + vp[9] * z + vp[13]) / NEAR * 0.5) * H + jy
  }

  const front = (a, b, c) => (Q[b] - Q[a]) * (Q[c + 1] - Q[a + 1]) - (Q[c] - Q[a]) * (Q[b + 1] - Q[a + 1]) < 0
  const paint = (t) => {
    const a = I[t * 3] * 3, b = I[t * 3 + 1] * 3, c = I[t * 3 + 2] * 3
    if (front(a, b, c)) fill(D, S, t + 1, W, H, Q[a], Q[a + 1], Q[a + 2], Q[b], Q[b + 1], Q[b + 2], Q[c], Q[c + 1], Q[c + 2])
  }
  function draw({ from, to }) {
    for (let t = from; t < to; t++) {
      const a = I[t * 3] * 3, b = I[t * 3 + 1] * 3, c = I[t * 3 + 2] * 3
      const ia = Q[a + 2], ib = Q[b + 2], ic = Q[c + 2]
      if (ia > 0 && ib > 0 && ic > 0) {
        if ((Q[b] - Q[a]) * (Q[c + 1] - Q[a + 1]) - (Q[c] - Q[a]) * (Q[b + 1] - Q[a + 1]) < 0) fill(D, S, t + 1, W, H, Q[a], Q[a + 1], ia, Q[b], Q[b + 1], ib, Q[c], Q[c + 1], ic)
      } else if (ia > 0 || ib > 0 || ic > 0) { const e = et; clip(t); for (let k = e; k < et; k++) paint(k) }
    }
  }

  // ---------- 上色 ----------
  // soft: 累积的那种 (太阳只有一部分、天光来自一个方向, 都查阴影图); 不然就是太阳 + 半球光
  function shade(y, soft, pass, perPixel) {
    const w = W, depth = D, ids = S, out = rgb, look = A, scr = Q, tri = I, tint = C, mats = M, sky = K, at = soft ? K : A
    const { sun, back } = light, up = soft ? light.fillUp : light.up, down = soft ? light.fillDown : light.down, sk = light.sky
    const shadow = soft ? softMap : sunMap, smap = shadow.map, size = shadow.size, kmap = skyMap.map, ksize = skyMap.size
    const wide = soft ? 0.7 : 0.5, spread = soft ? 0.5 : 0, cone = soft ? light.cone * skyMap.k : 0, reach = cone * 0.5
    let i = y * w
    const end = i + w, row = (y & 63) << 6
    while (i < end) {
      const id = ids[i]
      if (id === 0) { do { const o = i * 3; out[o] = back[0]; out[o + 1] = back[1]; out[o + 2] = back[2] } while (++i < end && ids[i] === 0); continue }
      const t = id - 1, a = tri[t * 3], b = tri[t * 3 + 1], c = tri[t * 3 + 2]
      const xa = scr[a * 3], ya = scr[a * 3 + 1], xb = scr[b * 3] - xa, yb = scr[b * 3 + 1] - ya, xc = scr[c * 3] - xa, yc = scr[c * 3 + 1] - ya
      const inv = 1 / (xb * yc - xc * yb), kb = scr[b * 3 + 2] * inv, kc = scr[c * 3 + 2] * inv
      const px = i - y * w + 0.5 - xa, py = y + 0.5 - ya
      let m1 = (px * yc - xc * py) * kb, m2 = (xb * py - px * yb) * kc
      const d1 = yc * kb, d2 = -yb * kc
      const a8 = a * LOOK, b8 = b * LOOK, c8 = c * LOOK
      const s0 = look[a8], s1 = look[b8] - s0, s2 = look[c8] - s0, u0 = look[a8 + 1], u1 = look[b8 + 1] - u0, u2 = look[c8 + 1] - u0
      const l0 = look[a8 + 2], l1 = look[b8 + 2] - l0, l2 = look[c8 + 2] - l0
      const f0 = look[a8 + 3], f1 = look[b8 + 3] - f0, f2 = look[c8 + 3] - f0, g0 = look[a8 + 4], g1 = look[b8 + 4] - g0, g2 = look[c8 + 4] - g0
      const x0 = at[a8 + 5], x1 = at[b8 + 5] - x0, x2 = at[c8 + 5] - x0, y0 = at[a8 + 6], y1 = at[b8 + 6] - y0, y2 = at[c8 + 6] - y0
      const z0 = at[a8 + 7], z1 = at[b8 + 7] - z0, z2 = at[c8 + 7] - z0
      // 这个面自己在阴影图里是斜的: 往旁边查几格, 就按坡度调整几格的高度, 不然斜着受光的墙会自己挡自己
      const sd = x1 * y2 - x2 * y1, sq = sd > 1e-9 || sd < -1e-9 ? 1 / sd : 0, ss = (z1 * y2 - z2 * y1) * sq, st = (x1 * z2 - x2 * z1) * sq
      const cr = tint[t * 3], cg = tint[t * 3 + 1], cb = tint[t * 3 + 2], mat = mats[t]
      const sr = cr * sun[0], sg = cg * sun[1], sb = cb * sun[2], ur = cr * up[0], ug = cg * up[1], ub = cb * up[2], lr = cr * down[0], lg = cg * down[1], lb = cb * down[2]
      // 天光那一份, 只有累积时用
      const n0 = soft ? sky[a8] : 0, n1 = soft ? sky[b8] - n0 : 0, n2 = soft ? sky[c8] - n0 : 0
      const p0 = soft ? sky[a8 + 1] : 0, p1 = soft ? sky[b8 + 1] - p0 : 0, p2 = soft ? sky[c8 + 1] - p0 : 0
      const q0 = soft ? sky[a8 + 2] : 0, q1 = soft ? sky[b8 + 2] - q0 : 0, q2 = soft ? sky[c8 + 2] - q0 : 0
      const r0 = soft ? sky[a8 + 3] : 0, r1 = soft ? sky[b8 + 3] - r0 : 0, r2 = soft ? sky[c8 + 3] - r0 : 0
      const kd = p1 * q2 - p2 * q1, kq = kd > 1e-9 || kd < -1e-9 ? 1 / kd : 0, ks = (r1 * q2 - r2 * q1) * kq, kt = (p1 * r2 - p2 * r1) * kq
      const kr = cr * sk[0], kg = cg * sk[1], kk = cb * sk[2]
      // 花纹: 这么远一个像素盖住几格, 就用缩了几级的
      const levels = bound[mat]
      let tex = null, tw = 0, th = 0, mx = 0, my = 0, tp = null
      if (levels) {
        const each = perPixel[mat] / depth[i]
        let lv = each > 1.4 ? 31 - Math.clz32(each * 1.42 | 0) : 0
        if (lv >= levels.length) lv = levels.length - 1
        tex = levels[lv]; tw = tex.w; th = tex.h; mx = tex.mx; my = tex.my; tp = tex.px
      }
      do {
        const k = 1 / depth[i], e1 = m1 * k, e2 = m2 * k, n = (GRAIN[row | (i - y * w & 63)] + pass & 255) * 2, dx = DISC[n], dz = DISC[n + 1]
        let lit = s0 + e1 * s1 + e2 * s2
        if (lit > 0) {
          const fx = x0 + e1 * x1 + e2 * x2, fy = y0 + e1 * y1 + e2 * y2, sx = fx + dx * wide | 0, sy = fy + dz * wide | 0
          if (sx >= 0 && sy >= 0 && sx < size && sy < size && smap[sy * size + sx] > z0 + e1 * z1 + e2 * z2 + (sx + 0.5 - fx) * ss + (sy + 0.5 - fy) * st) lit = 0
        } else lit = 0
        const hi = u0 + e1 * u1 + e2 * u2, lo = l0 + e1 * l1 + e2 * l2
        let r = sr * lit + ur * hi + lr * lo, g = sg * lit + ug * hi + lg * lo, bl = sb * lit + ub * hi + lb * lo
        if (soft) {
          let top = n0 + e1 * n1 + e2 * n2
          if (top > 0) {
            // 一个方向代表一小片天: 离挡光的东西越远, 影子越虚。先在旁边找找有多远, 再按那么宽取一点
            const kx = p0 + e1 * p1 + e2 * p2, ky = q0 + e1 * q1 + e2 * q2, kz = r0 + e1 * r1 + e2 * r2
            let qx = kx + dx * reach | 0, qy = ky + dz * reach | 0, far = 0.5
            if (qx >= 0 && qy >= 0 && qx < ksize && qy < ksize) {
              const gap = (kmap[qy * ksize + qx] - kz - (qx + 0.5 - kx) * ks - (qy + 0.5 - ky) * kt) * cone
              if (gap > far) far = gap
            }
            // 四处, 绕着中心各差 90°
            let ox = dx * far, oy = dz * far, open = 4
            for (let j = 0; j < 4; j++) {
              qx = kx - oy | 0; qy = ky + ox | 0
              if (qx >= 0 && qy >= 0 && qx < ksize && qy < ksize && kmap[qy * ksize + qx] > kz + (qx + 0.5 - kx) * ks + (qy + 0.5 - ky) * kt) open--
              const q = ox; ox = -oy; oy = q
            }
            top *= open * 0.25
            r += kr * top; g += kg * top; bl += kk * top
          }
        }
        if (tp) {
          const p = tp[((1 - (g0 + e1 * g1 + e2 * g2)) * th + 1048576 + dz * spread & my) * tw + ((f0 + e1 * f1 + e2 * f2) * tw + 1048576 + dx * spread & mx)]
          r *= LINEAR[p & 255]; g *= LINEAR[p >>> 8 & 255]; bl *= LINEAR[p >>> 16 & 255]
        } else if (mat === LEAF) { r += cr * 0.3; g += cg * 0.36; bl += cb * 0.12 } else if (mat === GROUND) {
          // 地面离屋子越远越淡进背景
          let q = (f0 + e1 * f1 + e2 * f2 - 0.35) / 0.65
          q = q <= 0 ? 0 : q >= 1 ? 1 : q * q * (3 - 2 * q)
          r += (back[0] - r) * q; g += (back[1] - g) * q; bl += (back[2] - bl) * q
        }
        const o = i * 3
        out[o] = r; out[o + 1] = g; out[o + 2] = bl
        m1 += d1; m2 += d2
      } while (++i < end && ids[i] === id)
    }
  }

  // ---------- 透得过去的 ----------
  // 玻璃、挡着镜头所以变淡的家具: 画在最后, 比已经画上的近才盖一层
  function veil(p) {
    const { alpha, edge } = p.kind, { sun, up, down } = light
    for (let t = p.from; t < p.to; t++) {
      const v = [I[t * 3], I[t * 3 + 1], I[t * 3 + 2]], [a, b, c] = v.map((k) => k * 3)
      if (!(Q[a + 2] > 0 && Q[b + 2] > 0 && Q[c + 2] > 0)) continue
      if (alpha) {
        let s = 0, u = 0, l = 0
        for (const k of v) { s += Math.abs(A[k * LOOK]) / 3; u += A[k * LOOK + 1] / 3; l += A[k * LOOK + 2] / 3 }
        const col = [0, 1, 2].map((k) => C[t * 3 + k] * (sun[k] * s + up[k] * u + down[k] * l))
        cover(a, b, c, alpha, alpha, alpha, col)
      } else if (front(a, b, c)) {
        const [i, j, k] = v.map((n) => {
          const o = n * VERT, x = eye[0] - P[o], y = eye[1] - P[o + 1], z = eye[2] - P[o + 2]
          const f = 1 - Math.abs(P[o + 3] * x + P[o + 4] * y + P[o + 5] * z) / Math.hypot(x, y, z)
          return 0.02 + edge * f * f * f
        })
        cover(a, b, c, i, j, k, [1, 0.98, 0.95])
      }
    }
  }
  function cover(a, b, c, ka, kb, kc, col) {
    const ax = Q[a], ay = Q[a + 1], bx = Q[b] - ax, by = Q[b + 1] - ay, cx = Q[c] - ax, cy = Q[c + 1] - ay, det = bx * cy - cx * by
    if (!det) return
    const x0 = Math.max(0, Math.ceil(ax + Math.min(0, bx, cx) - 0.5)), x1 = Math.min(W, Math.ceil(ax + Math.max(0, bx, cx) - 0.5))
    const y0 = Math.max(0, Math.ceil(ay + Math.min(0, by, cy) - 0.5)), y1 = Math.min(H, Math.ceil(ay + Math.max(0, by, cy) - 0.5))
    const za = Q[a + 2], zb = Q[b + 2] - za, zc = Q[c + 2] - za, d1 = cy / det, d2 = -by / det
    for (let y = y0; y < y1; y++) {
      const px = x0 + 0.5 - ax, py = y + 0.5 - ay
      let e1 = (px * cy - cx * py) / det, e2 = (bx * py - px * by) / det
      for (let i = y * W + x0, end = y * W + x1; i < end; i++, e1 += d1, e2 += d2) {
        if (e1 < 0 || e2 < 0 || e1 + e2 >= 1 || za + e1 * zb + e2 * zc <= D[i]) continue
        const k = ka + e1 * (kb - ka) + e2 * (kc - ka), o = i * 3
        rgb[o] += (col[0] - rgb[o]) * k; rgb[o + 1] += (col[1] - rgb[o + 1]) * k; rgb[o + 2] += (col[2] - rgb[o + 2]) * k
      }
    }
  }

  // ---------- 描边 ----------
  let shape = new Uint8Array(0)
  function trace(list, w, h, out, wide, [cr, cg, cb]) {
    if (shape.length < w * h) shape = new Uint8Array(w * h); else shape.fill(0)
    let x0 = w, y0 = h, x1 = 0, y1 = 0
    for (const p of list) {
      for (let v = p.v0; v < p.v1; v++) {
        toScreen(v)
        if (Q[v * 3 + 2] < 0) continue
        const x = Q[v * 3], y = Q[v * 3 + 1]
        if (x < x0) x0 = x
        if (x > x1) x1 = x
        if (y < y0) y0 = y
        if (y > y1) y1 = y
      }
      for (let t = p.from * 3, end = p.to * 3; t < end; t += 3) {
        const a = I[t] * 3, b = I[t + 1] * 3, c = I[t + 2] * 3
        if (Q[a + 2] > 0 && Q[b + 2] > 0 && Q[c + 2] > 0) fill(null, shape, 1, w, h, Q[a], Q[a + 1], 0, Q[b], Q[b + 1], 0, Q[c], Q[c + 1], 0)
      }
    }
    // 边上的每一格往外盖一个小圆。圆的边缘半透明, 线才不毛糙
    const r = Math.ceil(wide), dots = []
    for (let y = -r; y <= r; y++) for (let x = -r; x <= r; x++) { const k = Math.min(1, wide + 0.5 - Math.hypot(x, y)); if (k > 0) dots.push([x, y, Math.round(k * 250)]) }
    x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0)); x1 = Math.min(w - 1, Math.ceil(x1)); y1 = Math.min(h - 1, Math.ceil(y1))
    for (let y = y0; y <= y1; y++) for (let x = x0, i = y * w + x0; x <= x1; x++, i++) {
      if (shape[i] !== 1 || (x && shape[i - 1] === 1 && x < w - 1 && shape[i + 1] === 1 && y && shape[i - w] === 1 && y < h - 1 && shape[i + w] === 1)) continue
      for (const [dx, dy, k] of dots) {
        const u = x + dx, v = y + dy, j = v * w + u
        if (u >= 0 && v >= 0 && u < w && v < h && shape[j] !== 1 && shape[j] <= k) shape[j] = k + 1
      }
    }
    for (let y = Math.max(0, y0 - r), end = Math.min(h - 1, y1 + r); y <= end; y++) for (let x = Math.max(0, x0 - r), i = y * w + x, last = y * w + Math.min(w - 1, x1 + r); i <= last; i++) {
      if (shape[i] < 2) continue
      const k = (shape[i] - 1) / 250, p = out[i], mix = (s, c) => (p >>> s & 255) * (1 - k) + c * k & 255
      out[i] = 0xff000000 | mix(16, cb) << 16 | mix(8, cg) << 8 | mix(0, cr)
    }
  }

  // ---------- 画一遍 ----------
  let bound = []
  function frame(view, w, h, dx, dy) { vp = view.vp; eye = view.eye; W = w; H = h; jx = dx; jy = dy }
  function look(view, w, h, dx, dy) {
    frame(view, w, h, dx, dy)
    if (w * h > D.length) { D = new Float32Array(w * h); S = new Uint32Array(w * h); rgb = new Float32Array(w * h * 3) }
    ev = nv; et = nt
    order = []
    for (const p of parts) { p.far = outside(p.box); if (p.far > -Infinity) order.push(p) }
    // 近的先画, 后面的多半被挡住, 少写很多格。地面和地板总在最底下
    const low = (p) => (p.mat === 'floor' || p.mat === 'tile' || p.mat === 'ground' ? 1 : 0)
    order.sort((a, b) => low(a) - low(b) || a.far - b.far)
    order.forEach(project)
    bound = NAMES.map((n) => textures.get(MATERIALS[n].tex) || null)
  }
  function finish(view, rows, soft, pass) {
    D.fill(0, 0, W * H); S.fill(0, 0, W * H)
    for (const p of order) if (!p.clear) draw(p)
    const each = NAMES.map((n) => (MATERIALS[n].per || 0) * view.pixel / rows)
    for (let y = 0; y < H; y++) shade(y, soft, pass, each)
    for (let i = order.length - 1; i >= 0; i--) if (order[i].clear) veil(order[i])
  }

  return {
    setTexture, setParts,
    // 要描边的: 一件一个数, 1 = 要找的 (橙), 2 = 选中的 (蓝), 可以叠加
    setMarks(list) { parts.forEach((p, i) => { p.mark = list[i] | 0 }) },
    get size() { return { vertices: nv, triangles: nt } },
    get pixels() { return rgb },

    // 画一遍, 结果在 pixels 里。view: { vp: 投影 × 视图 (列优先), eye, pixel: 1 米远处整个画面有多高 }
    // (dx, dy): 画面错开多少个像素; rows: 最后那张图有几行 (几遍拼一张时比 h 多), 按它挑花纹的粗细。
    // rush: 影子旧一点也不要紧, 先画了再说 (第一次还是得画)
    quick(view, w, h, dx = 0, dy = 0, rows = h, rush = false) {
      if (late && !(rush && sunMap.map)) { shadows(sunMap); late = false }
      look(view, w, h, dx, dy)
      finish(view, rows, false, 0)
    },

    // 停下来以后换第 i 份光: 太阳的一小块 + 天空的一个方向
    relight(i) {
      const [sx, sy, sz] = light.dir, x = unit([sz, 0, -sx]), z = cross(light.dir, x)
      const a = seq(i, 0) * 2 * Math.PI, r = Math.sqrt(seq(i, 1)) * light.size, p = Math.cos(a) * r, q = Math.sin(a) * r
      aim(softMap, unit([sx + x[0] * p + z[0] * q, sy + x[1] * p + z[1] * q, sz + x[2] * p + z[2] * q]), 1)
      // 天光偏向低处 (像四周有窗), cosθ 由每个面自己乘; 强度按平均 cosθ 归一, 见 pipeline.js
      const y = Math.max(0.03, seq(i, 2) ** light.low), s = Math.sqrt(1 - y * y), b = seq(i, 3) * 2 * Math.PI
      aim(skyMap, [Math.cos(b) * s, y, Math.sin(b) * s], 1)
      shadows(softMap); shadows(skyMap)
      parts.forEach(place)
    },
    // 用眼下这份光画第 i 遍
    refine(view, w, h, i, dx = 0, dy = 0, rows = h) {
      look(view, w, h, dx, dy)
      finish(view, rows, true, i)
    },
    // 给标出来的东西描边, 直接画在出好的图上。被挡住的也描, 不然在柜子里头就看不见了
    outline(view, w, h, out, wide) {
      frame(view, w, h, 0, 0)
      for (const [bit, colour] of [[2, [79, 92, 219]], [1, [255, 158, 13]]]) {
        const list = parts.filter((p) => p.mark & bit && outside(p.box) > -Infinity)
        if (list.length) trace(list, w, h, out, wide, colour)
      }
    },
  }

  // 换了光的方向: 每个顶点在两张阴影图里的位置、朝不朝那片天
  function place({ v0, v1 }) {
    const { x: X, y: Y, z: Z, k, ox, oy, bias } = softMap, s = skyMap
    for (let v = v0; v < v1; v++) {
      const o = v * VERT, x = P[o], y = P[o + 1], z = P[o + 2], a = P[o + 3], b = P[o + 4], c = P[o + 5]
      let px = x + a * bias, py = y + b * bias, pz = z + c * bias
      const n = v * LOOK
      K[n + 5] = (px * X[0] + py * X[1] + pz * X[2]) * k + ox; K[n + 6] = (px * Y[0] + py * Y[1] + pz * Y[2]) * k + oy; K[n + 7] = px * Z[0] + py * Z[1] + pz * Z[2]
      px = x + a * s.bias; py = y + b * s.bias; pz = z + c * s.bias
      K[n] = a * s.z[0] + b * s.z[1] + c * s.z[2]
      K[n + 1] = (px * s.x[0] + py * s.x[1] + pz * s.x[2]) * s.k + s.ox; K[n + 2] = (px * s.y[0] + py * s.y[1] + pz * s.y[2]) * s.k + s.oy; K[n + 3] = px * s.z[0] + py * s.z[1] + pz * s.z[2]
    }
  }
}

// ---------- 出图 ----------
// 下面几个都只管一行。src 从 from 起取 n 个像素。

// three 的 Neutral 色调曲线 + sRGB。src 是线性颜色 (3 个一组), 每个乘上 gain; 写进 out (RGBA) 的 at 起、每隔 step 一个。
export function develop(src, from, n, gain, out, at, step) {
  for (let i = 0, s = from * 3, o = at; i < n; i++, s += 3, o += step) {
    let r = src[s] * gain, g = src[s + 1] * gain, b = src[s + 2] * gain
    const low = r < g ? (r < b ? r : b) : g < b ? g : b, off = low < 0.08 ? low - 6.25 * low * low : 0.04
    r -= off; g -= off; b -= off
    const peak = r > g ? (r > b ? r : b) : g > b ? g : b
    if (peak >= 0.76) {
      const to = 1 - 0.0576 / (peak + 0.24 - 0.76), k = 1 - 1 / (0.15 * (peak - to) + 1), m = to / peak * (1 - k), e = to * k
      r = r * m + e; g = g * m + e; b = b * m + e
    }
    out[o] = 0xff000000 | DISPLAY[b * STEPS | 0] << 16 | DISPLAY[g * STEPS | 0] << 8 | DISPLAY[r * STEPS | 0]
  }
}
// sum += src
export function pile(sum, src, from, n) {
  for (let i = from * 3, end = i + n * 3; i < end; i++) sum[i] += src[i]
}
// out 掺进 b/256 成的 old
export function blend(out, old, from, n, b) {
  const a = 256 - b
  for (let i = from, end = from + n; i < end; i++) {
    const p = out[i], q = old[i]
    out[i] = 0xff000000 | ((p & 0xff00ff) * a + (q & 0xff00ff) * b >>> 8 & 0xff00ff) | ((p >>> 8 & 0xff) * a + (q >>> 8 & 0xff) * b & 0xff00)
  }
}
