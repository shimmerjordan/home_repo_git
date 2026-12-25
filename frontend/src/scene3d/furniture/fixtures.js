// 电器和洁具。坐标约定同 cases.js。
import { curve, ellipse, roundRect } from '../geom.js'
import { P, inside, onlyFrom } from './kit.js'

const HALF_PI = Math.PI / 2
const at = (ring, y) => ring.map(([x, z]) => [x, y, z])

// 水龙头: 底座 + 弯管 + 把手, 水口朝 +z。
function faucet(b, x, y, z, height, reach) {
  b.at(x, y, z, 0, () => {
    b.lathe('chrome', P.steel, [[0.024, 0], [0.024, 0.006], [0.015, 0.012], [0.014, 0.05], [0, 0.05]], { seg: 20 })
    b.tube('chrome', P.steel, curve([[0, 0.04, 0], [0, height * 0.7, 0], [0, height, reach * 0.28], [0, height * 0.99, reach * 0.75], [0, height * 0.82, reach]], 18), 0.0105, { seg: 12 })
    b.rod('chrome', P.steel, [0.012, 0.036, 0], [0.056, 0.05, 0.006], 0.0055, 0.0045, { seg: 8 })
  })
}

// 往下凹的盆: 从盆沿往里收到盆底, 里面是朝上的面。
function basin(b, mat, color, ring, y, depth, { rim = 0.012, taper = 0.12, n = 7 } = {}) {
  const c = ring.reduce((s, [x, z]) => [s[0] + x / ring.length, s[1] + z / ring.length], [0, 0])
  const shrink = (k) => ring.map(([x, z]) => [c[0] + (x - c[0]) * k, c[1] + (z - c[1]) * k])
  const rings = [at(ring, y)]
  for (let i = 1; i <= n; i++) {
    const a = i / n * HALF_PI
    rings.push(at(shrink(1 - taper * (1 - Math.cos(a)) - rim * Math.min(1, i)), y - depth * Math.sin(a) ** 0.9))
  }
  for (const k of [0.6, 0.3, 0.05]) rings.push(at(shrink(k * (1 - taper)), y - depth - 0.003 * (1 - k)))
  // 圈是从上往下排的, 正好让面朝里
  b.ao((_, py) => 0.55 + 0.45 * Math.max(0, 1 - (y - py) / depth), () => b.loft(mat, color, rings, { capTop: true, flip: false }))
}

export function fridge(f) {
  const { b, w, h, d } = f
  const s = f.finish('metal', '#b4b7ba'), side = f.color ? s : { mat: 'satin', color: '#8f9295' }
  const n = Math.max(1, f.levels || 4), foot = 0.035, t = 0.05, zf = d / 2 - t
  const cut = n >= 3 ? Math.max(1, Math.round(n * 0.4)) * h / n : h * 0.38
  const x0 = -w / 2, x1 = w / 2, wall = 0.045
  const dark = inside(-d / 2, zf, 0.5)
  // 箱体 + 白色内胆
  b.ao(0.4, () => b.box('satin', P.black, x0 + 0.02, 0, -d / 2 + 0.05, x1 - 0.02, foot, zf - 0.03))
  for (const k of [-1, 1]) b.box(side.mat, side.color, k > 0 ? x1 - 0.012 : x0, foot, -d / 2, k > 0 ? x1 : x0 + 0.012, h, zf - 0.004, { r: 0.004 })
  b.box(side.mat, side.color, x0 + 0.012, h - 0.012, -d / 2, x1 - 0.012, h, zf - 0.004, { r: 0.004 })
  b.box(side.mat, side.color, x0 + 0.012, foot, -d / 2, x1 - 0.012, h - 0.012, -d / 2 + 0.012)
  b.ao(onlyFrom(0, 1, dark), () => b.box('paint', '#f2f4f4', x0 + 0.012, foot, -d / 2 + 0.012, x0 + wall, h - 0.012, zf - 0.006))
  b.ao(onlyFrom(0, -1, dark), () => b.box('paint', '#f2f4f4', x1 - wall, foot, -d / 2 + 0.012, x1 - 0.012, h - 0.012, zf - 0.006))
  b.ao(dark, () => {
    b.box('paint', '#f2f4f4', x0 + wall, foot, -d / 2 + 0.012, x1 - wall, h - 0.012, -d / 2 + 0.05)
    b.box('paint', '#f2f4f4', x0 + wall, foot, -d / 2 + 0.05, x1 - wall, foot + 0.03, zf - 0.006)
    b.box('paint', '#f2f4f4', x0 + wall, h - 0.045, -d / 2 + 0.05, x1 - wall, h - 0.012, zf - 0.006)
    b.box('paint', '#f2f4f4', x0 + wall, cut - 0.02, -d / 2 + 0.05, x1 - wall, cut, zf - 0.006)
    for (let i = 1; i < n; i++) {
      const y = i * h / n
      if (Math.abs(y - cut) < 0.03) continue
      b.box('gloss', '#c9d6d6', x0 + wall + 0.002, y - 0.006, -d / 2 + 0.055, x1 - wall - 0.002, y, zf - 0.05, { r: 0.002 })
      b.box('satin', '#e7eaea', x0 + wall + 0.002, y - 0.012, zf - 0.05, x1 - wall - 0.002, y + 0.008, zf - 0.04, { r: 0.003 })
    }
  })
  // 门: 上冷藏下冷冻, 宽机型做成对开
  const wide = w >= 0.85, gap = 0.004
  const leafs = wide ? [[x0, -gap / 2, true], [gap / 2, x1, false]] : [[x0, x1, false]]
  for (const [y0, y1] of [[foot + 0.006, cut - 0.014], [cut - 0.008, h]]) {
    for (const [a, c, left] of leafs) {
      f.mover('swing', [left ? a : c, 0, zf], left ? -1.7 : 1.7, (m) => {
        m.box(s.mat, s.color, a, y0, zf, c, y1, d / 2, { r: 0.007, grain: 1 })
        m.box('satin', '#6d7073', a + 0.004, y0 + 0.004, zf - 0.006, c - 0.004, y1 - 0.004, zf + 0.001, { r: 0.002 })
        m.ao(0.7, () => {
          m.box('paint', '#f2f4f4', a + 0.03, y0 + 0.03, zf - 0.03, c - 0.03, y1 - 0.03, zf - 0.004, { r: 0.008 })
          for (let y = y0 + 0.08; y < y1 - 0.22; y += 0.27) m.box('gloss', '#dfe7e7', a + 0.045, y, zf - 0.105, c - 0.045, y + 0.07, zf - 0.03, { r: 0.006 })
        })
        const hx = left ? c - 0.035 : a + 0.035, mid = y0 < cut - 0.05 ? y1 - Math.min(0.5, (y1 - y0) * 0.55) : y0 + 0.05
        const len = Math.min(0.45, (y1 - y0) * 0.5)
        m.rod('chrome', '#a9adb0', [hx, mid, d / 2 + 0.032], [hx, mid + len, d / 2 + 0.032], 0.0085, 0.0085, { seg: 12 })
        for (const k of [0.08, 0.92]) m.rod('chrome', '#a9adb0', [hx, mid + len * k, d / 2 - 0.002], [hx, mid + len * k, d / 2 + 0.032], 0.006, 0.006, { seg: 8, caps: false })
      })
    }
  }
  for (let i = 1; i <= n; i++) {
    const y = i === 1 ? foot + 0.03 : (i - 1) * h / n, top = i === n ? h - 0.05 : i * h / n - 0.015
    f.slot({ level: i, x0: x0 + wall + 0.015, x1: x1 - wall - 0.015, z0: -d / 2 + 0.06, z1: zf - 0.12, y, h: top - y })
  }
  f.slot({ level: 99, x0: x0 + 0.04, x1: x1 - 0.04, z0: -d / 2 + 0.04, z1: zf - 0.02, y: h, h: 0.3, open: true, spare: true })
  f.lift = foot + 0.03
}

export function washer(f) {
  const { b, w, h, d, name } = f
  const s = f.finish('paint', P.ceramic), zf = d / 2 - 0.018, top = h - 0.02
  if (/波轮|上开/.test(name)) return topLoader(f)
  const r = Math.min(w * 0.31, h * 0.25), cy = h * 0.46
  // 机身正面挖个圆洞, 看得见滚筒
  b.box(s.mat, s.color, -w / 2, 0.02, -d / 2, -w / 2 + 0.012, top, zf); b.box(s.mat, s.color, w / 2 - 0.012, 0.02, -d / 2, w / 2, top, zf)
  b.box(s.mat, s.color, -w / 2 + 0.012, 0.02, -d / 2, w / 2 - 0.012, top, -d / 2 + 0.012)
  b.box(s.mat, s.color, -w / 2, top, -d / 2, w / 2, h, d / 2 - 0.004, { r: 0.007 })
  b.ao(0.4, () => { for (const k of [-1, 1]) for (const q of [-1, 1]) b.cyl('satin', P.black, k * (w / 2 - 0.06), 0, 0.022, q * (d / 2 - 0.07), 0.02) })
  const y0 = 0.022, y1 = h - 0.13
  const frame = roundRect(w - 0.002, y1 - y0, 0.006, 3).map(([x, y]) => [x, y + (y0 + y1) / 2])
  const N = 64, polar = (rad, z) => Array.from({ length: N }, (_, i) => { const a = i / N * 6.28318; return [Math.cos(a) * rad, cy + Math.sin(a) * rad, z] })
  const edge = Array.from({ length: N }, (_, i) => {      // 方框边上按角度取点, 和圆洞一一对应
    const a = i / N * 6.28318, c = Math.cos(a), q = Math.sin(a)
    let best = 9
    frame.forEach((p, k) => {
      const [x1, v1] = p, [x2, v2] = frame[(k + 1) % frame.length], ex = x2 - x1, ey = v2 - v1
      const den = c * ey - q * ex
      if (Math.abs(den) < 1e-9) return
      const t = (x1 * ey - (v1 - cy) * ex) / den, u = (x1 * q - (v1 - cy) * c) / den
      if (t > 0 && u >= -1e-6 && u <= 1 + 1e-6) best = Math.min(best, t)
    })
    return [c * best, cy + q * best, zf + 0.018]
  })
  b.loft(s.mat, s.color, [polar(r + 0.012, zf + 0.018), edge])
  b.ao(0.75, () => b.loft(s.mat, s.color, [polar(r + 0.004, zf - 0.02), polar(r + 0.008, zf + 0.012), polar(r + 0.012, zf + 0.018)]))
  b.ao((x, y, z) => 0.18 + 0.5 * Math.max(0, (z + 0.1) / (d / 2 + 0.1)), () => {
    b.loft('metal', '#a8abad', [polar(r * 0.98, -d * 0.18), polar(r, -d * 0.1), polar(r, zf - 0.03), polar(r + 0.004, zf - 0.02)])
    b.loft('metal', '#8f9294', [polar(r * 0.02, -d * 0.18), polar(r * 0.98, -d * 0.18)])
  })
  // 控制面板
  b.box(s.mat, s.color, -w / 2, y1 + 0.003, zf, w / 2, top, d / 2, { r: 0.004 })
  b.box('gloss', '#15171a', -0.02, y1 + 0.03, d / 2 - 0.001, w / 2 - 0.05, y1 + 0.078, d / 2 + 0.0015, { r: 0.001 })
  b.box('paint', '#e4e4e0', -w / 2 + 0.03, y1 + 0.022, d / 2 - 0.001, -w / 2 + 0.19, y1 + 0.086, d / 2 + 0.002, { r: 0.0015 })
  b.at(-w / 2 + 0.25, y1 + 0.054, d / 2, [HALF_PI, 0, 0], () => b.lathe('chrome', P.steel, [[0.026, 0], [0.026, 0.012], [0.023, 0.016], [0, 0.016]], { seg: 28 }))
  // 门: 镀铬圈 + 深色玻璃
  f.mover('swing', [-r - 0.03, 0, d / 2], -1.9, (m) => {
    const ring = (rad, z) => polar(rad, d / 2 + z)
    m.loft('chrome', '#b9bdc0', [ring(r + 0.028, 0.001), ring(r + 0.028, 0.012), ring(r + 0.02, 0.022), ring(r - 0.012, 0.022), ring(r - 0.02, 0.012)], { flip: true })
    m.loft('gloss', '#1c2023', [ring(r - 0.018, 0.012), ring(r * 0.7, 0.026), ring(r * 0.35, 0.034), ring(r * 0.02, 0.036)], { flip: true })
    m.box('satin', '#3c3f42', r + 0.004, cy - 0.035, d / 2 + 0.012, r + 0.026, cy + 0.035, d / 2 + 0.03, { r: 0.005 })
  })
  f.slot({ level: 1, x0: -r * 0.6, x1: r * 0.6, z0: -d * 0.12, z1: zf - 0.06, y: cy - r + 0.02, h: r * 1.4, bin: true })
  f.slot({ level: 99, x0: -w / 2 + 0.04, x1: w / 2 - 0.04, z0: -d / 2 + 0.04, z1: d / 2 - 0.05, y: h, h: 0.4, open: true, spare: true })
}

function topLoader(f) {
  const { b, w, h, d } = f
  const s = f.finish('paint', P.ceramic)
  const top = h - 0.085, back = -d / 2 + 0.14
  b.ao(0.4, () => { for (const k of [-1, 1]) for (const q of [-1, 1]) b.cyl('satin', P.black, k * (w / 2 - 0.06), 0, 0.022, q * (d / 2 - 0.06), 0.02) })
  b.box(s.mat, s.color, -w / 2, 0.02, -d / 2, w / 2, top, d / 2, { r: 0.018 })
  b.box(s.mat, s.color, -w / 2, top - 0.01, -d / 2, w / 2, h, back, { r: 0.012 })
  b.box('gloss', '#1a1d20', -w / 2 + 0.05, top + 0.022, back - 0.001, w / 2 - 0.05, h - 0.018, back + 0.002, { r: 0.001 })
  f.mover('swing', [0, top + 0.004, back + 0.01], [-1.3, 0, 0], (m) => {
    m.box('gloss', '#2a2f33', -w / 2 + 0.02, top - 0.002, back + 0.01, w / 2 - 0.02, top + 0.013, d / 2 - 0.02, { r: 0.005 })
  })
  f.slot({ level: 1, x0: -w * 0.3, x1: w * 0.3, z0: -d * 0.2, z1: d * 0.3, y: h * 0.4, h: h * 0.5, bin: true })
}

function burner(b, x, y, z, r) {
  b.lathe('satin', '#1b1c1e', [[r, 0], [r, 0.006], [r * 0.8, 0.01], [r * 0.5, 0.01], [r * 0.5, 0.016], [r * 0.2, 0.02], [0, 0.02]], { x, y, z, seg: 32 })
  for (let i = 0; i < 4; i++) {
    const a = i * HALF_PI + Math.PI / 4, c = Math.cos(a), n = Math.sin(a), R = r * 1.45
    b.tube('satin', '#26272a', [[x + c * r * 0.4, y + 0.034, z + n * r * 0.4], [x + c * R * 0.92, y + 0.034, z + n * R * 0.92], [x + c * R, y + 0.028, z + n * R], [x + c * R, y, z + n * R]], 0.0048, { seg: 6 })
  }
  b.at(x, y + 0.03, z, 0, () => b.lathe('satin', '#26272a', [[r * 1.02, 0], [r * 1.02, 0.007], [r * 0.93, 0.007], [r * 0.93, 0], [r * 1.02, 0]], { seg: 32 }))
}

export function stove(f) {
  const { b, w, h, d } = f
  const oven = h > 0.5, base = oven ? h - 0.045 : 0, top = oven ? h - 0.012 : Math.min(h, 0.075), s = f.finish('metal', '#9ea1a4')
  if (oven) {
    // 外壳四面围出炉腔, 里面是深色内胆和一层烤网
    const zf = d / 2 - 0.03, xi = w / 2 - 0.05, lip = h - 0.15
    for (const k of [-1, 1]) b.box(s.mat, s.color, k < 0 ? -w / 2 : xi, 0.06, -d / 2, k < 0 ? -xi : w / 2, h - 0.03, zf, { r: 0.004 })
    b.box(s.mat, s.color, -xi, lip, -d / 2, xi, h - 0.03, zf)
    b.box(s.mat, s.color, -xi, 0.06, -d / 2, xi, 0.12, zf)
    b.ao((x, y, z) => 0.35 + 0.5 * Math.max(0, (z + d / 2) / d), () => {
      b.box('satin', P.char, -xi, 0.12, -d / 2, xi, lip, -d / 2 + 0.01)
      for (const k of [-1, 1]) b.box('satin', P.char, k < 0 ? -xi : xi - 0.004, 0.12, -d / 2 + 0.01, k < 0 ? -xi + 0.004 : xi, lip, zf - 0.004)
      b.box('satin', P.char, -xi, 0.12, -d / 2 + 0.01, xi, 0.124, zf - 0.004)
      b.box('satin', P.char, -xi, lip - 0.004, -d / 2 + 0.01, xi, lip, zf - 0.004)
      for (let i = 0; i < 9; i++) { const z = -d / 2 + 0.04 + (d - 0.12) * i / 8; b.rod('chrome', P.steel, [-xi + 0.004, 0.155, z], [xi - 0.004, 0.155, z], 0.0025, 0.0025, { seg: 6, caps: false }) }
    })
    b.ao(0.4, () => b.box('satin', P.black, -w / 2 + 0.02, 0, -d / 2 + 0.03, w / 2 - 0.02, 0.06, d / 2 - 0.07))
    f.mover('swing', [0, 0.1, d / 2 - 0.03], [1.25, 0, 0], (m) => {
      m.box(s.mat, s.color, -w / 2 + 0.003, 0.1, d / 2 - 0.029, w / 2 - 0.003, h - 0.15, d / 2, { r: 0.005 })
      m.box('gloss', '#111315', -w / 2 + 0.06, 0.17, d / 2 - 0.001, w / 2 - 0.06, h - 0.24, d / 2 + 0.002, { r: 0.001 })
      m.rod('chrome', P.steel, [-w / 2 + 0.06, h - 0.19, d / 2 + 0.035], [w / 2 - 0.06, h - 0.19, d / 2 + 0.035], 0.009, 0.009, { seg: 12 })
      for (const k of [-1, 1]) m.rod('chrome', P.steel, [k * (w / 2 - 0.1), h - 0.19, d / 2], [k * (w / 2 - 0.1), h - 0.19, d / 2 + 0.035], 0.006, 0.006, { caps: false })
    })
    b.box('gloss', '#15171a', -w / 2 + 0.003, h - 0.14, d / 2 - 0.029, w / 2 - 0.003, h - 0.045, d / 2, { r: 0.003 })
    f.slot({ level: 1, x0: -w / 2 + 0.06, x1: w / 2 - 0.06, z0: -d / 2 + 0.05, z1: d / 2 - 0.08, y: 0.16, h: h * 0.5 })
  }
  b.box('metal', '#8d9093', -w / 2 + 0.01, base, -d / 2 + 0.01, w / 2 - 0.01, base + (top - base) * 0.6, d / 2 - 0.01)
  b.box('gloss', '#131416', -w / 2, top - 0.012, -d / 2, w / 2, top, d / 2, { r: 0.004 })
  for (const k of w > 0.42 ? [-1, 1] : [0]) burner(b, k * w * 0.25, top, -d * 0.05, Math.min(0.062, w * 0.1))
  for (const k of [-1, 1]) {
    if (oven) b.at(k * w * 0.2, h - 0.093, d / 2, [HALF_PI, 0, 0], () => b.lathe('chrome', P.steel, [[0.021, 0], [0.019, 0.022], [0, 0.022]], { seg: 24 }))
    else b.lathe('chrome', P.steel, [[0.019, 0], [0.017, 0.016], [0, 0.016]], { x: k * 0.05, y: top, z: d / 2 - 0.045, seg: 24 })
  }
}

export function sink(f) {
  const { b, w, h, d, name, room } = f
  const kitchen = /厨|菜|水槽/.test(name + room)
  const slab = 0.03, top = h - slab, plinth = 0.1, zf = d / 2 - 0.03
  const s = f.finish(kitchen ? 'paint' : 'wood', kitchen ? P.sage : P.oak)
  b.box(s.mat, s.color, -w / 2, plinth, -d / 2, -w / 2 + 0.018, top, zf, { grain: 1 })
  b.box(s.mat, s.color, w / 2 - 0.018, plinth, -d / 2, w / 2, top, zf, { grain: 1 })
  b.box(s.mat, s.color, -w / 2 + 0.018, plinth, -d / 2, w / 2 - 0.018, plinth + 0.018, zf, { grain: 0 })
  b.ao(0.4, () => {
    b.box('paint', P.inner, -w / 2 + 0.018, plinth, -d / 2, w / 2 - 0.018, top, -d / 2 + 0.008)
    b.box('satin', P.char, -w / 2 + 0.01, 0, -d / 2 + 0.03, w / 2 - 0.01, plinth, zf - 0.05)
  })
  const n = w <= 0.5 ? 1 : 2, dw = w / n
  for (let i = 0; i < n; i++) {
    const a = -w / 2 + i * dw + 0.002, c = a + dw - 0.004, left = n === 1 || i === 0
    f.mover('swing', [left ? a : c, 0, zf], left ? -1.85 : 1.85, (m) => {
      m.box(s.mat, s.color, a, plinth + 0.003, zf, c, top - 0.022, zf + 0.018, { grain: 1 })
      if (!kitchen) m.rod('metal', P.black, [left ? c - 0.03 : a + 0.03, h * 0.52, zf + 0.04], [left ? c - 0.03 : a + 0.03, h * 0.68, zf + 0.04], 0.0045, 0.0045, { seg: 8 })
    })
  }
  // 台面按盆口挖空: 前后左右四条石材拼出来
  const bw = Math.min(w - 0.12, kitchen ? 0.62 : 0.5), bd = d - (kitchen ? 0.17 : 0.18), bz = 0.02
  const stone = (x0, z0, x1, z1) => b.box('stone', '#e9e6e1', x0, top, z0, x1, h, z1, { r: 0.004, grain: 0 })
  stone(-w / 2, -d / 2, w / 2, bz - bd / 2); stone(-w / 2, bz + bd / 2, w / 2, d / 2)
  stone(-w / 2, bz - bd / 2, -bw / 2, bz + bd / 2); stone(bw / 2, bz - bd / 2, w / 2, bz + bd / 2)
  const rr = kitchen ? 0.03 : 0.1
  const lip = roundRect(bw - 0.03, bd - 0.03, rr, 8, 0, bz)
  const mat = kitchen ? 'metal' : 'gloss', color = kitchen ? '#b3b6b9' : P.ceramic
  b.loft(mat, color, [at(roundRect(bw + 0.02, bd + 0.02, 0.012, 8, 0, bz), h + 0.0005), at(roundRect(bw + 0.012, bd + 0.012, 0.012, 8, 0, bz), h + 0.004), at(lip, h + 0.004)], { flip: false })
  basin(b, mat, color, lip, h + 0.004, kitchen ? 0.19 : 0.13, { taper: kitchen ? 0.06 : 0.3, rim: 0.01 })
  b.lathe('chrome', P.steel, [[0.026, 0], [0.024, 0.004], [0, 0.002]], { x: 0, y: h - (kitchen ? 0.188 : 0.128), z: bz, seg: 20 })
  faucet(b, 0, h, -d / 2 + 0.055, kitchen ? 0.3 : 0.19, bd * 0.42 + 0.03)
  f.slot({ level: 1, x0: -w / 2 + 0.03, x1: w / 2 - 0.03, z0: -d / 2 + 0.02, z1: zf - 0.02, y: plinth + 0.018, h: h * 0.4 })
  f.slot({ level: 99, x0: bw / 2 + 0.02, x1: w / 2 - 0.02, z0: -d / 2 + 0.03, z1: d / 2 - 0.04, y: h, h: 0.4, open: true, spare: true })
  f.lift = plinth + 0.018
}

export function toilet(f) {
  const { b, w, h, d } = f
  const s = f.finish('gloss', P.ceramic), z0 = -d / 2, seat = Math.min(0.41, h * 0.56), tank = 0.17
  // 座体: 椭圆截面一圈圈往上长, 底小口大
  const cz = z0 + tank + (d - tank) * 0.53, ry = (d - tank) / 2 + 0.02, rx = w / 2 - 0.02
  const rows = [[0, 0.62, 0.7, -0.03], [0.02, 0.62, 0.7, -0.03], [seat * 0.4, 0.6, 0.68, -0.03], [seat * 0.66, 0.78, 0.84, -0.01], [seat * 0.86, 0.97, 0.98, 0], [seat - 0.03, 1, 1, 0]]
  b.ao((_, y) => 0.5 + 0.5 * Math.min(1, y / seat), () =>
    b.loft(s.mat, s.color, rows.map(([y, kx, kz, dz]) => at(ellipse(rx * kx, ry * kz, 40, 0, cz + dz), y)), { capTop: true }))
  b.ao(0.6, () => b.box(s.mat, s.color, -w * 0.3, 0, z0 + 0.02, w * 0.3, seat - 0.03, cz - ry * 0.4, { r: 0.02 }))
  // 座圈 + 盖子
  b.loft('paint', P.ceramic, [[1.02, 0], [1.03, 0.008], [1.02, 0.016]].map(([k, y]) => at(ellipse(rx * k, ry * k, 40, 0, cz), seat - 0.028 + y)), { capTop: true })
  f.mover('swing', [0, seat, z0 + tank + 0.02], [-1.62, 0, 0], (m) =>
    m.loft('paint', P.ceramic, [[1, 0], [1.02, 0.006], [1.01, 0.014], [0.94, 0.02], [0.5, 0.024], [0.05, 0.025]].map(([k, y]) => at(ellipse(rx * k, ry * k, 40, 0, cz), seat - 0.01 + y)), { capTop: true, capBottom: true }))
  // 水箱
  b.box(s.mat, s.color, -w / 2, seat - 0.05, z0, w / 2, h - 0.03, z0 + tank, { r: 0.022 })
  b.box(s.mat, s.color, -w / 2 - 0.006, h - 0.032, z0 - 0.002, w / 2 + 0.006, h, z0 + tank + 0.008, { r: 0.011 })
  b.lathe('chrome', P.steel, [[0.024, 0], [0.024, 0.004], [0.02, 0.006], [0, 0.005]], { x: 0, y: h, z: z0 + tank / 2, seg: 24 })
  f.slot({ level: 0, x0: -w / 2 + 0.03, x1: w / 2 - 0.03, z0: z0 + 0.03, z1: z0 + tank - 0.02, y: h, h: 0.3, open: true })
  f.hit = [[-w / 2, 0, z0, w / 2, seat + 0.03, d / 2], [-w / 2, 0, z0, w / 2, h, z0 + tank]]
}

export function bathtub(f) {
  const { b, w, h, d } = f
  const s = f.finish('gloss', P.ceramic), r = d * 0.42
  const out = (k, y) => at(roundRect(w * k, d * k, r * k, 10), y)
  b.ao((_, y) => 0.5 + 0.5 * Math.min(1, y / 0.25), () =>
    b.loft(s.mat, s.color, [out(0.88, 0), out(0.89, 0.02), out(0.94, h * 0.5), out(0.985, h - 0.03), out(1, h - 0.012), out(0.995, h - 0.003), out(0.985, h), at(roundRect(w - 0.1, d - 0.1, r - 0.05, 10), h), at(roundRect(w - 0.115, d - 0.115, r - 0.055, 10), h - 0.006)], {}))
  basin(b, s.mat, s.color, roundRect(w - 0.115, d - 0.115, r - 0.055, 10), h - 0.006, h - 0.12, { taper: 0.12, rim: 0.004, n: 9 })
  b.lathe('chrome', P.steel, [[0.03, 0], [0.028, 0.004], [0, 0.002]], { x: -w * 0.3, y: 0.118, z: 0, seg: 20 })
  faucet(b, 0, h, -d / 2 + 0.029, 0.2, 0.17)
}

export function shower(f) {
  const { b, w, h, d } = f
  const t = 0.02, rail = '#4a4c4f'
  // 底盆
  b.box('gloss', P.ceramic, -w / 2, 0, -d / 2, w / 2, 0.045, d / 2, { r: 0.008 })
  b.box('satin', '#dcdcd8', -w / 2 + 0.05, 0.044, -d / 2 + 0.05, w / 2 - 0.05, 0.0465, d / 2 - 0.05, { r: 0.002 })
  b.lathe('chrome', P.steel, [[0.045, 0], [0.043, 0.003], [0, 0.003]], { x: 0, y: 0.046, z: 0, seg: 24 })
  // 玻璃: 正面 (门) + 右侧
  const post = (x, z) => b.box('metal', rail, x - t / 2, 0.045, z - t / 2, x + t / 2, h, z + t / 2)
  post(w / 2 - t / 2, d / 2 - t / 2); post(-w / 2 + t / 2, d / 2 - t / 2); post(w / 2 - t / 2, -d / 2 + t / 2)
  b.box('metal', rail, -w / 2 + t, h - t, d / 2 - t, w / 2 - t, h, d / 2); b.box('metal', rail, w / 2 - t, h - t, -d / 2 + t, w / 2, h, d / 2 - t)
  b.box('metal', rail, -w / 2 + t, 0.045, d / 2 - t, w / 2 - t, 0.055, d / 2); b.box('metal', rail, w / 2 - t, 0.045, -d / 2 + t, w / 2, 0.055, d / 2 - t)
  b.box('glass', '#cfe0dd', w / 2 - 0.013, 0.055, -d / 2 + t, w / 2 - 0.006, h - t, d / 2 - t, { r: 0.001 })
  f.mover('swing', [-w / 2 + t, 0, d / 2 - 0.01], -1.35, (m) => {
    m.box('glass', '#cfe0dd', -w / 2 + t + 0.003, 0.058, d / 2 - 0.014, w / 2 - t - 0.003, h - t - 0.003, d / 2 - 0.006, { r: 0.001 })
    m.rod('metal', rail, [w / 2 - t - 0.06, h * 0.46, d / 2 + 0.02], [w / 2 - t - 0.06, h * 0.58, d / 2 + 0.02], 0.007, 0.007, { seg: 10 })
  })
  // 花洒
  const z = -d / 2 + 0.035, x = -w / 2 + 0.3
  b.rod('chrome', P.steel, [x, 0.95, z], [x, h - 0.06, z], 0.0105, 0.0105)
  b.tube('chrome', P.steel, curve([[x, h - 0.08, z], [x, h - 0.02, z + 0.02], [x, h - 0.01, z + 0.12], [x, h - 0.02, z + 0.3], [x, h - 0.06, z + 0.32]], 14), 0.0105, { seg: 10 })
  b.lathe('chrome', P.steel, [[0, -0.012], [0.1, -0.012], [0.102, -0.006], [0.1, 0], [0.02, 0.008], [0, 0.02]], { x, y: h - 0.07, z: z + 0.32, seg: 36 })
  b.box('chrome', P.steel, x - 0.13, 0.95, z - 0.02, x + 0.13, 0.985, z + 0.035, { r: 0.006 })
  b.tube('chrome', '#aeb2b4', curve([[x + 0.02, 0.95, z + 0.02], [x + 0.1, 0.62, z + 0.06], [x + 0.14, 0.9, z + 0.05], [x + 0.1, 1.4, z + 0.04]], 20), 0.006, { seg: 6 })
  b.rod('chrome', P.steel, [x + 0.1, 1.38, z + 0.04], [x + 0.1, 1.55, z + 0.075], 0.011, 0.014)
  f.slot({ level: 0, x0: -w / 2 + 0.06, x1: w / 2 - 0.08, z0: -d / 2 + 0.06, z1: -d / 2 + 0.2, y: 0.047, h: 0.4, open: true })
}

export function tv(f) {
  const { b, w, h, d } = f
  const stand = f.y < 1.05 && h > 0.35 ? 0.055 : 0, t = Math.min(0.035, d * 0.6), z = -0.004
  b.box('satin', '#1d1e20', -w / 2, stand, z - t / 2, w / 2, h, z + t / 2, { r: 0.004 })
  b.box('satin', '#28292b', -w * 0.33, stand + h * 0.12, z - t / 2 - 0.02, w * 0.33, h * 0.62, z - t / 2 + 0.002, { r: 0.01 })
  b.box('gloss', '#08090b', -w / 2 + 0.006, stand + 0.016, z + t / 2 - 0.001, w / 2 - 0.006, h - 0.006, z + t / 2 + 0.001, { r: 0.0005 })
  if (!stand) return
  for (const k of [-1, 1]) {
    b.tube('satin', '#1d1e20', [[k * w * 0.34, stand + 0.006, z], [k * w * 0.35, 0.008, z + d * 0.42]], 0.006, { seg: 8 })
    b.tube('satin', '#1d1e20', [[k * w * 0.34, stand + 0.006, z], [k * w * 0.35, 0.008, z - d * 0.42]], 0.006, { seg: 8 })
  }
}

export function ac(f) {
  const { b, w, h, d } = f
  const s = f.finish('paint', '#f4f3ef'), z = d / 2
  // 侧面轮廓: 正面微弧、下缘内收
  const prof = [[-z, 0.02], [z * 0.35, 0], [z * 0.82, h * 0.13], [z * 0.97, h * 0.34], [z, h * 0.62], [z * 0.95, h * 0.88], [z * 0.7, h], [-z, h]]
  const n = 4
  const ring = (x, k) => prof.map(([q, y]) => [x, y * k + h * 0.5 * (1 - k), q * k])
  const rings = []
  for (let i = 0; i <= n; i++) { const a = i / n * HALF_PI; rings.push(ring(-w / 2 + 0.03 * (1 - Math.cos(a)), 0.9 + 0.1 * Math.sin(a))) }
  for (let i = 0; i <= n; i++) { const a = i / n * HALF_PI; rings.push(ring(w / 2 - 0.03 * (1 - Math.sin(a)), 0.9 + 0.1 * Math.cos(a))) }
  // loft 要求圈沿 +y 叠, 这里是沿 x: 借 at() 把坐标轴转过去
  b.at(0, 0, 0, [0, 0, -HALF_PI], () =>
    b.loft(s.mat, s.color, rings.map((r) => r.map(([x, y, q]) => [-y, x, q])), { capTop: true, capBottom: true }))
  b.ao(0.4, () => b.box('satin', '#2f3133', -w / 2 + 0.05, h * 0.035, z * 0.42, w / 2 - 0.05, h * 0.115, z * 0.79, { r: 0.004 }))
  b.at(0, h * 0.09, z * 0.66, [0.62, 0, 0], () => b.box(s.mat, s.color, -w / 2 + 0.055, -0.004, -0.045, w / 2 - 0.055, 0.004, 0.04, { r: 0.002 }))
  b.box('gloss', '#e9ecec', w * 0.26, h * 0.42, z * 0.97, w * 0.4, h * 0.5, z * 0.995, { r: 0.001 })
}

export function microwave(f) {
  const { b, w, h, d } = f
  const s = f.finish('satin', '#2b2d30'), foot = 0.012, zf = d / 2 - 0.02, split = w * 0.24
  for (const k of [-1, 1]) for (const q of [-1, 1]) b.cyl('satin', P.black, k * (w / 2 - 0.05), 0, foot, q * (d / 2 - 0.06), 0.015)
  b.box(s.mat, s.color, -w / 2, foot, -d / 2, w / 2, foot + 0.012, zf); b.box(s.mat, s.color, -w / 2, h - 0.012, -d / 2, w / 2, h, zf)
  b.box(s.mat, s.color, -w / 2, foot + 0.012, -d / 2, -w / 2 + 0.012, h - 0.012, zf)
  b.box(s.mat, s.color, w / 2 - split, foot + 0.012, -d / 2, w / 2, h - 0.012, zf)
  b.ao(0.4, () => {
    b.box('paint', '#cfd2d3', -w / 2 + 0.012, foot + 0.012, -d / 2, w / 2 - split, h - 0.012, -d / 2 + 0.03)
    b.box('paint', '#cfd2d3', -w / 2 + 0.012, foot + 0.012, -d / 2 + 0.03, w / 2 - split, foot + 0.02, zf)
    b.lathe('gloss', '#dbe6e6', [[Math.min(w - split, d) * 0.36, 0], [Math.min(w - split, d) * 0.37, 0.006], [0, 0.005]], { x: -split / 2, y: foot + 0.03, z: -0.01, seg: 32 })
  })
  b.box('gloss', '#17191b', w / 2 - split + 0.001, foot, zf, w / 2, h, d / 2, { r: 0.003 })
  b.box('gloss', '#263a3c', w / 2 - split + 0.02, h - 0.07, d / 2 - 0.001, w / 2 - 0.02, h - 0.035, d / 2 + 0.001, { r: 0.0005 })
  b.at(w / 2 - split / 2, foot + (h - foot) * 0.36, d / 2, [HALF_PI, 0, 0], () => b.lathe('chrome', P.steel, [[0.025, 0], [0.024, 0.016], [0, 0.017]], { seg: 28 }))
  f.mover('swing', [-w / 2, 0, zf], -1.75, (m) => {
    m.box(s.mat, s.color, -w / 2, foot, zf, w / 2 - split - 0.002, h, d / 2, { r: 0.004 })
    m.box('gloss', '#0c0d0f', -w / 2 + 0.03, foot + 0.03, d / 2 - 0.001, w / 2 - split - 0.045, h - 0.03, d / 2 + 0.0015, { r: 0.001 })
    m.rod('chrome', P.steel, [w / 2 - split - 0.022, h * 0.2, d / 2 + 0.024], [w / 2 - split - 0.022, h * 0.85, d / 2 + 0.024], 0.0065, 0.0065, { seg: 10 })
    for (const y of [0.26, 0.79]) m.rod('chrome', P.steel, [w / 2 - split - 0.022, h * y, d / 2 - 0.001], [w / 2 - split - 0.022, h * y, d / 2 + 0.024], 0.0045, 0.0045, { caps: false })
  })
  f.slot({ level: 1, x0: -w / 2 + 0.05, x1: w / 2 - split - 0.03, z0: -d / 2 + 0.05, z1: zf - 0.03, y: foot + 0.036, h: h * 0.6 })
  f.slot({ level: 99, x0: -w / 2 + 0.03, x1: w / 2 - 0.03, z0: -d / 2 + 0.03, z1: d / 2 - 0.05, y: h, h: 0.25, open: true, spare: true })
}
