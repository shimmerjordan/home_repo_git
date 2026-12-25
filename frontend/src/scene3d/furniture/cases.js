// 储物类家具: 书架、柜子、衣柜、抽屉柜、收纳箱、书桌、餐桌。
//
// 坐标: 原点在底面中心, +y 朝上, 正面朝 +z。层板的上表面必须落在 levelEdges 给的高度上 —— 放进某一层的
// 箱子就是按这个高度摆的 (见 sceneLayout.levelY)。
import { isStand, levelEdges } from '../../composables/sceneLayout.js'
import { P, inside, onlyFrom } from './kit.js'

const T = 0.018          // 板厚
const BACK = 0.006

// 柜体五面 + 中间的层板。ys 是层板上表面高度。
function carcass(f, { x0, x1, y0, y1, z0, z1, mat, color, inner = [mat, color], ys = [], t = T, back = true, top = true }) {
  const { b } = f
  // 白漆内胆会把照进来的光在柜子里来回反射, 打开门看着是亮堂的
  const dark = inner[0] === 'paint' ? inside(z0, z1, 1.15, 1.5) : inside(z0, z1)
  b.ao(onlyFrom(0, 1, dark), () => b.box(mat, color, x0, y0, z0, x0 + t, y1, z1))
  b.ao(onlyFrom(0, -1, dark), () => b.box(mat, color, x1 - t, y0, z0, x1, y1, z1))
  if (top) b.ao(onlyFrom(1, -1, dark), () => b.box(mat, color, x0 + t, y1 - t, z0, x1 - t, y1, z1, { grain: 0 }))
  b.ao(onlyFrom(1, 1, dark), () => b.box(mat, color, x0 + t, y0, z0, x1 - t, y0 + t, z1, { grain: 0 }))
  b.ao(dark, () => {
    if (back) b.box(...inner, x0 + t, y0 + t, z0, x1 - t, y1 - t, z0 + BACK, { r: 0.001, grain: 1 })
    for (const y of ys) b.box(...inner, x0 + t, y - t, z0 + BACK, x1 - t, y, z1 - 0.012, { grain: 0 })
  })
}

function levelSlots(f, { x0, x1, z0, z1, base, top, open, t = T }) {
  const at = levelEdges(f), n = at.length - 1
  for (let i = 1; i <= n; i++) {
    const y = i === 1 ? base : at[i - 1]
    const ceil = i === n ? top : at[i] - t
    if (ceil - y > 0.03) f.slot({ level: i, x0, x1, z0, z1, y, h: ceil - y, open })
  }
}
const shelfYs = (f) => levelEdges(f).slice(1, -1)
// 每一层都还是这种家具本来的门面, 也没竖着隔开: 照原来的样子建, 只是层高可以不一样
const plain = (f, front) => !f.tiers || f.tiers.every((t) => t.front === front && t.cols === 1)

function handle(m, style, x, y0, y1, z, hingeLeft) {
  const s = hingeLeft ? -1 : 1
  if (style === 'strip') {
    const mid = (y0 + y1) / 2, len = Math.min(0.6, (y1 - y0) * 0.5), hx = x + s * 0.03
    m.box('metal', P.brass, hx - 0.005, mid - len / 2, z, hx + 0.005, mid + len / 2, z + 0.02, { r: 0.002 })
  } else if (style === 'bar') {
    const mid = (y0 + y1) / 2, len = Math.min(0.32, (y1 - y0) * 0.4)
    const hx = x + s * 0.035
    m.rod('metal', P.black, [hx, mid - len / 2, z + 0.026], [hx, mid + len / 2, z + 0.026], 0.0045, 0.0045, { seg: 8 })
    for (const e of [-1, 1]) m.rod('metal', P.black, [hx, mid + e * len * 0.4, z], [hx, mid + e * len * 0.4, z + 0.026], 0.004, 0.004, { seg: 6, caps: false })
  } else if (style === 'knob') {
    m.at(x + s * 0.045, (y0 + y1) / 2, z, [Math.PI / 2, 0, 0], () =>
      m.lathe('metal', P.brass, [[0.005, 0], [0.005, 0.012], [0.013, 0.016], [0.013, 0.022], [0.009, 0.025], [0, 0.025]], { seg: 14 }))
  }
}

// 一排平开门。n 扇, 两两对开; 只有一扇时门轴在左边, flip 换到右边。glass: 细框镶玻璃
function doors(f, { x0, x1, y0, y1, z, n, mat, color, style = 'bar', t = T, face, flip = false, glass = false }) {
  const dw = (x1 - x0) / n, gap = 0.0035
  for (let i = 0; i < n; i++) {
    const a = x0 + i * dw + gap / 2, c = a + dw - gap, left = n === 1 ? !flip : i % 2 === 0
    f.mover('swing', [left ? a : c, 0, z], (left ? -1 : 1) * 1.85, (m) => {
      if (glass) {
        const e = Math.min(0.045, dw * 0.18, (y1 - y0) * 0.2)
        m.box(mat, color, a, y0, z, a + e, y1, z + t, { r: 0.002, grain: 1 }); m.box(mat, color, c - e, y0, z, c, y1, z + t, { r: 0.002, grain: 1 })
        m.box(mat, color, a + e, y0, z, c - e, y0 + e, z + t, { r: 0.002, grain: 0 }); m.box(mat, color, a + e, y1 - e, z, c - e, y1, z + t, { r: 0.002, grain: 0 })
        m.box('glass', '#dfe9ea', a + e, y0 + e, z + t * 0.35, c - e, y1 - e, z + t * 0.35 + 0.004, { r: 0 })
      } else {
        m.box(mat, color, a, y0, z, c, y1, z + t, { r: 0.0025, grain: 1 })
        face?.(m, a, c, y0, y1, z + t)
      }
      handle(m, style, left ? c : a, y0, y1, z + t, left)
    })
  }
}
const doorCount = (w) => (w <= 0.62 ? 1 : Math.max(2, 2 * Math.round(w / 1.05)))

// 门面上一条条竖向凹凸 (格栅门)。
function fluted(mat, color) {
  return (m, a, c, y0, y1, z) => {
    const n = Math.round((c - a) / 0.022), s = (c - a) / n
    for (let i = 0; i < n; i++) m.box(mat, color, a + i * s + 0.002, y0, z - 0.001, a + (i + 1) * s - 0.002, y1, z + 0.009, { r: 0.0045, grain: 1 })
  }
}

// 抽屉: 前面板 + 盒子, 整个往外滑。items 也跟着滑 (slot.mover)。
function drawerFront(f, { x0, x1, y0, y1, z0, z, mat, color, level, pull = 'groove' }) {
  const depth = z - z0, t = 0.012
  const id = f.mover('slide', [0, 0, 0], depth * 0.72, (m) => {
    m.box(mat, color, x0, y0, z, x1, y1, z + T, { r: 0.0025, grain: 0 })
    if (pull === 'knob') {
      for (const x of (x1 - x0 > 0.7 ? [-0.25, 0.25] : [0])) handle(m, 'knob', (x0 + x1) / 2 + x * (x1 - x0) - 0.045, y0, y1, z + T, false)
    } else if (pull === 'bar') {
      const len = Math.min(0.22, (x1 - x0) * 0.4), cx = (x0 + x1) / 2, y = y1 - Math.min(0.05, (y1 - y0) * 0.3)
      m.rod('metal', P.black, [cx - len / 2, y, z + T + 0.022], [cx + len / 2, y, z + T + 0.022], 0.0045, 0.0045, { seg: 8 })
      for (const e of [-1, 1]) m.rod('metal', P.black, [cx + e * len * 0.4, y, z + T], [cx + e * len * 0.4, y, z + T + 0.022], 0.004, 0.004, { seg: 6, caps: false })
    } else {
      m.box('matte', '#2c2a28', x0 + 0.02, y1 - 0.004, z + 0.002, x1 - 0.02, y1 + 0.0015, z + T - 0.004, { r: 0.001 })
    }
    m.ao(0.55, () => {
      const top = y1 - 0.03, bot = y0 + 0.012
      m.box('wood', P.birch, x0 + 0.015, bot, z0 + 0.02, x0 + 0.015 + t, top, z, { r: 0.002, grain: 2 })
      m.box('wood', P.birch, x1 - 0.015 - t, bot, z0 + 0.02, x1 - 0.015, top, z, { r: 0.002, grain: 2 })
      m.box('wood', P.birch, x0 + 0.015 + t, bot, z0 + 0.02, x1 - 0.015 - t, top, z0 + 0.02 + t, { r: 0.002, grain: 0 })
      m.box('wood', P.birch, x0 + 0.015, bot, z0 + 0.02, x1 - 0.015, bot + 0.008, z, { r: 0.001, grain: 0 })
    })
  })
  f.slot({ level, x0: x0 + 0.03, x1: x1 - 0.03, z0: z0 + 0.035, z1: z - 0.005, y: y0 + 0.02, h: y1 - y0 - 0.03, mover: id })
}

// 每一层单独设过门面、或者竖着隔开的: 照着铺隔板、门、抽屉和敞开的格子。外壳 (柜体、脚、台面) 由各种柜子自己做。
//   x0..x1, y0..y1  门面盖住的范围      z0 背板, zf 门的里侧
//   base, top       最下层的底面、最上层的顶面      side 侧板厚
//   leaf(宽)        这么宽的一格装几扇门            tall 一扇门最高做到多高, 再高就在层板那儿断开
function fitout(f, { x0, x1, y0, y1, z0, zf, base, top, side = T, front, inner, style, pull = 'bar', leaf = doorCount, face, t = T, tall = 1.5, rail = false }) {
  const { b, tiers } = f, at = levelEdges(f), n = tiers.length, dark = inside(z0, zf)
  const lo = (i) => (i === 0 ? y0 : at[i]) + 0.002, hi = (i) => (i === n - 1 ? y1 : at[i + 1]) - 0.002
  const cells = (cols) => Array.from({ length: cols }, (_, c) => {
    const p = x0 + (x1 - x0) * c / cols, q = x0 + (x1 - x0) * (c + 1) / cols
    return { p, q, a: c === 0 ? x0 + side : p + T / 2, c: c === cols - 1 ? x1 - side : q - T / 2 }
  })
  for (let i = 0; i < n; i++) {
    const { cols, front: kind } = tiers[i], y = i === 0 ? base : at[i], ceil = i === n - 1 ? top : at[i + 1] - T
    b.ao(dark, () => { for (const { p } of cells(cols).slice(1)) b.box(...inner, p - T / 2, y, z0 + BACK, p + T / 2, ceil, zf - 0.012, { grain: 1 }) })
    if (ceil - y < 0.03) continue
    cells(cols).forEach(({ p, q, a, c }, k) => {
      const where = { level: i + 1, col: k + 1, cols }
      if (kind === 'drawer') {
        drawerFront(f, { x0: p + 0.003, x1: q - 0.003, y0: lo(i), y1: hi(i), z0: z0 + 0.01, z: zf, ...front, level: i + 1, pull: hi(i) - lo(i) < 0.1 ? 'groove' : pull })
        Object.assign(f.slots[f.slots.length - 1], where)
        return
      }
      const s = { ...where, x0: a + 0.004, x1: c - 0.004, z0: z0 + 0.012, z1: zf - 0.02, y, h: ceil - y, open: kind !== 'door' }
      if (rail && s.h >= 0.85) {
        s.rail = s.y + s.h - 0.06
        b.ao(0.6, () => b.rod('chrome', P.steel, [s.x0, s.rail, 0], [s.x1, s.rail, 0], 0.0125, 0.0125, { seg: 12, caps: false }))
      }
      f.slot(s)
    })
  }
  // 上下挨着、门面和格数都一样的几层, 共用一扇长门
  for (let i = 0, j; i < n; i = j) {
    j = i + 1
    const { cols, front: kind } = tiers[i]
    if (kind !== 'door' && kind !== 'glass') continue
    while (j < n && tiers[j].front === kind && tiers[j].cols === cols) j++
    if (hi(j - 1) - lo(i) > tall && j - i > 1) {
      const mid = lo(i) + (hi(j - 1) - lo(i)) * 0.45
      let cut = i + 1
      for (let k = i + 1; k < j; k++) if (Math.abs(at[k] - mid) < Math.abs(at[cut] - mid)) cut = k
      j = cut
    }
    cells(cols).forEach(({ p, q }, k) => doors(f, {
      x0: p + 0.001, x1: q - 0.001, y0: lo(i), y1: hi(j - 1), z: zf, n: leaf(q - p), ...front, style, t, face, flip: k % 2 === 1, glass: kind === 'glass',
    }))
  }
}

function legs(f, { w, d, h, inset = 0.05, r = 0.014, mat = 'metal', color = P.black, splay = 0.02 }) {
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const x = sx * (w / 2 - inset), z = sz * (d / 2 - inset)
    f.b.rod(mat, color, [x + sx * splay, 0, z + sz * splay], [x, h, z], r * 0.7, r, { seg: 10 })
  }
}

export function shelf(f) {
  const { b, w, h, d } = f
  const n = Math.max(1, f.levels || 1)
  if (/层架|置物|储物|货架|花架|铁|金属|阳台/.test(f.name) && plain(f, 'open')) {
    // 铁艺层架: 四根方管 + 木板
    const s = f.finish('metal', P.char), p = 0.022
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      const x = sx * (w / 2 - p / 2), z = sz * (d / 2 - p / 2)
      b.box(s.mat, s.color, x - p / 2, 0, z - p / 2, x + p / 2, h, z + p / 2, { r: 0.003 })
    }
    const base = Math.min(0.1, levelEdges(f)[1] * 0.3)
    const ys = [base, ...shelfYs(f), h]
    for (const y of ys) {
      b.box('wood', P.oak, -w / 2 + p, y - 0.018, -d / 2 + 0.004, w / 2 - p, y, d / 2 - 0.004, { grain: 0 })
      for (const sz of [-1, 1]) {
        const z = sz * (d / 2 - p / 2)
        b.box(s.mat, s.color, -w / 2 + p, y - 0.032, z - 0.008, w / 2 - p, y - 0.018, z + 0.008, { r: 0.002 })
      }
      for (const sx of [-1, 1]) {
        const x = sx * (w / 2 - p / 2)
        b.box(s.mat, s.color, x - 0.007, y - 0.028, -d / 2 + p, x + 0.007, y - 0.012, d / 2 - p, { r: 0.002 })
      }
    }
    levelSlots(f, { x0: -w / 2 + p, x1: w / 2 - p, z0: -d / 2 + 0.01, z1: d / 2 - 0.01, base, top: h - 0.04, open: true })
    f.slot({ level: n + 1, x0: -w / 2 + p, x1: w / 2 - p, z0: -d / 2 + 0.02, z1: d / 2 - 0.02, y: h, h: 0.4, open: true, spare: true })
    f.lift = base
    return
  }
  // 有几层装了门或抽屉: 柜体往里收一个门板的厚度
  const s = f.finish('wood', P.oak), base = 0.06, own = !plain(f, 'open'), zf = own && f.tiers.some((t) => t.front !== 'open') ? d / 2 - T : d / 2
  carcass(f, { x0: -w / 2, x1: w / 2, y0: base - T, y1: h, z0: -d / 2, z1: zf === d / 2 ? zf : zf - 0.002, ...s, ys: shelfYs(f), t: 0.02 })
  b.box(s.mat, s.color, -w / 2, 0, -d / 2, -w / 2 + 0.02, base - T, d / 2, { grain: 1 })
  b.box(s.mat, s.color, w / 2 - 0.02, 0, -d / 2, w / 2, base - T, d / 2, { grain: 1 })
  b.ao(0.6, () => b.box(s.mat, s.color, -w / 2 + 0.02, 0, d / 2 - 0.035, w / 2 - 0.02, base - T, d / 2 - 0.02, { grain: 0 }))
  if (own) fitout(f, { x0: -w / 2, x1: w / 2, y0: base - T, y1: h, z0: -d / 2, zf, base, top: h - 0.02, side: 0.02, front: f.color ? s : { mat: 'paint', color: P.white }, inner: [s.mat, s.color], style: 'bar' })
  else levelSlots(f, { x0: -w / 2 + 0.022, x1: w / 2 - 0.022, z0: -d / 2 + 0.012, z1: d / 2 - 0.02, base, top: h - 0.02, open: true, t: 0.02 })
  f.slot({ level: n + 1, x0: -w / 2 + 0.02, x1: w / 2 - 0.02, z0: -d / 2 + 0.02, z1: d / 2 - 0.02, y: h, h: 0.4, open: true, spare: true })
  f.lift = base
}

export function cabinet(f) {
  const { b, w, h, d, name, room } = f
  const kitchen = /橱|灶|操作台|岛台/.test(name) || /厨/.test(room)
  const hung = f.y >= 0.9 || /吊柜|壁柜/.test(name)
  if (/镜/.test(name)) return mirrorCabinet(f)
  if (isStand(f) && plain(f, 'drawer')) return nightstand(f)
  if (!hung && kitchen && h > 0.6 && h < 1.05) return kitchenBase(f)
  if (!hung && h <= 0.7 && w >= 0.9) return sideboard(f)

  const shoe = /鞋/.test(name)
  const body = f.finish(kitchen || shoe ? 'paint' : 'wood', kitchen ? P.sage : shoe ? P.white : P.oak)
  const front = f.color ? body : kitchen ? body : { mat: 'paint', color: P.white }
  const plinth = hung ? 0 : 0.07
  const zf = d / 2 - T
  carcass(f, { x0: -w / 2, x1: w / 2, y0: plinth, y1: h, z0: -d / 2, z1: zf - 0.002, ...body, inner: ['paint', P.inner], ys: shelfYs(f) })
  if (!hung) b.ao(0.5, () => b.box('satin', P.char, -w / 2 + 0.01, 0, -d / 2 + 0.02, w / 2 - 0.01, plinth, d / 2 - 0.06))
  const style = kitchen ? 'none' : 'bar', at = levelEdges(f)
  if (!plain(f, 'door')) fitout(f, { x0: -w / 2, x1: w / 2, y0: plinth, y1: h, z0: -d / 2, zf, base: plinth + T, top: h - T, front, inner: ['paint', P.inner], style, pull: kitchen ? 'groove' : 'bar' })
  else {
    const n = doorCount(w)
    // 上下分段: 高柜的门在齐腰处断开, 比一整扇顶到头更像真的
    const cut = !hung && h > 1.7 && at.length > 3 ? at[Math.round((at.length - 1) * 0.42)] : 0
    const rows = cut ? [[plinth + 0.003, cut - 0.011], [cut - 0.007, h - 0.003]] : [[plinth + 0.003, h - 0.003]]
    for (const [y0, y1] of rows) doors(f, { x0: -w / 2 + 0.001, x1: w / 2 - 0.001, y0, y1, z: zf, n, ...front, style })
    levelSlots(f, { x0: -w / 2 + T + 0.004, x1: w / 2 - T - 0.004, z0: -d / 2 + 0.012, z1: zf - 0.02, base: plinth + T, top: h - T })
  }
  f.slot({ level: 99, x0: -w / 2 + 0.02, x1: w / 2 - 0.02, z0: -d / 2 + 0.02, z1: d / 2 - 0.03, y: h, h: 0.35, open: true, spare: true })
  f.lift = plinth + T
}

function kitchenBase(f) {
  const { b, w, h, d } = f
  const s = f.finish('paint', P.sage), stone = 0.03, top = h - stone, plinth = 0.1, zf = d / 2 - 0.03
  carcass(f, { x0: -w / 2, x1: w / 2, y0: plinth, y1: top, z0: -d / 2, z1: zf - 0.002, ...s, inner: ['paint', P.inner], ys: shelfYs(f) })
  b.box('stone', '#e9e6e1', -w / 2, top, -d / 2, w / 2, h, d / 2, { r: 0.005 })
  b.box('stone', '#e9e6e1', -w / 2, h, -d / 2, w / 2, h + 0.05, -d / 2 + 0.015, { r: 0.004 })       // 挡水沿
  b.ao(0.45, () => b.box('metal', '#8a8c8f', -w / 2, 0, -d / 2 + 0.03, w / 2, plinth, zf - 0.05))
  const own = !plain(f, 'door')
  if (own) fitout(f, { x0: -w / 2, x1: w / 2, y0: plinth, y1: top - 0.022, z0: -d / 2, zf, base: plinth + T, top: top - T, front: s, inner: ['paint', P.inner], style: 'none', pull: 'groove' })
  else doors(f, { x0: -w / 2 + 0.001, x1: w / 2 - 0.001, y0: plinth + 0.003, y1: top - 0.024, z: zf, n: doorCount(w), ...s, style: 'none' })
  b.ao(0.5, () => b.box('metal', '#3a3a3c', -w / 2, top - 0.02, zf - 0.02, w / 2, top - 0.002, zf, { r: 0.002 }))  // 门上沿的拉手缝
  if (!own) levelSlots(f, { x0: -w / 2 + T + 0.004, x1: w / 2 - T - 0.004, z0: -d / 2 + 0.012, z1: zf - 0.02, base: plinth + T, top: top - T })
  f.slot({ level: 99, x0: -w / 2 + 0.03, x1: w / 2 - 0.03, z0: -d / 2 + 0.03, z1: d / 2 - 0.06, y: h, h: 0.45, open: true, spare: true })
  f.lift = plinth + T
}

function sideboard(f) {
  const { b, w, h, d } = f
  const s = f.finish('wood', P.oak), leg = Math.min(0.12, h * 0.28), zf = d / 2 - T - 0.006
  legs(f, { w, d, h: leg, inset: 0.09, r: 0.013 })
  b.box(s.mat, s.color, -w / 2, h - 0.022, -d / 2, w / 2, h, d / 2, { r: 0.005, grain: 0 })
  carcass(f, { x0: -w / 2 + 0.004, x1: w / 2 - 0.004, y0: leg, y1: h - 0.022, z0: -d / 2 + 0.004, z1: zf - 0.002, ...s, ys: shelfYs(f).filter((y) => y > leg + 0.06) })
  const leaf = (v) => Math.max(1, Math.round(v / 0.5)), face = fluted(s.mat, s.color)
  if (!plain(f, 'door')) fitout(f, { x0: -w / 2 + 0.004, x1: w / 2 - 0.004, y0: leg, y1: h - 0.024, z0: -d / 2 + 0.004, zf, base: leg + T, top: h - 0.022 - T, front: s, inner: [s.mat, s.color], style: 'none', pull: 'groove', leaf, face, t: 0.012 })
  else {
    doors(f, { x0: -w / 2 + 0.006, x1: w / 2 - 0.006, y0: leg + 0.003, y1: h - 0.026, z: zf, n: Math.max(2, leaf(w)), ...s, style: 'none', t: 0.012, face })
    levelSlots(f, { x0: -w / 2 + T + 0.008, x1: w / 2 - T - 0.008, z0: -d / 2 + 0.014, z1: zf - 0.02, base: leg + T, top: h - 0.022 - T })
  }
  f.slot({ level: 99, x0: -w / 2 + 0.03, x1: w / 2 - 0.03, z0: -d / 2 + 0.03, z1: d / 2 - 0.03, y: h, h: 0.4, open: true, spare: true })
  f.lift = leg + T
}

function nightstand(f) {
  const { b, w, h, d } = f
  const s = f.finish('wood', P.oak), leg = Math.min(0.14, h * 0.28), zf = d / 2 - T
  const at = f.tiers ? levelEdges(f).map((y) => y / h) : levelEdges({ h: 1, levels: Math.min(4, f.levels || 2) }), n = at.length - 1, span = h - 0.02 - leg
  legs(f, { w, d, h: leg, inset: 0.05, r: 0.013, mat: 'wood', color: s.mat === 'wood' ? s.color : P.oak })
  carcass(f, { x0: -w / 2, x1: w / 2, y0: leg, y1: h, z0: -d / 2, z1: zf - 0.002, ...s })
  for (let i = 0; i < n; i++) {
    drawerFront(f, {
      x0: -w / 2 + 0.003, x1: w / 2 - 0.003, y0: leg + span * at[i] + 0.004, y1: leg + span * at[i + 1], z0: -d / 2 + 0.01, z: zf,
      ...(f.color || s.mat !== 'wood' ? s : { mat: 'paint', color: P.white }), level: i + 1, pull: 'knob',
    })
  }
  f.slot({ level: 99, x0: -w / 2 + 0.02, x1: w / 2 - 0.02, z0: -d / 2 + 0.02, z1: d / 2 - 0.02, y: h, h: 0.4, open: true, spare: true })
  f.lift = leg + T
}

function mirrorCabinet(f) {
  const { w, h, d } = f
  const zf = d / 2 - 0.016
  const white = { mat: 'paint', color: P.white }, face = (m, a, c, y0, y1, z) => m.box('chrome', '#dfe6e8', a + 0.004, y0 + 0.004, z, c - 0.004, y1 - 0.004, z + 0.003, { r: 0.002 })
  carcass(f, { x0: -w / 2, x1: w / 2, y0: 0, y1: h, z0: -d / 2, z1: zf - 0.002, ...white, ys: shelfYs(f) })
  if (!plain(f, 'door')) fitout(f, { x0: -w / 2, x1: w / 2, y0: 0, y1: h, z0: -d / 2, zf, base: T, top: h - T, front: white, inner: ['paint', P.white], style: 'none', pull: 'groove', face, t: 0.012 })
  else {
    doors(f, { x0: -w / 2, x1: w / 2, y0: 0, y1: h, z: zf, n: doorCount(w), ...white, style: 'none', t: 0.012, face })
    levelSlots(f, { x0: -w / 2 + T, x1: w / 2 - T, z0: -d / 2 + 0.01, z1: zf - 0.01, base: T, top: h - T })
  }
  f.lift = T
}

export function wardrobe(f) {
  const { b, w, h, d } = f
  const s = f.finish('paint', P.white), plinth = 0.06, zf = d / 2 - T
  const n = Math.max(2, Math.round(w / 0.48)), ys = shelfYs(f)
  carcass(f, { x0: -w / 2, x1: w / 2, y0: plinth, y1: h, z0: -d / 2, z1: zf - 0.002, ...s, inner: ['paint', P.inner], ys })
  b.ao(0.5, () => b.box('paint', P.fog, -w / 2 + 0.005, 0, -d / 2 + 0.02, w / 2 - 0.005, plinth, d / 2 - 0.05))
  // 细边框 + 通长拉手, 大白门才不会像一块泡沫板
  const face = (m, a, c, y0, y1, z) => {
    const e = 0.055, k = 0.004
    for (const [p, q, r, t] of [[a, y0, a + e, y1], [c - e, y0, c, y1], [a + e, y0, c - e, y0 + e], [a + e, y1 - e, c - e, y1]]) m.box(s.mat, s.color, p, q, z - 0.001, r, t, z + k, { r: 0.0015 })
  }
  if (!plain(f, 'door')) {
    fitout(f, { x0: -w / 2, x1: w / 2, y0: plinth, y1: h, z0: -d / 2, zf, base: plinth + T, top: h - T, front: s, inner: ['paint', P.inner], style: 'strip', pull: 'bar', leaf: (v) => Math.max(1, Math.round(v / 0.48)), face, tall: 9, rail: true })
  } else {
    doors(f, { x0: -w / 2 + 0.001, x1: w / 2 - 0.001, y0: plinth + 0.003, y1: h - 0.003, z: zf, n, ...s, style: 'none', face })
    for (let i = 0; i < n; i++) {
      const m = f.movers[i], left = i % 2 === 0 || n === 1
      const x = -w / 2 + (w / n) * (i + (left ? 1 : 0)) + (left ? -0.028 : 0.028)
      m.draw((k) => k.box('metal', P.brass, x - 0.005, h * 0.36, zf + T, x + 0.005, h * 0.62, zf + T + 0.02, { r: 0.002 }))
    }
    levelSlots(f, { x0: -w / 2 + T + 0.004, x1: w / 2 - T - 0.004, z0: -d / 2 + 0.012, z1: zf - 0.02, base: plinth + T, top: h - T })
    // 够高的那一层装挂衣杆
    for (const s of f.slots) {
      if (s.h < 0.85) continue
      s.rail = s.y + s.h - 0.06
      b.ao(0.6, () => b.rod('chrome', P.steel, [s.x0, s.rail, 0], [s.x1, s.rail, 0], 0.0125, 0.0125, { seg: 12, caps: false }))
    }
  }
  f.slot({ level: 99, x0: -w / 2 + 0.03, x1: w / 2 - 0.03, z0: -d / 2 + 0.03, z1: d / 2 - 0.05, y: h, h: 0.35, open: true, spare: true })
  f.lift = plinth + T
}

export function drawer(f) {
  const { b, w, h, d } = f
  const s = f.finish('wood', P.oak), at = f.tiers ? levelEdges(f).map((y) => y / h) : levelEdges({ h: 1, levels: f.levels || 3 }), n = at.length - 1
  const leg = Math.min(0.1, h * 0.14), zf = d / 2 - T, own = !plain(f, 'drawer')
  legs(f, { w, d, h: leg, inset: 0.07, r: 0.015, mat: 'wood', color: s.mat === 'wood' ? s.color : P.oak })
  b.box(s.mat, s.color, -w / 2, h - 0.022, -d / 2, w / 2, h, d / 2, { r: 0.005, grain: 0 })
  carcass(f, { x0: -w / 2 + 0.006, x1: w / 2 - 0.006, y0: leg, y1: h - 0.022, z0: -d / 2 + 0.006, z1: zf - 0.002, ...s, ys: own ? shelfYs(f) : [] })
  if (own) fitout(f, { x0: -w / 2 + 0.006, x1: w / 2 - 0.006, y0: leg, y1: h - 0.024, z0: -d / 2 + 0.006, zf, base: leg + T, top: h - 0.022 - T, front: f.color ? s : { mat: 'paint', color: P.white }, inner: [s.mat, s.color], style: 'knob', pull: 'knob' })
  const y0 = leg + 0.004, span = h - 0.026 - y0
  for (let i = 0; i < n && !own; i++) {
    drawerFront(f, {
      x0: -w / 2 + 0.01, x1: w / 2 - 0.01, y0: y0 + span * at[i] + 0.002, y1: y0 + span * at[i + 1] - 0.002, z0: -d / 2 + 0.014, z: zf,
      ...(f.color ? s : { mat: 'paint', color: P.white }), level: i + 1, pull: 'knob',
    })
  }
  f.slot({ level: 99, x0: -w / 2 + 0.03, x1: w / 2 - 0.03, z0: -d / 2 + 0.03, z1: d / 2 - 0.03, y: h, h: 0.4, open: true, spare: true })
  f.lift = leg + T
}

// 收纳箱。名字里能看出是什么就做成什么: 药箱、工具箱、纸箱、文件盒, 其余是带盖布箱。
export function box(f) {
  const { b, w, d, name } = f
  const kind = /药|急救|医/.test(name) ? 'medicine' : /工具|五金|维修/.test(name) ? 'tools' : /纸箱|快递|搬家/.test(name) ? 'carton' : /证|文件|票|资料|档案/.test(name) ? 'papers' : 'bin'
  const grip = kind === 'medicine' ? Math.min(0.036, f.h * 0.18) : kind === 'tools' ? Math.min(0.064, f.h * 0.25) : 0
  const h = f.h - grip      // 提手算在箱子高度里, 才不会顶穿上面那层板
  const t = 0.008, lid = Math.min(0.05, h * 0.22), x = w / 2, z = d / 2
  const shell = (mat, color, y1, inner = color, r = 0.006) => {
    b.ao(0.45, () => b.box(mat, inner, -x + t, 0.002, -z + t, x - t, t, z - t))
    const dark = (px, py, pz, nx, ny, nz) => (px * nx + pz * nz < 0 ? 0.35 + 0.5 * py / h : 1)
    b.ao(dark, () => {
      b.box(mat, color, -x, 0, z - t, x, y1, z, { r }); b.box(mat, color, -x, 0, -z, x, y1, -z + t, { r })
      b.box(mat, color, -x, 0, -z + t, -x + t, y1, z - t, { r: 0.002 }); b.box(mat, color, x - t, 0, -z + t, x, y1, z - t, { r: 0.002 })
    })
  }
  const hinge = (draw) => f.mover('swing', [0, h - lid, -z], [-1.95, 0, 0], draw)
  let label = null

  if (kind === 'medicine') {
    const c = f.color || '#f3f3f0'
    shell('paint', c, h - lid, '#e8e8e4', 0.012)
    hinge((m) => {
      m.box('paint', c, -x, h - lid + 0.001, -z, x, h, z, { r: 0.012 })
      m.tube('satin', '#c9c9c6', [[-0.07, h - 0.004, 0], [-0.06, h + grip * 0.65, 0], [-0.04, h + grip - 0.006, 0], [0.04, h + grip - 0.006, 0], [0.06, h + grip * 0.65, 0], [0.07, h - 0.004, 0]], 0.006)
      m.box('metal', P.steel, -0.018, h - lid - 0.012, z, 0.018, h - lid + 0.02, z + 0.005, { r: 0.002 })
    })
    const k = Math.min(0.09, h * 0.42), cy = (h - lid) * 0.5
    b.box('paint', '#c8322d', -k / 2, cy - k / 6, z - 0.001, k / 2, cy + k / 6, z + 0.0015, { r: 0.001 })
    b.box('paint', '#c8322d', -k / 6, cy - k / 2, z - 0.001, k / 6, cy + k / 2, z + 0.0015, { r: 0.001 })
    label = { x: -w * 0.33, y: cy, w: Math.min(0.12, w * 0.26), h: 0.03 }
  } else if (kind === 'tools') {
    const c = f.color || '#3a3c40'
    shell('satin', c, h - lid * 1.4, '#2b2c2f', 0.01)
    hinge((m) => {
      m.box('satin', c, -x, h - lid * 1.4 + 0.001, -z, x, h, z, { r: 0.012 })
      m.box('satin', '#d8792b', -x * 0.55, h - 0.002, -0.022, x * 0.55, h + 0.004, 0.022, { r: 0.002 })
      m.tube('satin', '#d8792b', [[-x * 0.42, h, 0], [-x * 0.4, h + grip * 0.7, 0], [-x * 0.3, h + grip - 0.01, 0], [x * 0.3, h + grip - 0.01, 0], [x * 0.4, h + grip * 0.7, 0], [x * 0.42, h, 0]], 0.01)
      for (const s of [-1, 1]) m.box('metal', P.steel, s * x * 0.6 - 0.02, h - lid * 1.4 - 0.022, z, s * x * 0.6 + 0.02, h - lid * 1.4 + 0.02, z + 0.007, { r: 0.002 })
    })
    label = { x: 0, y: (h - lid) * 0.45, w: Math.min(0.2, w * 0.4), h: Math.min(0.05, h * 0.25) }
  } else if (kind === 'carton') {
    const c = f.color || '#c4a27a'
    shell('matte', c, h, '#a57f52', 0.002)
    b.box('satin', '#d9b77e', -0.024, h * 0.55, z - 0.0005, 0.024, h, z + 0.0008, { r: 0.0004 })
    for (const s of [-1, 1]) {
      f.mover('swing', [0, h, s * z], [s * 2.3, 0, 0], (m) => m.box('matte', c, -x, h - 0.004, s > 0 ? 0.001 : -z, x, h, s > 0 ? z : -0.001, { r: 0.0015, grain: 0 }))
    }
    label = { x: -w * 0.22, y: h * 0.62, w: Math.min(0.2, w * 0.42), h: Math.min(0.05, h * 0.2) }
  } else if (kind === 'papers') {
    const c = f.color || '#5f7387'
    shell('fabric', c, h - lid, '#4a5a69', 0.004)
    hinge((m) => m.box('fabric', c, -x - 0.003, h - lid + 0.001, -z - 0.003, x + 0.003, h, z + 0.003, { r: 0.004 }))
    label = { x: 0, y: (h - lid) * 0.55, w: Math.min(0.13, w * 0.5), h: 0.036, frame: true }
  } else {
    const c = f.color || [P.oat, '#b9bfc0', '#c9b9a5'][f.id % 3]
    shell('fabric', c, h - lid, '#cfc6b6', 0.012)
    hinge((m) => m.box('fabric', c, -x - 0.004, h - lid + 0.001, -z - 0.004, x + 0.004, h, z + 0.004, { r: 0.012 }))
    for (const s of [-1, 1]) {      // 两侧皮提手
      const px = s * (x + 0.002), y = (h - lid) * 0.66
      b.tube('satin', '#8a6243', [[px, y, -0.06], [px + s * 0.012, y - 0.014, -0.045], [px + s * 0.014, y - 0.018, 0], [px + s * 0.012, y - 0.014, 0.045], [px, y, 0.06]], 0.006, { seg: 6 })
    }
    label = { x: 0, y: (h - lid) * 0.52, w: Math.min(0.17, w * 0.45), h: Math.min(0.045, h * 0.22), frame: true }
  }
  if (label) {
    if (label.frame) b.box('metal', P.brass, label.x - label.w / 2 - 0.004, label.y - label.h / 2 - 0.004, z - 0.001, label.x + label.w / 2 + 0.004, label.y + label.h / 2 + 0.004, z + 0.002, { r: 0.001 })
    f.label = { ...label, z: z + 0.0026 }
  }
  // 是从斜上方往里看的, 贴着前板的东西会被前板挡住, 所以前面空出一条
  f.slot({ level: 0, x0: -x + 0.012, x1: x - 0.012, z0: -z + 0.012, z1: z - 0.012 - Math.min(z * 0.6, h * 0.4), y: t, h: h * 0.95, bin: true })
  f.pull = true
}

export function desk(f) {
  const { b, w, h, d } = f
  const s = f.finish('wood', P.oak), t = 0.026
  b.box(s.mat, s.color, -w / 2, h - t, -d / 2, w / 2, h, d / 2, { r: 0.004, grain: 0 })
  // 口字形钢架
  const p = 0.026
  for (const sx of [-1, 1]) {
    const x = sx * (w / 2 - 0.07)
    b.ao((_, y) => 0.6 + 0.4 * (1 - y / h), () => {
      for (const z of [-d / 2 + 0.05, d / 2 - 0.05]) b.box('metal', P.char, x - p / 2, 0, z - p / 2, x + p / 2, h - t, z + p / 2)
      b.box('metal', P.char, x - p / 2, 0, -d / 2 + 0.05, x + p / 2, 0.018, d / 2 - 0.05)
      b.box('metal', P.char, x - p / 2, h - t - 0.03, -d / 2 + 0.05, x + p / 2, h - t, d / 2 - 0.05)
    })
  }
  b.ao(0.5, () => b.box('metal', P.char, -w / 2 + 0.07, h - t - 0.06, -d / 2 + 0.04, w / 2 - 0.07, h - t - 0.02, -d / 2 + 0.065))
  if (w >= 0.9) {
    const x1 = w / 2 - 0.12, x0 = Math.max(-w / 2 + 0.12, x1 - 0.5)
    b.ao(0.6, () => {
      b.box(s.mat, s.color, x0 - 0.012, h - t - 0.1, -d / 2 + 0.1, x0, h - t, d / 2 - 0.03, { grain: 2 })
      b.box(s.mat, s.color, x1, h - t - 0.1, -d / 2 + 0.1, x1 + 0.012, h - t, d / 2 - 0.03, { grain: 2 })
    })
    drawerFront(f, { x0, x1, y0: h - t - 0.1, y1: h - t - 0.004, z0: -d / 2 + 0.1, z: d / 2 - 0.048, ...s, level: 0, pull: 'groove' })
    f.slots[f.slots.length - 1].spare = true
  }
  f.slots.unshift({ level: 0, x0: -w / 2 + 0.03, x1: w / 2 - 0.03, z0: -d / 2 + 0.03, z1: d / 2 - 0.08, y: h, h: 0.5, open: true, mover: -1 })
  f.hit = [[-w / 2, h - 0.13, -d / 2, w / 2, h, d / 2], [-w / 2, 0, -d / 2, -w / 2 + 0.1, h, d / 2], [w / 2 - 0.1, 0, -d / 2, w / 2, h, d / 2]]
}

export function table(f) {
  const { b, w, h, d, name } = f
  const s = f.finish('wood', h < 0.55 ? P.walnut : P.oak), t = 0.028
  const under = (_, y) => 0.55 + 0.45 * (1 - y / h)
  if (/圆/.test(name)) {
    const r = Math.min(w, d) / 2
    b.lathe(s.mat, s.color, [[0, h - t], [r - 0.012, h - t], [r, h - t * 0.55], [r, h - 0.004], [r - 0.004, h], [0, h]], { seg: 56 })
    b.ao(under, () => b.lathe('metal', P.char, [[0, 0], [r * 0.55, 0], [r * 0.55, 0.012], [0.05, 0.03], [0.035, 0.08], [0.032, h * 0.8], [0.09, h - t], [0, h - t]], { seg: 36 }))
  } else {
    b.box(s.mat, s.color, -w / 2, h - t, -d / 2, w / 2, h, d / 2, { r: 0.007, grain: w >= d ? 0 : 2 })
    const leg = 0.022
    b.ao(under, () => {
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
        const x = sx * (w / 2 - 0.07), z = sz * (d / 2 - 0.07)
        b.rod(s.mat, s.color, [x + sx * 0.03, 0, z + sz * 0.03], [x, h - t, z], leg * 0.62, leg * 1.15, { seg: 14 })
      }
      const k = 0.055
      for (const sz of [-1, 1]) b.box(s.mat, s.color, -w / 2 + 0.08, h - t - k, sz * (d / 2 - 0.08) - 0.01, w / 2 - 0.08, h - t, sz * (d / 2 - 0.08) + 0.01, { grain: 0 })
      for (const sx of [-1, 1]) b.box(s.mat, s.color, sx * (w / 2 - 0.08) - 0.01, h - t - k, -d / 2 + 0.08, sx * (w / 2 - 0.08) + 0.01, h - t, d / 2 - 0.08, { grain: 2 })
      if (h < 0.55) b.box(s.mat, s.color, -w / 2 + 0.09, h * 0.34, -d / 2 + 0.09, w / 2 - 0.09, h * 0.34 + 0.016, d / 2 - 0.09, { grain: 0 })   // 茶几下面那层
    })
  }
  f.slot({ level: 0, x0: -w / 2 + 0.05, x1: w / 2 - 0.05, z0: -d / 2 + 0.05, z1: d / 2 - 0.05, y: h, h: 0.5, open: true })
  f.hit = [[-w / 2, h - 0.09, -d / 2, w / 2, h, d / 2], [-w / 2 + 0.03, 0, -d / 2 + 0.03, w / 2 - 0.03, h, d / 2 - 0.03]]
}

// 认不出类型的位置: 一只带名签的木箱
export function crate(f) {
  const { b, w, h, d } = f
  const s = f.finish('wood', P.birch), x = w / 2, z = d / 2, n = Math.max(2, Math.round(h / 0.12)), t = 0.014
  b.ao(0.35, () => b.box(s.mat, s.color, -x + 0.01, 0.01, -z + 0.01, x - 0.01, h - 0.02, z - 0.01))
  for (let i = 0; i < n; i++) {
    const y0 = h * i / n + 0.004, y1 = h * (i + 1) / n - 0.004
    for (const k of [-1, 1]) {
      b.box(s.mat, s.color, -x, y0, k * z - (k > 0 ? t : 0), x, y1, k * z + (k > 0 ? 0 : t), { grain: 0 })
      b.box(s.mat, s.color, k * x - (k > 0 ? t : 0), y0, -z + t, k * x + (k > 0 ? 0 : t), y1, z - t, { grain: 2 })
    }
  }
  b.box(s.mat, s.color, -x, h - 0.016, -z, x, h, z, { grain: 0 })
  f.label = { x: 0, y: h * 0.55, w: Math.min(0.24, w * 0.6), h: Math.min(0.06, h * 0.3), z: z + 0.001 }
}
