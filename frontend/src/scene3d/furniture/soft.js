// 软装和坐具: 床、沙发、椅子、绿植。坐标约定同 cases.js。
import { curve, hash, roundRect } from '../geom.js'
import { P } from './kit.js'

const HALF_PI = Math.PI / 2

// 把一圈点加密: 长直边上原本没有点, 做不出褶皱。
function dense(ring, step) {
  const out = []
  ring.forEach(([x, z], i) => {
    const [x2, z2] = ring[(i + 1) % ring.length]
    const n = Math.max(1, Math.round(Math.hypot(x2 - x, z2 - z) / step))
    for (let k = 0; k < n; k++) out.push([x + (x2 - x) * k / n, z + (z2 - z) * k / n])
  })
  return out
}

// 布面的起伏: 几组斜向的长波纹叠起来, 幅度约 ±1。
function crease(x, z, s) {
  const a = Math.sin(x * 7.3 + z * 3.1 + 1.7 * Math.sin(z * 2.9 + s) + s)
  const b = Math.sin(z * 9.7 - x * 4.3 + 1.3 * Math.sin(x * 3.7 + s * 2.1))
  const c = Math.sin((x + z) * 17 + 2.2 * Math.sin(x * 5.1 - s))
  return a * 0.5 + b * 0.32 + c * 0.18
}

export function bed(f) {
  const { b, w, d, h } = f
  const top = h > 0.7 ? Math.min(0.52, h * 0.55) : Math.max(0.3, h)       // 床垫面。高度填得很大说明把床头也算进去了
  const head = h > 0.7 ? h : top + 0.5
  const s = f.finish('fabric', P.oat), z0 = -d / 2, z1 = d / 2, back = 0.09
  const rail = Math.min(0.27, top * 0.55)

  // 床头: 竖着的软包, 分成几格
  const n = Math.max(2, Math.round(w / 0.5)), pw = w / n
  for (let i = 0; i < n; i++) {
    b.at(-w / 2 + pw * (i + 0.5), 0, z0 + 0.012, [HALF_PI, 0, 0], () =>
      b.cushion(s.mat, s.color, -pw / 2 + 0.002, 0, -head, pw / 2 - 0.002, back - 0.012, -0.05, { r: 0.022, corner: 0.03, bulge: 0.012 }))
  }
  b.box('satin', '#8d8272', -w / 2 + 0.01, 0.05, z0, w / 2 - 0.01, head - 0.01, z0 + 0.03, { r: 0.006 })
  // 床架
  b.ao((x, y) => 0.45 + 0.55 * y / rail, () => {
    b.cushion(s.mat, s.color, -w / 2, 0.07, z0 + back, w / 2, rail, z1, { r: 0.02, corner: 0.05, bulge: 0 })
    for (const x of [-w / 2 + 0.12, w / 2 - 0.12]) for (const z of [z0 + 0.2, z1 - 0.14]) b.cyl('wood', P.walnut, x, 0, 0.08, z, 0.02, 0.026)
  })
  // 床垫
  b.cushion('fabric', P.linen, -w / 2 + 0.03, rail - 0.03, z0 + back + 0.005, w / 2 - 0.03, top - 0.03, z1 - 0.03, { r: 0.05, corner: 0.07, bulge: 0.004 })

  // 被子: 一圈圈截面从垂下来的下摆收到顶面。朝床头那一侧落在床垫里面, 看上去就是有厚度的被头。
  const pillowEnd = z0 + back + 0.5, fold = pillowEnd + 0.06
  const hang = Math.min(0.24, top - 0.12), puff = 0.045
  const cz = (fold + z1 + 0.02) / 2, W = w + 0.035, D = z1 + 0.02 - fold
  const base = (inset) => dense(roundRect(W - inset * 2, D - inset * 2, Math.max(0.02, 0.09 - inset * 0.3), 5, 0, cz), 0.055)
  const seed = f.id * 1.7
  const quilt = f.color ? P.linen : ['#dfd8cb', '#aeb5b3', '#c9b8a6'][f.id % 3]
  const rings = []
  const outline = base(0)
  const N = outline.length
  const per = outline.map((_, i) => i / N)
  for (let i = 0; i <= 6; i++) {
    const t = 1 - i / 6             // 1 = 下摆
    rings.push(outline.map(([x, z], k) => {
      const wave = (Math.sin(per[k] * 6.2832 * 23 + seed) * 0.6 + Math.sin(per[k] * 6.2832 * 41 + seed * 2) * 0.4) * 0.013 * t
      const nx = Math.abs(x) > W / 2 - 0.05 ? Math.sign(x) : 0, nz = z > cz + D / 2 - 0.05 ? 1 : z < cz - D / 2 + 0.05 ? -1 : 0
      const y = top + puff * 0.45 - (hang) * t + 0.012 * Math.sin(per[k] * 6.2832 * 7 + seed) * t
      return [x + nx * wave, y, z + nz * wave]
    }))
  }
  const crown = (x, z) => {
    const u = x / (W / 2), v = (z - cz) / (D / 2)
    return 0.022 * (1 - u * u) * (1 - v * v) + 0.0075 * crease(x, z, seed) * (1 - Math.max(u * u, v * v) ** 3)
  }
  for (let i = 1; i <= 5; i++) {
    const a = i / 5 * HALF_PI, inset = 0.05 * (1 - Math.cos(a))
    rings.push(outline.map(([x, z]) => {
      const X = x * (1 - inset * 2 / W), Z = cz + (z - cz) * (1 - inset * 2 / D)
      return [X, top + puff * 0.45 + puff * 0.55 * Math.sin(a) + crown(X, Z) * Math.sin(a), Z]
    }))
  }
  for (let i = 1; i <= 14; i++) {
    const t = 1 - i / 14 * 0.985
    rings.push(outline.map(([x, z]) => {
      const X = x * (1 - 0.1 / W) * t, Z = cz + (z - cz) * (1 - 0.1 / D) * t
      return [X, top + puff + crown(X, Z), Z]
    }))
  }
  b.loft('fabric', quilt, rings, { capTop: true })
  // 翻折过来的被头, 颜色浅一点
  b.cushion('fabric', P.linen, -W / 2 - 0.004, top - 0.02, fold - 0.015, W / 2 + 0.004, top + puff + 0.026, fold + 0.2, { r: 0.028, corner: 0.05, bulge: 0.012 })

  // 枕头
  const count = w >= 1.3 ? 2 : 1, pillowW = Math.min(0.66, (w - 0.1) / count - 0.04)
  for (let i = 0; i < count; i++) {
    const x = count === 1 ? 0 : (i ? 1 : -1) * (w / 4)
    b.at(x, top - 0.045, z0 + back + 0.27, [-0.13 - 0.05 * hash(i + f.id), (hash(i * 3 + f.id) - 0.5) * 0.09, 0], () => b.pillow('fabric', '#f4f1ea', pillowW, 0.42, 0.155, { rim: 0.24 }))
  }
  f.slot({ level: 0, x0: -w / 2 + 0.1, x1: w / 2 - 0.1, z0: fold + 0.25, z1: z1 - 0.1, y: top + puff + 0.02, h: 0.5, open: true })
  f.hit = [[-w / 2, 0, z0, w / 2, top + 0.08, z1], [-w / 2, 0, z0, w / 2, head, z0 + 0.14]]
}

export function sofa(f) {
  const { b, w, d, h } = f
  const s = f.finish('fabric', '#c9c2b5')
  const arm = Math.min(0.17, w * 0.14), seatY = Math.min(0.42, h * 0.5), armY = Math.min(h - 0.12, seatY + 0.18), z0 = -d / 2, z1 = d / 2
  const back = 0.17
  b.ao((x, y) => 0.4 + 0.6 * Math.min(1, y / 0.2), () => {
    for (const x of [-w / 2 + 0.09, w / 2 - 0.09]) for (const z of [z0 + 0.09, z1 - 0.09]) b.rod('wood', P.walnut, [x * 1.01, 0, z * 1.01], [x, 0.12, z], 0.013, 0.02)
    b.cushion(s.mat, s.color, -w / 2 + 0.02, 0.11, z0 + 0.02, w / 2 - 0.02, seatY - 0.13, z1 - 0.03, { r: 0.02, corner: 0.03, bulge: 0 })
  })
  b.cushion(s.mat, s.color, -w / 2 + 0.02, 0.11, z0, w / 2 - 0.02, h - 0.1, z0 + back, { r: 0.05, corner: 0.055, bulge: 0.01 })
  for (const k of [-1, 1]) {
    const x = k * (w / 2 - arm / 2)
    b.cushion(s.mat, s.color, x - arm / 2, 0.11, z0 + 0.01, x + arm / 2, armY, z1 - 0.01, { r: 0.045, corner: 0.05, bulge: 0.008 })
  }
  const inner = w - arm * 2, n = Math.max(1, Math.round(inner / 0.68)), cw = inner / n
  for (let i = 0; i < n; i++) {
    const x0 = -inner / 2 + cw * i, c = x0 + cw / 2
    b.cushion(s.mat, s.color, x0 + 0.003, seatY - 0.145, z0 + back - 0.02, x0 + cw - 0.003, seatY, z1 + 0.005, { r: 0.045, corner: 0.05, bulge: 0.02 })
    // 靠垫: 平放着做好再立起来, 顶部往后仰一点
    b.at(c, seatY - 0.01, z0 + back + 0.115, [HALF_PI - 0.2, 0, 0], () =>
      b.cushion(s.mat, s.color, -cw / 2 + 0.006, -0.075, -(h - seatY - 0.03), cw / 2 - 0.006, 0.075, 0.005, { r: 0.06, corner: 0.06, bulge: 0.028 }))
  }
  const accents = [P.rust, P.mist]
  for (const [i, k] of [-1, 1].entries()) {
    if (w < 1.2 && i) break
    b.at(k * (inner / 2 - 0.2), seatY + 0.012, z0 + back + 0.27, [HALF_PI - 0.42, k * -0.22, 0], () =>
      b.at(0, -0.06, -0.21, 0, () => b.pillow('fabric', accents[(i + f.id) % 2], 0.42, 0.42, 0.13)))
  }
  f.slot({ level: 0, x0: -inner / 2 + 0.42, x1: inner / 2 - 0.42, z0: z0 + back + 0.2, z1: z1 - 0.06, y: seatY + 0.02, h: 0.5, open: true })
  f.hit = [[-w / 2, 0, z0, w / 2, seatY + 0.02, z1], [-w / 2, 0, z0, w / 2, h, z0 + 0.32],
    [-w / 2, 0, z0, -w / 2 + arm, armY, z1], [w / 2 - arm, 0, z0, w / 2, armY, z1]]
}

// 一段弧形的板 (椅背): 从 -w/2 到 w/2, 中间往后凹 sag。上下两端捏合收口。
function bentPanel(b, mat, color, w, t, z, sag, rows) {
  const n = 12
  const ring = ([y, inset, lean], half = Math.max(t * 0.12, t / 2 - inset * 0.4)) => {
    const out = []
    const at = (i) => { const u = i / n * 2 - 1; return [u * (w / 2 - inset), z - lean - sag * (1 - u * u)] }
    for (let i = n; i >= 0; i--) { const [x, q] = at(i); out.push([x, y, q + half]) }
    for (let i = 0; i <= n; i++) { const [x, q] = at(i); out.push([x, y, q - half]) }
    return out
  }
  b.loft(mat, color, [ring(rows[0], 0), ...rows.map((r) => ring(r)), ring(rows[rows.length - 1], 0)])
}

export function chair(f) {
  const { b, w, d, h, name } = f
  if (/转椅|办公|电脑|老板|人体/.test(name)) return deskChair(f)
  if (/凳/.test(name) || h < 0.6) return stool(f)
  const s = f.finish('wood', P.oak), seat = Math.min(0.46, h * 0.52), x = w / 2 - 0.035, z = d / 2 - 0.03
  const zb = -d / 2 + 0.075      // 后腿、靠背的基准: 往后仰的部分也要留在占地范围里, 靠墙才不会插进墙里
  b.ao((_, y) => (y < seat ? 0.55 + 0.45 * (1 - y / seat) : 1), () => {
    for (const k of [-1, 1]) {
      b.rod(s.mat, s.color, [k * x, 0, z], [k * (x - 0.02), seat - 0.02, z - 0.02], 0.011, 0.018, { seg: 12 })
      // 后腿一路弯上去变成靠背立柱
      b.tube(s.mat, s.color, curve([[k * x, 0, zb - 0.03], [k * (x - 0.015), seat * 0.6, zb + 0.03], [k * (x - 0.015), seat + 0.02, zb + 0.035], [k * (x - 0.02), h * 0.8, zb + 0.005], [k * (x - 0.025), h - 0.02, zb - 0.03]], 18), (t) => 0.012 + 0.006 * Math.sin(Math.PI * Math.min(1, t * 1.15)), { seg: 10 })
      b.box(s.mat, s.color, k * (x - 0.02) - 0.008, seat - 0.07, zb + 0.04, k * (x - 0.02) + 0.008, seat - 0.02, z - 0.02, { grain: 2 })
    }
    b.box(s.mat, s.color, -x + 0.03, seat - 0.07, z - 0.03, x - 0.03, seat - 0.02, z - 0.012, { grain: 0 })
    b.box(s.mat, s.color, -x + 0.03, seat - 0.07, zb + 0.028, x - 0.03, seat - 0.02, zb + 0.046, { grain: 0 })
  })
  b.cushion('fabric', f.color ? P.linen : '#b9ada0', -x + 0.002, seat - 0.022, zb + 0.03, x - 0.002, seat + 0.018, z + 0.012, { r: 0.018, corner: 0.045, bulge: 0.012 })
  bentPanel(b, s.mat, s.color, w - 0.08, 0.016, zb + 0.016, 0.045, [[h - 0.2, 0.012, 0], [h - 0.19, 0.002, 0.002], [h - 0.03, 0.002, 0.035], [h - 0.004, 0.016, 0.04], [h, 0.03, 0.041]])
  f.slot({ level: 0, x0: -x + 0.05, x1: x - 0.05, z0: zb + 0.09, z1: z - 0.03, y: seat + 0.025, h: 0.4, open: true })
  f.hit = [[-w / 2, 0, -d / 2, w / 2, seat + 0.03, d / 2], [-w / 2, 0, -d / 2, w / 2, h, -d / 2 + 0.13]]
}

function stool(f) {
  const { b, w, d, h } = f
  const s = f.finish('wood', P.oak), r = Math.min(w, d) / 2
  b.lathe(s.mat, s.color, [[0, h - 0.034], [r - 0.02, h - 0.034], [r, h - 0.02], [r, h - 0.008], [r - 0.012, h], [0, h - 0.004]], { seg: 40 })
  b.ao((_, y) => 0.6 + 0.4 * (1 - y / h), () => {
    for (let i = 0; i < 4; i++) {
      const a = Math.PI / 4 + i * HALF_PI, c = Math.cos(a), n = Math.sin(a)
      b.rod(s.mat, s.color, [c * r * 0.98, 0, n * r * 0.98], [c * r * 0.66, h - 0.03, n * r * 0.66], 0.011, 0.016)
    }
    b.lathe(s.mat, s.color, [[r * 0.78, h * 0.34], [r * 0.8, h * 0.36], [r * 0.78, h * 0.38], [r * 0.76, h * 0.36], [r * 0.78, h * 0.34]], { seg: 32, crease: 0 })
  })
  f.slot({ level: 0, x0: -r * 0.6, x1: r * 0.6, z0: -r * 0.6, z1: r * 0.6, y: h, h: 0.4, open: true })
}

function deskChair(f) {
  const { b, w, d, h } = f
  const seat = Math.min(0.48, h * 0.5), R = Math.min(w, d) / 2 - 0.02
  const s = f.finish('fabric', '#55585c')
  b.ao((_, y) => 0.45 + 0.55 * Math.min(1, y / seat), () => {
    for (let i = 0; i < 5; i++) {
      const a = i / 5 * Math.PI * 2 + 0.3, c = Math.cos(a), n = Math.sin(a)
      b.rod('satin', P.black, [c * 0.02, 0.1, n * 0.02], [c * R * 0.94, 0.068, n * R * 0.94], 0.024, 0.014, { seg: 10 })
      for (const k of [-0.014, 0.014]) {
        const x = c * R - n * k, z = n * R + c * k
        b.rod('satin', '#18181a', [x - n * 0.008, 0.027, z + c * 0.008], [x + n * 0.008, 0.027, z - c * 0.008], 0.027, 0.027, { seg: 14 })
      }
    }
    b.cyl('chrome', P.steel, 0, 0.09, seat - 0.12, 0, 0.014, 0.014)
    b.cyl('satin', P.black, 0, 0.08, seat * 0.55, 0, 0.026, 0.024)
    b.box('satin', P.black, -0.11, seat - 0.12, -0.13, 0.11, seat - 0.085, 0.11, { r: 0.01 })
  })
  const x = w / 2 - 0.068, zb = -d / 2 + 0.098
  b.cushion(s.mat, s.color, -x, seat - 0.09, -d / 2 + 0.05, x, seat, d / 2 - 0.02, { r: 0.04, corner: 0.09, bulge: 0.016 })
  // 靠背: 网面 + 边框
  b.tube('satin', P.black, curve([[0, seat - 0.1, -0.08], [0, seat - 0.09, zb - 0.03], [0, seat + 0.06, zb - 0.062], [0, h * 0.72, zb - 0.054]], 12), 0.018, { seg: 10 })
  bentPanel(b, s.mat, s.color, x * 1.85, 0.03, zb, 0.05, [[seat + 0.09, 0.05, -0.005], [seat + 0.12, 0.012, -0.012], [seat + 0.24, 0.002, -0.018], [h - 0.12, 0.006, 0.01], [h - 0.03, 0.03, 0.028], [h, 0.075, 0.032]])
  for (const k of [-1, 1]) {
    b.tube('satin', P.black, curve([[k * x * 0.7, seat - 0.07, -0.02], [k * (x + 0.03), seat - 0.03, -0.02], [k * (x + 0.032), seat + 0.17, -0.02]], 8), 0.012)
    b.cushion('satin', P.black, k * (x + 0.032) - 0.034, seat + 0.165, -0.14, k * (x + 0.032) + 0.034, seat + 0.195, 0.12, { r: 0.013, corner: 0.03, bulge: 0.002 })
  }
  f.hit = [[-w / 2, 0, -d / 2, w / 2, seat + 0.02, d / 2], [-w / 2, 0, -d / 2, w / 2, h, -d / 2 + 0.17]]
}

const GREENS = ['#55753c', '#476634', '#648547', '#3d5a30']

export function plant(f) {
  const { b, h, name } = f
  const spread = Math.max(f.w, f.d) / 2
  const small = h < 0.42
  const potH = small ? h * 0.42 : Math.min(0.36, h * 0.34), potR = Math.min(spread * 0.62, small ? 0.09 : 0.17)
  const pot = f.finish('satin', ['#e8e2d6', '#8c8f8a', '#b98a68'][f.id % 3])
  b.lathe(pot.mat, pot.color, [[0, 0], [potR * 0.74, 0], [potR * 0.8, 0.008], [potR * 0.97, potH * 0.82], [potR, potH - 0.004], [potR - 0.004, potH], [potR - 0.014, potH - 0.002], [potR * 0.86, potH - 0.035], [0, potH - 0.035]], { seg: 36 })
  b.ao(0.6, () => b.lathe('matte', '#3b2f27', [[potR * 0.88, potH - 0.034], [potR * 0.5, potH - 0.024], [0, potH - 0.028]], { seg: 20 }))
  const y0 = potH - 0.03, seed = f.id * 13.7
  const rnd = (i, k) => hash(seed + i * 7.31 + k * 3.77)
  const green = (i) => GREENS[Math.floor(rnd(i, 9) * GREENS.length)]
  // 叶子越靠近植株中心、越靠下越暗
  const dark = (x, y, z) => 0.55 + 0.45 * Math.min(1, Math.hypot(x, z) / spread * 0.7 + (y - y0) / (h - y0) * 0.6)

  b.ao(dark, () => {
    if (/仙人|多肉/.test(name)) {
      const n = small ? 5 : 3, r0 = potR * (small ? 0.34 : 0.42)
      for (let i = 0; i < n; i++) {
        const a = i / n * 6.283 + seed, R = i ? potR * 0.46 : 0, ph = (h - y0) * (i ? 0.45 + 0.3 * rnd(i, 1) : 1), r = r0 * (i ? 0.75 : 1)
        b.lathe('satin', green(i), [[r * 0.7, 0], [r, ph * 0.3], [r, ph * 0.7], [r * 0.72, ph * 0.9], [r * 0.3, ph * 0.985], [0, ph]], { x: Math.cos(a) * R, y: y0, z: Math.sin(a) * R, seg: 14 })
      }
    } else if (/龟背|滴水观音|天堂鸟|芭蕉/.test(name)) {
      const n = 11
      for (let i = 0; i < n; i++) {
        const a = i * 2.4 + seed, t = (i + 0.5) / n, reach = spread * (0.35 + 0.35 * (1 - t) + 0.12 * rnd(i, 2)), top = y0 + (h - y0) * (0.42 + 0.5 * t)
        const x = Math.cos(a) * reach, z = Math.sin(a) * reach
        b.tube('satin', '#5a7a42', curve([[Math.cos(a) * 0.02, y0, Math.sin(a) * 0.02], [x * 0.35, y0 + (top - y0) * 0.6, z * 0.35], [x, top, z]], 8), (k) => 0.006 - 0.0025 * k, { seg: 6 })
        const len = 0.2 + 0.09 * rnd(i, 3)
        b.at(x, top, z, [0, -a, (rnd(i, 4) - 0.5) * 0.3], () => b.leaf(green(i), len, len * 0.92, 0.15, 0.95, { n: 10, notch: /龟背/.test(name) ? 0.42 : 0 }))
      }
    } else if (/兰|蕨|草|韭/.test(name)) {
      const n = small ? 30 : 48
      for (let i = 0; i < n; i++) {
        const a = i * 2.4 + seed, t = (i + 0.5) / n, lift = 1.52 - 0.85 * t, droop = 0.9 + 1.2 * t, end = lift - droop
        const rise = (1 - Math.cos(lift) - (end > 0 ? 1 - Math.cos(end) : 0)) / droop, run = (Math.sin(lift) - Math.sin(end)) / droop
        const len = Math.min((h - y0) * (1 - 0.5 * t) / rise, spread * 1.02 / run) * (0.82 + 0.18 * rnd(i, 1))
        b.at(Math.cos(a) * potR * 0.3 * t, y0, Math.sin(a) * potR * 0.3 * t, [0, -a, 0], () => b.leaf(green(i), len, small ? 0.02 : 0.03, lift, droop, { n: 8 }))
      }
    } else if (/绿萝|铜钱|网纹|薄荷/.test(name) || small) {
      const n = 26, size = Math.min(0.12, (h - y0) * 0.42, spread * 0.62)
      for (let i = 0; i < n; i++) {
        const a = i * 2.4 + seed, t = (i + 0.5) / n, out = Math.min(potR * 1.2, spread - size * 0.75) * Math.sqrt(t), up = (h - y0 - size * 0.12) * (1 - 0.62 * t * t) * (0.86 + 0.14 * rnd(i, 1))
        const x = Math.cos(a) * out, z = Math.sin(a) * out
        b.tube('satin', '#6b8a4c', curve([[x * 0.15, y0, z * 0.15], [x * 0.5, y0 + up * 0.65, z * 0.5], [x, y0 + up, z]], 6), 0.0016, { seg: 5 })
        const len = size * (0.8 + 0.3 * rnd(i, 3))
        b.at(x, y0 + up, z, [0, -a + (rnd(i, 5) - 0.5) * 0.7, (rnd(i, 4) - 0.5) * 0.35], () => b.leaf(green(i), len, len * 0.74, 0.12 - 0.3 * t, 0.85, { n: 7 }))
      }
    } else {
      // 默认: 主干 + 错落的椭圆叶 (橡皮树/琴叶榕那一类)
      const stems = h > 0.9 ? 3 : 2
      let k = 0
      for (let j = 0; j < stems; j++) {
        const a0 = j / stems * 6.283 + seed, lean = spread * 0.32, topY = y0 + (h - y0) * (0.94 - 0.2 * j)
        const path = curve([[Math.cos(a0) * 0.02, y0, Math.sin(a0) * 0.02], [Math.cos(a0) * lean * 0.5, y0 + (topY - y0) * 0.5, Math.sin(a0) * lean * 0.5], [Math.cos(a0 + 0.5) * lean, topY, Math.sin(a0 + 0.5) * lean]], 14)
        b.tube('satin', '#6b5a43', path, (t) => 0.011 - 0.006 * t, { seg: 7 })
        const leaves = Math.round((topY - y0) / 0.042)
        for (let i = 2; i < leaves; i++) {
          const p = path[Math.min(path.length - 1, Math.round(i / leaves * (path.length - 1)))], a = i * 2.4 + a0
          const len = (0.11 + 0.07 * rnd(++k, 1)) * (i / leaves > 0.85 ? 0.7 : 1) * Math.min(1.15, spread / 0.2)
          const up = i / leaves
          b.at(p[0], p[1] + (rnd(k, 2) - 0.5) * 0.02, p[2], [0, -a, 0], () => b.leaf(green(k), len, len * 0.52, 0.35 + up * 0.7, 0.9 + rnd(k, 3) * 0.4, { n: 6 }))
        }
      }
    }
  })
  f.hit = [[-potR, 0, -potR, potR, potH, potR], [-spread * 0.8, potH, -spread * 0.8, spread * 0.8, h, spread * 0.8]]
}
