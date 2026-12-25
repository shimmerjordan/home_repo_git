// 家里的东西长什么样。
//
// 一种形状 = 默认尺寸 (宽高深, 米) + 画法 draw(b, s)。原点在底面中心, 正面朝 +z, 画在 s.w × s.h × s.d 以内。
// s.text / s.side 是名字在图集里的格子 (横排 / 竖排), 取用时才占格子; s.pick 按物品 id 挑颜色,
// 同一件东西每次打开都是同一个样子。
import { curve, ellipse, hash, lin, roundRect } from './geom.js'

const PI = Math.PI, TAU = PI * 2
const TONES = ['#c8553d', '#3f7cac', '#5b8e7d', '#d9a441', '#7a6a9c', '#4a6572', '#b5654a', '#6b8f3c']
const COVERS = ['#d8c7a0', '#c98b6b', '#8fa9b5', '#a9b08f', '#d6a75c', '#b9a2b5', '#cfcabd', '#c77f6e', '#7f9aa6']
const CLOTH = ['#8a97a3', '#b7a48c', '#7d8a75', '#a8605a', '#5f6f86', '#c9bfae', '#6b5f6e']
const PAPER = '#f4f2ec', KRAFT = '#c4a27a', DARK = '#2b2d30', STEEL = '#c9ccce', RUBBER = '#34363a'

// ---------- 小工具 ----------
// 竖着画的东西放倒, 顺着 x 躺着 (底在左边)
const lay = (b, len, y, fn, x = -len / 2, z = 0) => b.at(x, y, z, [0, 0, -PI / 2], fn)
// 竖着画的东西朝向 +z
const face = (b, x, y, z, fn) => b.at(x, y, z, [PI / 2, 0, 0], fn)
// 在朝上的面上画贴花
const onTop = (b, y, fn) => b.at(0, y, 0, [-PI / 2, 0, 0], fn)
// 名字贴: 图集一格是 4:1, 在给定的框里取最大
const tag = (b, rect, x, y, z, w, h, color) => {
  const k = Math.min(w, h * 4) / 2
  b.decal(rect, x - k, y - k / 4, x + k, y + k / 4, z + 0.0005, color)
}
const ball = (b, mat, color, x, y, z, r, ry = r, seg = 14, n = 7) =>
  b.lathe(mat, color, Array.from({ length: n + 1 }, (_, i) => [r * Math.sin(PI * i / n), -ry * Math.cos(PI * i / n)]), { x, y, z, seg })
const hollow = (r0, r1, h, t = 0.003) => [[0, 0], [r0, 0], [r1, h], [r1 - t, h], [r0 - t, t], [0, t]]
// 换掉几个参数再画一遍。走原型链, 名字那一格仍然是用到才取。
const like = (s, more) => Object.assign(Object.create(s), more)
const ringOf = (y, pts) => pts.map(([x, z]) => [x, y, z])

function quad(b, mat, color, p) {              // 四个角, 从外面看逆时针
  const s = b.set(mat), c = lin(color)
  const u = p[1].map((v, i) => v - p[0][i]), v = p[3].map((w, i) => w - p[0][i])
  const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]], l = Math.hypot(...n) || 1
  const o = p.map((q) => b.vert(s, q[0], q[1], q[2], n[0] / l, n[1] / l, n[2] / l, q[0] * 2, q[1] * 2, c))
  s.i.push(o[0], o[1], o[2], o[0], o[2], o[3])
}

// 书脊上从上往下读的字
function spine(b, rect, a, y0, y1, z, color) {
  const s = b.set('print'), c = lin(color), [u0, v0, u1, v1] = rect
  const o = [[-a, y0, u1, v0], [a, y0, u1, v1], [a, y1, u0, v1], [-a, y1, u0, v0]].map(([x, y, u, v]) => b.vert(s, x, y, z, 0, 0, 1, u, v, c))
  s.i.push(o[0], o[1], o[2], o[0], o[2], o[3])
}

// 横躺的圆柱上的字, 顺着轴读。角度从正上方算起, 朝 +z 为正。
function arc(b, rect, x0, x1, y, r, a0, a1, color) {
  const s = b.set('print'), c = lin(color), n = 6, base = s.p.length / 3
  for (let i = 0; i <= n; i++) {
    const a = a0 + (a1 - a0) * i / n, cs = Math.cos(a), sn = Math.sin(a), v = rect[3] + (rect[1] - rect[3]) * i / n
    b.vert(s, x0, y + cs * r, sn * r, 0, cs, sn, rect[0], v, c)
    b.vert(s, x1, y + cs * r, sn * r, 0, cs, sn, rect[2], v, c)
  }
  for (let i = 0; i < n; i++) { const o = base + i * 2; s.i.push(o, o + 2, o + 1, o + 1, o + 2, o + 3) }
}
function arcTag(b, s, y, r, len, color, tilt = 0.55) {
  const a = Math.min(len / 4 / r, 1.5) / 2, half = a * r * 4
  arc(b, s.blank, -len / 2, len / 2, y, r + 0.0004, tilt - a * 1.5, tilt + a * 1.5, color)
  arc(b, s.text, -half, half, y, r + 0.0008, tilt - a, tilt + a, color)
}

// 瓶身标签: 一圈底色 + 正中一行字
function label(b, s, r, y0, y1, color, half = 1.15) {
  b.wrap(s.blank, r + 0.0004, y0, y1, half, color)
  const h = Math.min(r * half / 2, y1 - y0) / 2, m = (y0 + y1) / 2
  b.wrap(s.text, r + 0.0008, m - h, m + h, h * 4 / r, color)
}

// 纸盒: 正面和顶面都印名字 —— 放在架子上看正面, 放在箱子里看顶面
function packet(b, s, body, band) {
  const { w, h, d } = s
  b.box('satin', body, -w / 2, 0, -d / 2, w / 2, h, d / 2, { r: 0.0014 })
  if (band) {
    b.decal(s.blank, -w / 2 + 0.0015, 0.002, w / 2 - 0.0015, h * 0.26, d / 2 + 0.0004, band)
    onTop(b, h, () => b.decal(s.blank, -w / 2 + 0.0015, -d / 2 + 0.0015, -w / 2 + w * 0.07, d / 2 - 0.0015, 0.0004, band))
  }
  tag(b, s.text, 0, h * (band ? 0.6 : 0.5), d / 2, w * 0.86, h * 0.5, body)
  onTop(b, h, () => tag(b, s.text, w * 0.03, 0, 0, w * 0.82, d * 0.8, body))
}

// 从一只脚的轮廓放出鞋底和鞋面。top 是各站的高度。
const FOOT_Z = [-0.5, -0.44, -0.26, -0.06, 0.2, 0.37, 0.5], FOOT_W = [0.55, 0.8, 0.8, 0.84, 1, 0.94, 0.5]
function foot(b, x, L, W, top, color, sole, mat = 'fabric') {
  const outline = (k) => [...FOOT_Z.map((z, i) => [x + FOOT_W[i] * W / 2 * k, z * L * k]), ...FOOT_Z.map((z, i) => [x - FOOT_W[i] * W / 2 * k, z * L * k]).reverse()]
  b.loft('matte', sole, [ringOf(0, outline(1)), ringOf(0.016, outline(1.02))], { capTop: true })
  if (!top) return
  const ring = (i) => Array.from({ length: 14 }, (_, j) => {
    const a = j / 14 * TAU
    return [x + Math.cos(a) * FOOT_W[i] * W / 2 * 0.97, 0.014 + Math.max(0, Math.sin(a)) ** 0.8 * top[i], FOOT_Z[i] * L * 0.98]
  })
  const dot = (z, y) => Array.from({ length: 14 }, () => [x, y, z])
  b.loft(mat, color, [dot(-L * 0.5, 0.03), ...FOOT_Z.map((_, i) => ring(i)), dot(L * 0.5, 0.018)], { flip: true })
}

// 塑料瓶身: 圆角方截面往上收成瓶口
const flask = (b, mat, color, w, d, r, h, neck) => b.loft(mat, color, [
  ringOf(0, roundRect(w * 0.94, d * 0.94, r * 0.9)), ringOf(0.006, roundRect(w, d, r)), ringOf(h * 0.8, roundRect(w, d, r)),
  ringOf(h * 0.92, roundRect(w * 0.8, d * 0.86, r * 0.9)), ringOf(h, roundRect(neck, neck, neck / 2)),
], { capTop: true, capBottom: true })

const form = (w, h, d, draw, more) => ({ w, h, d, draw, ...more })

export const GOODS = {
  // ---------- 纸 ----------
  book: form(0.026, 0.21, 0.15, (b, s) => {
    const { w, h, d } = s, t = Math.min(0.002, w * 0.12), c = s.c || s.pick(COVERS)
    b.box('matte', '#ece4d2', -w / 2 + t, 0.003, -d / 2 + 0.003, w / 2 - t, h - 0.004, d / 2 - t, { r: 0.0004 })
    b.box('satin', c, -w / 2, 0, -d / 2, -w / 2 + t, h, d / 2, { r: 0.0005 })
    b.box('satin', c, w / 2 - t, 0, -d / 2, w / 2, h, d / 2, { r: 0.0005 })
    b.box('satin', c, -w / 2, 0, d / 2 - t, w / 2, h, d / 2, { r: 0.0007 })
    const a = Math.min(w * 0.45, h * 0.1, 0.016)
    spine(b, s.side, a, h * 0.54 - a * 4, h * 0.54 + a * 4, d / 2 + 0.0005, c)
  }, { turn: 0, gap: 0.0015, vary: 0.13 }),
  booklet: form(0.105, 0.007, 0.145, (b, s) => {
    const { w, h, d } = s, c = s.c || s.pick(['#7d3b3a', '#3c5470', '#5c6b52', '#8a6a48'])
    b.box('matte', '#ece4d2', -w / 2 + 0.002, 0.001, -d / 2 + 0.002, w / 2 - 0.002, h - 0.001, d / 2 - 0.002, { r: 0.0004 })
    b.box('satin', c, -w / 2, 0, -d / 2, w / 2, 0.0013, d / 2, { r: 0.0004 })
    b.box('satin', c, -w / 2, h - 0.0013, -d / 2, w / 2, h, d / 2, { r: 0.0004 })
    onTop(b, h, () => tag(b, s.text, 0, d * 0.14, 0, w * 0.84, 0.05, '#dcc28a'))
  }, { stack: true }),
  packet: form(0.11, 0.065, 0.03, (b, s) => packet(b, s, PAPER, s.c || s.pick(TONES)), { vary: 0.08, stack: true }),
  longbox: form(0.3, 0.05, 0.05, (b, s) => packet(b, s, s.c || '#e9e4d8', s.pick(TONES)), { stack: true }),
  carton: form(0.16, 0.1, 0.12, (b, s) => {
    const { w, h, d } = s
    b.box('matte', KRAFT, -w / 2, 0, -d / 2, w / 2, h, d / 2, { r: 0.0018 })
    onTop(b, h, () => {
      b.decal(s.blank, -w / 2 + 0.002, -0.0006, w / 2 - 0.002, 0.0006, 0.0002, '#8d714f')
      b.decal(s.blank, -w * 0.46, -0.017, w * 0.46, 0.017, 0.0005, '#d9c19a')
      tag(b, s.text, 0, 0, 0.0004, w * 0.8, 0.032, '#d9c19a')
    })
    tag(b, s.text, 0, h * 0.52, d / 2, w * 0.8, h * 0.5, PAPER)
  }, { vary: 0.16, stack: true }),
  tissue: form(0.19, 0.1, 0.1, (b, s) => {
    const { w, d } = s, h = 0.062, c = s.pick(['#b8d0d8', '#d8c3b4', '#c5d1b8', '#d9d0e0'])
    b.cushion('satin', c, -w / 2, 0, -d / 2, w / 2, h, d / 2, { r: 0.016, corner: 0.02, bulge: 0.004 })
    tag(b, s.text, 0, h * 0.5, d / 2, w * 0.7, h * 0.6, c)
    for (const k of [-1, 1]) {
      b.sheet('matte', '#fbfaf6', (u, v) => [(u - 0.5) * 0.1 * (1 - v * 0.35), h + v * 0.038, k * v * 0.016 + Math.sin(u * 9 + k) * 0.004 * v], 8, 3)
      b.sheet('matte', '#fbfaf6', (u, v) => [(u - 0.5) * 0.1 * (1 - v * 0.35), h + v * 0.038, k * v * 0.016 + Math.sin(u * 9 + k) * 0.004 * v], 8, 3, { flip: true })
    }
  }, { stack: true }),
  paperroll: form(0.11, 0.1, 0.11, (b, s) => b.lathe('matte', '#f7f5f0', [[0.02, 0], [s.w / 2, 0], [s.w / 2, s.h], [0.02, s.h], [0.02, 0]], { seg: 24 }), { stack: true }),

  // ---------- 瓶罐 ----------
  pills: form(0.05, 0.09, 0.05, (b, s) => {
    const r = s.w / 2, y = s.h - 0.02, c = s.c || s.pick(['#f3f1ea', '#b5722e', '#f3f1ea', '#5f7f6a'])
    b.lathe('paint', c, [[0, 0], [r - 0.002, 0], [r, 0.002], [r, y - 0.012], [r * 0.78, y], [r * 0.78, y + 0.002], [0, y + 0.002]], { seg: 20 })
    b.cyl('paint', '#f3f1ea', 0, y, s.h, 0, r * 0.86, r * 0.86, { seg: 20 })
    label(b, s, r, 0.012, y - 0.016, s.pick(['#e8d9b8', '#cfe0dc', '#ecd2c4', '#dfe3ea'], 3))
  }),
  pump: form(0.075, 0.2, 0.075, (b, s) => {
    const r = s.w / 2, y = s.h * 0.78, c = s.c || s.pick(['#e8e2d4', '#c5d6d2', '#d9c3b0', '#b8c4d4', '#e2d6de'])
    b.lathe('paint', c, [[0, 0], [r - 0.004, 0], [r, 0.004], [r, y - 0.018], [r * 0.8, y - 0.004], [0.014, y], [0, y]], { seg: 24 })
    b.cyl('paint', '#f3f1ea', 0, y, y + 0.014, 0, 0.014)
    b.cyl('paint', '#f3f1ea', 0, y + 0.014, s.h - 0.012, 0, 0.004, 0.004, { seg: 8 })
    b.box('paint', '#f3f1ea', -0.008, s.h - 0.012, -0.012, 0.008, s.h, 0.038, { r: 0.004 })
    label(b, s, r, 0.03, y - 0.034, '#fbfaf6')
  }),
  spray: form(0.085, 0.26, 0.06, (b, s) => {
    const { w, d, h } = s, y = h - 0.055, c = s.c || s.pick(['#dfe6e4', '#7fb0c9', '#8fb89a', '#e0b85a'])
    flask(b, 'paint', c, w, d, 0.02, y, 0.026)
    b.cyl('paint', '#c8553d', 0, y, y + 0.014, 0, 0.014)
    b.box('paint', '#c8553d', -0.011, y + 0.014, -0.03, 0.011, h, 0.036, { r: 0.006 })
    face(b, 0, h - 0.016, 0.036, () => b.cyl('paint', '#f3f1ea', 0, 0, 0.012, 0, 0.006, 0.005, { seg: 10 }))
    b.at(0, h - 0.028, 0.026, [0.45, 0, 0], () => b.box('paint', '#f3f1ea', -0.006, -0.036, -0.003, 0.006, 0, 0.003))
    b.decal(s.blank, -w * 0.38, y * 0.16, w * 0.38, y * 0.68, d / 2 + 0.0004, '#fbfaf6')
    tag(b, s.text, 0, y * 0.44, d / 2 + 0.0004, w * 0.74, 0.04, '#fbfaf6')
  }),
  aerosol: form(0.046, 0.15, 0.046, (b, s) => {
    const r = s.w / 2, y = s.h - 0.032, c = s.c || s.pick(['#e9e6dd', '#c5d6d2', '#d9c3b0'])
    b.lathe('paint', c, [[0, 0], [r - 0.002, 0], [r, 0.003], [r, y - 0.01], [r * 0.8, y], [0, y]], { seg: 20 })
    b.lathe('paint', '#f3f1ea', [[r * 0.86, y - 0.004], [r * 0.86, s.h - 0.006], [r * 0.7, s.h], [0, s.h]], { seg: 20 })
    label(b, s, r, 0.02, y - 0.02, '#fbfaf6', 1.3)
  }),
  jug: form(0.15, 0.26, 0.09, (b, s) => {
    const { w, d, h } = s, y = h - 0.035, c = s.c || s.pick(['#3f7cac', '#6b8f3c', '#7a6a9c', '#d9a441']), x = -w * 0.08, bw = w * 0.84
    b.at(x, 0, 0, 0, () => {
      flask(b, 'paint', c, bw, d, 0.03, y, 0.044)
      b.lathe('paint', '#f3f1ea', [[0.024, y - 0.002], [0.024, h - 0.003], [0.021, h], [0, h]], { seg: 18 })
      b.decal(s.blank, -bw * 0.36, y * 0.18, bw * 0.36, y * 0.66, d / 2 + 0.0004, '#fbfaf6')
      tag(b, s.text, 0, y * 0.43, d / 2 + 0.0004, bw * 0.7, 0.05, '#fbfaf6')
    })
    b.tube('paint', c, curve([[x + 0.02, y - 0.004, 0], [w * 0.36, y - 0.012, 0], [w * 0.42, y * 0.68, 0], [x + bw / 2 - 0.006, y * 0.5, 0]], 12), 0.0085)
  }),
  bottle: form(0.068, 0.27, 0.068, (b, s) => {
    const r = s.w / 2, h = s.h, c = s.c || '#3a2118'
    b.lathe('gloss', c, [[0, 0], [r - 0.003, 0], [r, 0.003], [r, h * 0.58], [r * 0.9, h * 0.66], [0.016, h * 0.77], [0.0125, h * 0.92], [0, h * 0.92]], { seg: 24 })
    b.cyl('paint', s.cap || '#b5463a', 0, h * 0.89, h, 0, 0.0145, 0.0145, { seg: 16 })
    label(b, s, r, h * 0.17, h * 0.5, '#efe3c8')
  }),
  jar: form(0.074, 0.105, 0.074, (b, s) => {
    const r = s.w / 2, y = s.h - 0.018, c = s.c || s.pick(['#c98a2b', '#8a3b22', '#b5463a', '#6b4a2f'])
    b.lathe('gloss', c, [[0, 0], [r - 0.004, 0], [r, 0.004], [r, y - 0.01], [r * 0.86, y], [0, y]], { seg: 24 })
    b.lathe('metal', s.cap || '#c9a24b', [[r * 0.93, y - 0.001], [r * 0.93, s.h - 0.002], [r * 0.9, s.h], [0, s.h]], { seg: 24 })
    label(b, s, r, 0.016, y - 0.016, '#f3ead6')
  }),
  can: form(0.066, 0.12, 0.066, (b, s) => {
    const r = s.w / 2, h = s.h, c = s.c || s.pick(TONES)
    b.lathe('metal', STEEL, [[0, 0.003], [r * 0.76, 0], [r * 0.86, 0.006], [r, 0.012]], { seg: 22 })
    b.lathe('paint', c, [[r, 0.012], [r, h - 0.012]], { seg: 22 })
    b.lathe('metal', STEEL, [[r, h - 0.012], [r * 0.84, h - 0.001], [r * 0.8, h], [r * 0.78, h - 0.004], [0, h - 0.004]], { seg: 22 })
    b.box('metal', STEEL, -0.007, h - 0.004, -0.006, 0.007, h - 0.0025, 0.016, { r: 0.0005 })
    label(b, s, r, h * 0.3, h * 0.72, '#f3ead6', 0.95)
  }),
  tin: form(0.085, 0.11, 0.085, (b, s) => {
    const r = s.w / 2, h = s.h, c = s.c || s.pick(['#a9b08f', '#c98b6b', '#8fa9b5', '#d6a75c'])
    b.lathe('metal', STEEL, [[0, 0.002], [r - 0.003, 0], [r + 0.001, 0.001], [r + 0.001, 0.004], [r - 0.001, 0.005]], { seg: 24 })
    b.lathe('paint', c, [[r - 0.0005, 0.005], [r - 0.0005, h - 0.005]], { seg: 24 })
    b.lathe('metal', STEEL, [[r - 0.001, h - 0.005], [r + 0.001, h - 0.004], [r + 0.001, h], [r - 0.003, h], [r - 0.004, h - 0.004], [0, h - 0.004]], { seg: 24 })
    label(b, s, r, h * 0.2, h * 0.8, '#f3ead6', 1.2)
  }, { stack: true }),
  milk: form(0.07, 0.2, 0.07, (b, s) => {
    const { w, h, d } = s, y = h * 0.78, y1 = h * 0.94, c = s.c || '#5b8fb8', x = w / 2, z = d / 2
    b.box('satin', '#f7f6f2', -x, 0, -z, x, y, z, { r: 0.0015 })
    quad(b, 'satin', '#f7f6f2', [[-x, y, z], [x, y, z], [x, y1, 0.0015], [-x, y1, 0.0015]])
    quad(b, 'satin', '#f7f6f2', [[x, y, -z], [-x, y, -z], [-x, y1, -0.0015], [x, y1, -0.0015]])
    for (const k of [-1, 1]) quad(b, 'satin', '#ebe9e2', k > 0 ? [[x, y, z], [x, y, -z], [x * 0.55, y1, 0], [x * 0.55, y1, 0.0001]] : [[-x, y, -z], [-x, y, z], [-x * 0.55, y1, 0.0001], [-x * 0.55, y1, 0]])
    b.box('satin', '#f7f6f2', -x, y1 - 0.001, -0.0015, x, h, 0.0015, { r: 0.0004 })
    b.decal(s.blank, -x + 0.002, 0.003, x - 0.002, y * 0.42, z + 0.0004, c)
    tag(b, s.text, 0, y * 0.66, z, w * 0.9, 0.05, '#f7f6f2')
  }),
  eggs: form(0.26, 0.075, 0.11, (b, s) => {
    b.box('matte', '#b3a690', -s.w / 2, 0, -s.d / 2, s.w / 2, 0.034, s.d / 2, { r: 0.008 })
    for (let i = 0; i < 10; i++) ball(b, 'satin', ['#d9b08c', '#e3c4a4', '#cfa27c'][i % 3], (i % 5 - 2) * s.w * 0.19, 0.046, (i < 5 ? -1 : 1) * s.d * 0.23, 0.0205, 0.0275, 12, 7)
  }),

  // ---------- 软管与小件 ----------
  tube: form(0.15, 0.034, 0.05, (b, s) => {
    const L = s.w - 0.02, r = s.h / 2, c = s.c || s.pick(['#eef0ee', '#cfe0dc', '#ecd2c4', '#f0e2b6'])
    lay(b, L, r, () => {
      b.loft('paint', c, [[0, 0.0012, s.d / 2], [0.012, 0.0014, s.d / 2], [L * 0.35, r * 0.72, s.d * 0.46], [L * 0.75, r * 0.94, r * 1.12], [L - 0.006, r * 0.9, r * 0.9], [L, r * 0.5, r * 0.5]].map(([y, rx, rz]) => ringOf(y, ellipse(rx, rz, 18))), { capTop: true, capBottom: true })
      b.cyl('paint', s.cap || s.pick(TONES, 5), 0, L - 0.002, L + 0.02, 0, r * 0.62, r * 0.56, { seg: 14 })
    }, -s.w / 2)
    arcTag(b, s, r * 0.42, r * 1.3, L * 0.5, c, 0.3)
  }),
  stick: form(0.02, 0.07, 0.02, (b, s) => {
    const r = s.w / 2, c = s.c || s.pick(TONES)
    b.cyl('paint', '#f3f1ea', 0, 0, s.h * 0.62, 0, r)
    b.lathe('paint', c, [[r * 1.02, s.h * 0.6], [r * 1.02, s.h - 0.002], [r * 0.9, s.h], [0, s.h]], { seg: 14 })
    b.wrap(s.text, r + 0.0006, s.h * 0.26, s.h * 0.26 + r * 0.7, 1.4, '#f3f1ea')
  }),
  cartridge: form(0.28, 0.048, 0.048, (b, s) => {
    const r = s.h / 2, L = s.w * 0.76
    lay(b, L, r, () => {
      b.cyl('paint', '#eceae4', 0, 0, L, 0, r, r, { seg: 20 })
      b.cyl('paint', '#c8553d', 0, L, L + s.w * 0.24, 0, 0.0085, 0.0025, { seg: 12 })
    }, -s.w / 2)
    b.at(-s.w * 0.12, 0, 0, 0, () => arcTag(b, s, r, r, L * 0.72, '#d9c19a', 0.5))
  }),
  icebag: form(0.17, 0.045, 0.13, (b, s) => { b.pillow('gloss', '#8fbdd6', s.w, s.d, s.h); onTop(b, s.h, () => tag(b, s.text, 0, 0, 0.001, 0.08, 0.03, '#c4dfea')) }, { stack: true }),
  candles: form(0.13, 0.13, 0.06, (b, s) => {
    [[-0.04, 0.13, 0.0135], [0, 0.1, 0.0135], [0.042, 0.075, 0.0175]].forEach(([x, h, r], i) => {
      b.lathe('satin', ['#efe6d2', '#e6d3b8', '#d98f6e'][i], [[0, 0], [r, 0], [r, h - 0.008], [r * 0.8, h - 0.006], [0, h - 0.009]], { x, z: i % 2 * 0.012, seg: 16 })
      b.cyl('matte', '#3b332c', x, h - 0.009, h, i % 2 * 0.012, 0.0009, 0.0009, { seg: 6 })
    })
  }),
  lighter: form(0.026, 0.08, 0.013, (b, s) => {
    b.box('gloss', s.pick(TONES), -s.w / 2, 0, -s.d / 2, s.w / 2, s.h * 0.78, s.d / 2, { r: 0.004 })
    b.box('metal', STEEL, -s.w / 2, s.h * 0.78, -s.d / 2, s.w / 2, s.h, s.d / 2, { r: 0.002 })
  }),
  keys: form(0.1, 0.008, 0.08, (b, s) => {
    b.tube('metal', STEEL, Array.from({ length: 18 }, (_, i) => [Math.cos(i / 18 * TAU) * 0.015 - 0.025, 0.003, Math.sin(i / 18 * TAU) * 0.015]), 0.0011, { closed: true, seg: 5 })
    ;[[0.3, '#c9ccce'], [-0.25, '#b9975a'], [-0.85, '#c9ccce']].forEach(([a, c], i) => b.at(-0.018, 0.001 + i * 0.002, 0, a, () => {
      b.cyl('metal', c, 0.016, 0, 0.0018, 0, 0.0105, 0.0105, { seg: 14 })
      b.box('metal', c, 0.022, 0, -0.0035, 0.058, 0.0018, 0.0035, { r: 0.0004 })
      for (const x of [0.036, 0.044, 0.052]) b.box('metal', c, x, 0, 0.003, x + 0.004, 0.0018, 0.006, { r: 0.0003 })
    }))
  }),
  clipper: form(0.075, 0.016, 0.014, (b, s) => {
    b.box('chrome', STEEL, -s.w / 2, 0, -s.d / 2, s.w / 2, 0.004, s.d / 2, { r: 0.001 })
    b.at(0, 0.005, 0, [0, 0, 0.1], () => b.box('chrome', STEEL, -s.w / 2, 0, -s.d / 2, s.w / 2, 0.003, s.d / 2, { r: 0.001 }))
  }),
  pens: form(0.08, 0.17, 0.08, (b, s) => {
    const r = s.w / 2
    b.lathe('paint', '#3f4347', hollow(r, r, 0.095, 0.0025), { seg: 22 })
    for (let i = 0; i < 6; i++) {
      const a = i * 1.1 + 0.3, c = ['#2b2d30', '#3f7cac', '#c8553d', '#d9a441', '#2b2d30', '#5b8e7d'][i]
      b.rod('paint', c, [Math.cos(a) * 0.008, 0.006, Math.sin(a) * 0.008], [Math.cos(a) * r * 0.82, s.h * (0.86 + 0.14 * hash(i + s.id)), Math.sin(a) * r * 0.82], 0.0042, 0.0042, { seg: 8 })
    }
  }),

  // ---------- 数码 ----------
  phone: form(0.075, 0.009, 0.155, (b, s) => {
    b.box('metal', '#6d7075', -s.w / 2, 0, -s.d / 2, s.w / 2, s.h - 0.0006, s.d / 2, { r: 0.003 })
    b.box('gloss', '#101216', -s.w / 2 + 0.002, s.h - 0.002, -s.d / 2 + 0.002, s.w / 2 - 0.002, s.h, s.d / 2 - 0.002, { r: 0.0006 })
  }, { stack: true }),
  slab: form(0.072, 0.015, 0.14, (b, s) => {
    const c = s.c || '#e9e8e4'
    b.cushion('paint', c, -s.w / 2, 0, -s.d / 2, s.w / 2, s.h, s.d / 2, { r: 0.004, corner: 0.01, bulge: 0 })
    onTop(b, s.h, () => {
      tag(b, s.text, 0, 0.01, 0, s.w * 0.86, 0.03, s.c ? '#cfcfcb' : c)
      for (let i = 0; i < 4; i++) b.decal(s.blank, -0.012 + i * 0.007, -s.d * 0.4, -0.009 + i * 0.007, -s.d * 0.4 + 0.003, 0.0005, '#3f9a6b')
    })
  }, { stack: true }),
  tablet: form(0.25, 0.008, 0.175, (b, s) => {
    b.box('metal', '#a9abad', -s.w / 2, 0, -s.d / 2, s.w / 2, s.h - 0.0006, s.d / 2, { r: 0.003 })
    b.box('gloss', '#101216', -s.w / 2 + 0.004, s.h - 0.002, -s.d / 2 + 0.004, s.w / 2 - 0.004, s.h, s.d / 2 - 0.004, { r: 0.0006 })
  }, { stack: true }),
  laptop: form(0.32, 0.018, 0.22, (b, s) => {
    b.cushion('metal', '#b9bbbd', -s.w / 2, 0.001, -s.d / 2, s.w / 2, s.h / 2 - 0.0005, s.d / 2, { r: 0.003, corner: 0.012, bulge: 0 })
    b.cushion('metal', '#b9bbbd', -s.w / 2, s.h / 2 + 0.0005, -s.d / 2, s.w / 2, s.h, s.d / 2, { r: 0.003, corner: 0.012, bulge: 0 })
  }, { stack: true }),
  router: form(0.23, 0.19, 0.15, (b, s) => {
    b.cushion('paint', '#eceae5', -s.w / 2, 0.003, -s.d / 2, s.w / 2, 0.032, s.d / 2, { r: 0.008, corner: 0.02, bulge: 0.002 })
    for (let i = 0; i < 4; i++) {
      const x = (i - 1.5) * s.w * 0.27
      b.rod('paint', '#eceae5', [x, 0.024, -s.d / 2 + 0.008], [x * 1.12, s.h, -s.d / 2 + 0.002], 0.0062, 0.0052, { seg: 10 })
    }
    for (let i = 0; i < 5; i++) b.decal(s.blank, -0.03 + i * 0.013, 0.015, -0.026 + i * 0.013, 0.017, s.d / 2 + 0.001, '#3f9a6b')
  }),
  gamepad: form(0.16, 0.055, 0.11, (b, s) => {
    const c = s.c || '#33363b'
    b.cushion('satin', c, -0.056, 0.012, -0.045, 0.056, 0.047, 0.018, { r: 0.014, corner: 0.02, bulge: 0.003 })
    for (const k of [-1, 1]) {
      b.at(k * 0.056, 0.026, -0.008, [1.25, k * 0.28, 0], () => ball(b, 'satin', c, 0, 0.026, 0, 0.023, 0.052, 16, 8))
      b.cyl('matte', '#1d1f22', k * 0.024, 0.046, 0.055, 0.004, 0.0085, 0.0095, { seg: 14 })
    }
    ;[['#d9a441', 0, -1], ['#c8553d', 1, 0], ['#5b8e7d', 0, 1], ['#3f7cac', -1, 0]].forEach(([k, x, z]) => b.cyl('gloss', k, 0.044 + x * 0.009, 0.047, 0.052, -0.02 + z * 0.009, 0.0038, 0.0038, { seg: 10 }))
    b.box('matte', '#1d1f22', -0.056, 0.046, -0.023, -0.034, 0.051, -0.017, { r: 0.001 })
    b.box('matte', '#1d1f22', -0.048, 0.046, -0.031, -0.042, 0.051, -0.009, { r: 0.001 })
  }),
  camera: form(0.13, 0.09, 0.09, (b, s) => {
    const { w } = s
    b.box('matte', '#2a2b2e', -w / 2, 0, -0.04, w / 2, 0.062, 0.006, { r: 0.006 })
    b.box('metal', '#a9abad', -w / 2, 0.06, -0.038, w / 2, 0.075, 0.004, { r: 0.004 })
    b.box('metal', '#a9abad', -0.02, 0.074, -0.032, 0.02, s.h, 0.002, { r: 0.005 })
    b.cyl('metal', '#55585c', w * 0.34, 0.075, 0.083, -0.016, 0.0095)
    face(b, 0, 0.034, 0.005, () => {
      b.lathe('satin', '#1f2023', [[0.03, 0], [0.03, 0.014], [0.0275, 0.016], [0.0275, 0.04], [0.024, 0.042], [0.021, 0.034], [0, 0.034]], { seg: 24 })
      b.lathe('gloss', '#1a2436', [[0.021, 0.0345], [0.012, 0.039], [0, 0.0405]], { seg: 24 })
    })
  }),
  buds: form(0.062, 0.03, 0.05, (b, s) => {
    b.cushion('gloss', '#f1f0ec', -s.w / 2, 0, -s.d / 2, s.w / 2, s.h, s.d / 2, { r: 0.012, corner: 0.02, bulge: 0.001 })
    b.box('matte', '#8f918f', -s.w / 2 + 0.006, s.h * 0.62, s.d / 2 - 0.004, s.w / 2 - 0.006, s.h * 0.64, s.d / 2 + 0.0002, { r: 0.0002 })
  }),
  headset: form(0.18, 0.19, 0.08, (b, s) => {
    b.tube('satin', DARK, curve([[-0.078, 0.06, 0], [-0.074, 0.13, 0], [0, s.h - 0.008, 0], [0.074, 0.13, 0], [0.078, 0.06, 0]], 18), 0.008)
    for (const k of [-1, 1]) b.at(k * 0.07, 0.05, 0, [0, 0, k * PI / 2], () => b.lathe('fabric', '#3b3d41', [[0, -0.018], [0.036, -0.016], [0.042, 0], [0.036, 0.016], [0, 0.018]], { seg: 18 }))
  }),
  remote: form(0.045, 0.02, 0.17, (b, s) => {
    b.cushion('satin', DARK, -s.w / 2, 0, -s.d / 2, s.w / 2, s.h - 0.003, s.d / 2, { r: 0.006, corner: 0.012, bulge: 0 })
    b.cyl('paint', '#c8553d', 0, s.h - 0.004, s.h, -s.d * 0.4, 0.005, 0.005, { seg: 10 })
    for (let i = 0; i < 12; i++) b.box('matte', '#d7d5cf', (i % 3 - 1) * 0.0125 - 0.004, s.h - 0.004, -0.04 + Math.floor(i / 3) * 0.018, (i % 3 - 1) * 0.0125 + 0.004, s.h, -0.031 + Math.floor(i / 3) * 0.018, { r: 0.001 })
  }),
  speaker: form(0.12, 0.17, 0.12, (b, s) => {
    b.lathe('fabric', '#6d7278', [[0, 0], [s.w / 2 - 0.006, 0], [s.w / 2, 0.01], [s.w / 2, s.h - 0.012], [s.w / 2 - 0.012, s.h], [0, s.h]], { seg: 28 })
    b.cyl('gloss', '#1d1f22', 0, s.h, s.h + 0.001, 0, s.w * 0.34, s.w * 0.34, { seg: 24 })
  }),
  coil: form(0.13, 0.03, 0.13, (b, s) => {
    const r = s.thick || 0.0026, c = s.c || s.pick(['#e9e7e1', '#33363b', '#d6d3cb']), path = []
    for (let i = 0; i <= 90; i++) {
      const a = i / 20 * TAU, k = s.w / 2 - r * 1.2 - (i % 20) / 20 * r * 1.6 - Math.floor(i / 20) * r * 0.5
      path.push([Math.cos(a) * k, r + (i / 90) * r * 5 + Math.sin(a * 2.3) * r * 0.5, Math.sin(a) * k * 0.86])
    }
    b.tube('satin', c, path, r, { seg: 6 })
    b.at(s.w / 2 - r * 3, r * 4, 0, 0, () => b.lathe('matte', '#4a4d52', [[0, -r * 4], [r * 3, -r * 4], [r * 5, 0], [r * 3, r * 4], [0, r * 4]], { seg: 10 }))
    const [x, , z] = path[path.length - 1], len = s.grip ? 0.09 : 0.032, w = s.grip ? 0.011 : 0.0055
    face(b, x * 0.98, r * 5, z, () => s.grip ? b.cyl('paint', s.grip, 0, -0.01, len, 0, w, w * 0.85) : b.box('paint', c, -w, 0, -0.003, w, len, 0.003))
  }, { stack: true }),
  charger: form(0.14, 0.05, 0.075, (b, s) => {
    b.box('paint', '#f1f0ec', -s.w / 2, 0, -0.024, -s.w / 2 + 0.05, 0.045, 0.024, { r: 0.006 })
    for (const z of [-0.0065, 0.0065]) b.box('metal', STEEL, -s.w / 2 + 0.016 + z, 0.044, -0.001, -s.w / 2 + 0.022 + z, 0.05, 0.001, { r: 0.0004 })
    b.at(0.03, 0, 0, 0, () => GOODS.coil.draw(b, like(s, { w: 0.075, d: 0.075, c: '#f1f0ec' })))
  }),
  plug: form(0.06, 0.065, 0.05, (b, s) => {
    b.box('paint', '#f1f0ec', -s.w / 2, 0, -s.d / 2, s.w / 2, s.h - 0.012, s.d / 2, { r: 0.008 })
    for (const x of [-0.011, 0.011]) b.box('metal', STEEL, x - 0.003, s.h - 0.013, -0.001, x + 0.003, s.h, 0.001, { r: 0.0004 })
    for (const x of [-0.009, 0.009]) b.decal(s.blank, x - 0.0025, 0.02, x + 0.0025, 0.032, s.d / 2 + 0.0004, '#3b3d41')
  }),
  strip: form(0.3, 0.04, 0.06, (b, s) => {
    b.box('paint', '#f1f0ec', -s.w / 2, 0, -s.d / 2, s.w / 2, s.h, s.d / 2, { r: 0.007 })
    onTop(b, s.h, () => { for (let i = 0; i < 5; i++) for (const k of [-1, 1]) b.decal(s.blank, -0.1 + i * 0.05 + k * 0.006 - 0.0016, -0.006, -0.1 + i * 0.05 + k * 0.006 + 0.0016, 0.006, 0.0004, '#3b3d41') })
  }),

  // ---------- 工具 ----------
  screwdriver: form(0.21, 0.03, 0.03, (b, s) => lay(b, s.w, s.h / 2, () => {
    const c = s.pick(['#c8553d', '#d9a441', '#3f7cac'])
    b.lathe('paint', c, [[0, 0], [0.011, 0.001], [0.0145, 0.012], [0.0125, 0.03], [0.0145, 0.05], [0.0125, 0.075], [0.008, 0.094], [0, 0.095]], { seg: 14 })
    b.cyl('metal', STEEL, 0, 0.094, s.w - 0.008, 0, 0.0032, 0.0032, { seg: 8 })
    b.box('metal', '#8f9296', -0.0012, s.w - 0.01, -0.004, 0.0012, s.w, 0.004, { r: 0.0004 })
  }), { stack: true }),
  hammer: form(0.3, 0.03, 0.115, (b, s) => {
    lay(b, s.w - 0.02, 0.015, () => b.lathe('wood', '#c79f6e', [[0, 0], [0.012, 0.001], [0.0135, 0.02], [0.011, 0.12], [0.0095, s.w - 0.03], [0, s.w - 0.02]], { seg: 12 }), -s.w / 2)
    b.box('metal', '#6d7075', s.w / 2 - 0.032, 0.002, -0.022, s.w / 2 - 0.004, 0.028, 0.034, { r: 0.003 })
    face(b, s.w / 2 - 0.018, 0.015, 0.033, () => b.lathe('metal', '#8f9296', [[0.01, 0], [0.014, 0.006], [0.014, 0.022], [0, 0.0235]], { seg: 16 }))
    b.at(s.w / 2 - 0.018, 0.015, -0.02, [-PI / 2 + 0.16, 0, 0], () => b.box('metal', '#8f9296', -0.012, 0, -0.003, 0.012, 0.036, 0.003, { r: 0.002 }))
  }),
  wrench: form(0.2, 0.012, 0.06, (b, s) => {
    b.box('chrome', STEEL, -s.w / 2, 0.001, -0.009, s.w / 2 - 0.035, 0.009, 0.009, { r: 0.003 })
    b.at(s.w / 2 - 0.034, 0, 0.002, 0.35, () => {
      b.box('chrome', STEEL, -0.012, 0, -0.022, 0.012, 0.011, 0.02, { r: 0.004 })
      b.box('chrome', STEEL, 0.008, 0, -0.024, 0.036, 0.011, -0.012, { r: 0.003 })
      b.box('chrome', STEEL, 0.008, 0, 0.004, 0.03, 0.011, 0.016, { r: 0.003 })
      b.cyl('metal', '#6d7075', 0.004, 0.0105, 0.0125, 0.011, 0.0055)
    })
  }, { stack: true }),
  pliers: form(0.18, 0.016, 0.075, (b, s) => {
    for (const k of [-1, 1]) {
      b.tube('paint', s.pick(['#c8553d', '#3f7cac']), curve([[-s.w / 2 + 0.006, 0.008, k * 0.026], [-0.03, 0.008, k * 0.03], [0.02, 0.008, k * 0.008]], 10), 0.0062)
      b.at(0.02, 0, 0, k * 0.05, () => b.box('metal', '#8f9296', 0, 0.002, k > 0 ? 0.0003 : -0.012, 0.07, 0.014, k > 0 ? 0.012 : -0.0003, { r: 0.003 }))
    }
    b.cyl('metal', '#6d7075', 0.024, 0.013, 0.0165, 0, 0.0075)
  }),
  tape: form(0.075, 0.072, 0.036, (b, s) => {
    b.at(0, s.h / 2, -s.d / 2, [PI / 2, 0, 0], () => {
      b.loft('satin', '#e0b23c', [ringOf(0, roundRect(s.w, s.h, 0.024)), ringOf(s.d, roundRect(s.w, s.h, 0.024))], { capTop: true, capBottom: true })
      b.cyl('matte', DARK, 0, s.d, s.d + 0.001, 0, 0.021, 0.021, { seg: 20 })
    })
    b.box('metal', '#e8d58a', s.w / 2 - 0.004, 0.004, -0.008, s.w / 2 + 0.008, 0.0052, 0.008, { r: 0.0004 })
  }),
  drill: form(0.23, 0.21, 0.08, (b, s) => {
    const c = s.pick(['#3f7cac', '#5b8e7d', '#d9a441']), y = s.h - 0.032
    lay(b, 0.23, y, () => {
      b.lathe('paint', c, [[0, 0], [0.026, 0.003], [0.031, 0.02], [0.031, 0.1], [0.026, 0.122], [0.02, 0.128]], { seg: 18 })
      b.lathe('paint', DARK, [[0.02, 0.126], [0.02, 0.15], [0.012, 0.172], [0, 0.173]], { seg: 16 })
      b.cyl('metal', STEEL, 0, 0.17, 0.23, 0, 0.003, 0.003, { seg: 8 })
    })
    b.at(-0.062, 0.03, 0, [0, 0, 0.13], () => b.box('satin', DARK, -0.019, 0, -0.017, 0.019, y - 0.045, 0.017, { r: 0.012 }))
    b.box('paint', '#c8553d', -0.044, y - 0.06, -0.006, -0.034, y - 0.032, 0.006, { r: 0.003 })
    b.box('paint', c, -0.105, 0, -s.d / 2, -0.005, 0.042, s.d / 2, { r: 0.008 })
  }),
  scissors: form(0.2, 0.012, 0.085, (b, s) => {
    const c = s.pick(['#c8553d', '#33363b', '#3f7cac'])
    for (const k of [-1, 1]) {
      b.at(0.004, k > 0 ? 0.002 : 0.0045, 0, k * 0.1, () => b.box('chrome', STEEL, -0.03, 0, -0.006, 0.096, 0.0022, 0.006, { r: 0.001 }))
      b.tube('paint', c, Array.from({ length: 16 }, (_, i) => [-0.062 + Math.cos(i / 16 * TAU) * 0.03, 0.006, k * 0.022 + Math.sin(i / 16 * TAU) * 0.0165]), 0.0046, { closed: true, seg: 7 })
    }
    b.cyl('metal', '#8f9296', 0.004, 0.002, 0.009, 0, 0.0045)
  }),
  stapler: form(0.15, 0.058, 0.036, (b, s) => {
    const c = s.pick(['#33363b', '#3f7cac', '#c8553d'])
    b.box('paint', '#33363b', -s.w / 2, 0, -s.d / 2, s.w / 2, 0.009, s.d / 2, { r: 0.004 })
    b.at(-s.w / 2 + 0.004, 0.012, 0, [0, 0, 0.13], () => {
      b.box('metal', STEEL, 0, 0, -0.008, s.w - 0.012, 0.012, 0.008, { r: 0.001 })
      b.box('paint', c, 0, 0.01, -s.d / 2 + 0.004, s.w - 0.008, 0.026, s.d / 2 - 0.004, { r: 0.008 })
    })
  }),
  batteries: form(0.066, 0.05, 0.034, (b, s) => {
    const n = Math.max(2, Math.min(8, s.count || 8))
    for (let i = 0; i < n; i++) {
      const x = (i % 4 - 1.5) * 0.0158, z = (i < 4 ? 1 : -1) * 0.008
      b.cyl('paint', '#2f3338', x, 0, s.h * 0.68, z, 0.0072, 0.0072, { seg: 14 })
      b.cyl('metal', '#c98d4e', x, s.h * 0.68, s.h - 0.002, z, 0.0072, 0.0072, { seg: 14 })
      b.cyl('metal', STEEL, x, s.h - 0.002, s.h, z, 0.0028, 0.0028, { seg: 8 })
    }
  }, { packed: true }),
  torch: form(0.16, 0.042, 0.042, (b, s) => lay(b, s.w, s.h / 2, () => {
    const L = s.w, r = s.h / 2, m = '#4a4d52'
    b.lathe('metal', m, [[0, 0], [0.012, 0], [0.0145, 0.003], [0.0145, L * 0.62], [r * 0.98, L * 0.78], [r, L * 0.8], [r, L - 0.002], [r - 0.003, L], [r - 0.004, L - 0.004]], { seg: 20 })
    b.lathe('gloss', '#e8eef0', [[r - 0.003, L - 0.004], [0, L - 0.003]], { seg: 20 })
    for (let i = 0; i < 5; i++) b.lathe('matte', '#33363b', [[0.0145, 0.02 + i * 0.012], [0.0154, 0.022 + i * 0.012], [0.0154, 0.026 + i * 0.012], [0.0145, 0.028 + i * 0.012]], { seg: 16 })
  })),
  bikepump: form(0.28, 0.035, 0.05, (b, s) => {
    lay(b, s.w, 0.0165, () => {
      b.lathe('metal', '#3b3f44', [[0, 0], [0.0125, 0], [0.0125, s.w * 0.7], [0, s.w * 0.7]], { seg: 14 })
      b.cyl('metal', STEEL, 0, s.w * 0.68, s.w * 0.82, 0, 0.006, 0.006, { seg: 10 })
      b.lathe('satin', '#c8553d', [[0, s.w * 0.8], [0.0145, s.w * 0.8], [0.016, s.w * 0.88], [0.0135, s.w - 0.002], [0, s.w]], { seg: 14 })
    })
    b.tube('matte', DARK, curve([[-s.w / 2 + 0.01, 0.014, 0.008], [-s.w * 0.3, 0.006, 0.024], [0.02, 0.005, 0.021], [0.05, 0.005, 0.016]], 14), 0.0036, { seg: 6 })
  }),
  ulock: form(0.17, 0.034, 0.23, (b, s) => {
    const x = s.w / 2 - 0.012, z = s.d / 2 - 0.02
    b.tube('satin', '#33363b', curve([[-x, 0.017, z], [-x, 0.017, 0], [-x, 0.017, -z * 0.55], [-x * 0.62, 0.017, -z * 0.96], [0, 0.017, -z * 1.06], [x * 0.62, 0.017, -z * 0.96], [x, 0.017, -z * 0.55], [x, 0.017, 0], [x, 0.017, z]], 32), 0.0085)
    lay(b, s.w, 0.017, () => {
      b.lathe('satin', '#33363b', [[0, 0], [0.015, 0.001], [0.0165, 0.005], [0.0165, s.w - 0.005], [0.015, s.w - 0.001], [0, s.w]], { seg: 16 })
      b.lathe('paint', '#d9a441', [[0.0168, s.w * 0.42], [0.0172, s.w * 0.43], [0.0172, s.w * 0.57], [0.0168, s.w * 0.58]], { seg: 16 })
    }, -s.w / 2, z)
  }),
  padlock: form(0.05, 0.08, 0.022, (b, s) => {
    b.box('metal', '#c2a068', -s.w / 2, 0, -s.d / 2, s.w / 2, s.h * 0.55, s.d / 2, { r: 0.004 })
    b.tube('chrome', STEEL, curve([[-0.015, s.h * 0.5, 0], [-0.015, s.h * 0.78, 0], [0, s.h - 0.004, 0], [0.015, s.h * 0.78, 0], [0.015, s.h * 0.5, 0]], 14), 0.0036)
  }),
  taillight: form(0.048, 0.062, 0.036, (b, s) => {
    b.box('satin', DARK, -s.w / 2, 0, -s.d / 2, s.w / 2, s.h, 0.002, { r: 0.007 })
    b.box('gloss', '#c2281e', -s.w / 2 + 0.002, 0.002, 0, s.w / 2 - 0.002, s.h - 0.002, s.d / 2, { r: 0.008 })
    b.box('satin', DARK, -0.008, s.h * 0.2, -s.d / 2 - 0.004, 0.008, s.h * 0.85, -s.d / 2 + 0.002, { r: 0.002 })
  }),
  toolbag: form(0.2, 0.07, 0.1, (b, s) => {
    const c = s.c || '#3f4a55'
    b.cushion('fabric', c, -s.w / 2, 0, -s.d / 2, s.w / 2, s.h, s.d / 2, { r: 0.02, corner: 0.02, bulge: 0.006 })
    b.box('metal', '#8f9296', -s.w / 2 + 0.012, s.h * 0.68, s.d / 2 - 0.004, s.w / 2 - 0.012, s.h * 0.71, s.d / 2 + 0.0015, { r: 0.0006 })
    onTop(b, s.h + 0.006, () => tag(b, s.text, 0, 0, 0, s.w * 0.62, 0.03, '#e6d9b8'))
  }),

  // ---------- 穿戴与布 ----------
  cloth: form(0.26, 0.06, 0.2, (b, s) => {
    const { w, h, d } = s, c = s.c || s.pick(CLOTH), n = Math.max(2, Math.round(h / 0.022)), t = h / n
    for (let i = 0; i < n; i++) {
      const o = (hash(s.id + i * 3) - 0.5) * 0.006
      b.ao(i ? 1 : 0.85, () => b.cushion('fabric', c, -w / 2 + 0.003 + o, i * t, -d / 2 + 0.003, w / 2 - 0.003 + o, (i + 1) * t, d / 2 - 0.003 - o, { r: t * 0.46, corner: 0.012, bulge: 0.002 }))
    }
  }, { vary: 0.08, stack: true }),
  bedding: form(0.5, 0.2, 0.36, (b, s) => GOODS.cloth.draw(b, like(s, { c: s.c || s.pick(['#e6e0d4', '#c9d3d8', '#d8c9bd', '#b9c2b0']) })), { stack: true }),
  hang: form(0.075, 0.95, 0.46, (b, s) => {
    const { h, d } = s, c = s.c || s.pick(CLOTH), W = d / 2, T = s.w / 2, y0 = h - 0.075
    b.tube('metal', STEEL, curve([[0, y0, 0], [0, h - 0.03, 0], [0, h - 0.016, -0.014], [0, h - 0.002, 0], [0, h - 0.012, 0.014]], 12), 0.0018, { seg: 6 })
    const row = (y, half, thick, wave = 0) => Array.from({ length: 28 }, (_, i) => {
      const a = i / 28 * TAU, x = Math.cos(a), z = Math.sin(a)
      return [Math.sign(x) * Math.abs(x) ** 0.7 * thick + Math.sin(z * 9 + s.id) * wave, y, z * half]
    })
    const rows = []
    for (let i = 0; i <= 14; i++) {
      const k = i / 14, y = k * (y0 - 0.075), puff = s.puffy ? 1 + 0.32 * Math.abs(Math.sin(k * PI * 6)) : 1
      rows.push(row(y, W * (0.84 - 0.06 * Math.sin(k * PI)), T * (s.puffy ? 0.66 : 0.52) * puff, 0.007 * (1 - k)))
    }
    rows.push(row(y0 - 0.035, W * 0.7, T * 0.42), row(y0 - 0.008, W * 0.34, T * 0.34), row(y0 + 0.004, W * 0.2, T * 0.3))
    b.loft('fabric', c, rows, { capTop: true, capBottom: true })
    const long = h * (s.puffy ? 0.62 : 0.56)
    for (const k of [-1, 1]) b.tube('fabric', c, curve([[0, y0 - 0.05, k * W * 0.6], [0, y0 - 0.12, k * W * 0.84], [T * 0.2, y0 - long * 0.6, k * W * 0.92], [T * 0.1, y0 - long, k * W * 0.9]], 14), (t) => (0.022 + 0.018 * Math.sin(Math.min(1, t * 1.6) * PI * 0.5)) * (s.puffy ? 1.1 + 0.18 * Math.abs(Math.sin(t * PI * 5)) : 1), { seg: 10 })
  }, { turn: 0, gap: 0.012, rail: true }),
  shoes: form(0.2, 0.1, 0.28, (b, s) => {
    const c = s.c || s.pick(['#e4e1da', '#5b6470', '#a8806a', '#3f4347'])
    for (const k of [-1, 1]) {
      foot(b, k * 0.052, s.d, 0.09, [0.05, 0.075, 0.078, 0.066, 0.048, 0.038, 0.018], c, '#efece5')
      b.lathe('matte', '#4a463f', [[0.022, 0], [0, 0.001]], { x: k * 0.052, y: 0.0905, z: -s.d * 0.3, seg: 14 })
    }
  }),
  slippers: form(0.21, 0.07, 0.26, (b, s) => {
    const c = s.c || s.pick(CLOTH)
    for (const k of [-1, 1]) {
      foot(b, k * 0.055, s.d, 0.095, null, c, c)
      b.sheet('fabric', c, (u, v) => { const a = PI * (1 - u); return [k * 0.055 + Math.cos(a) * 0.046, 0.012 + Math.sin(a) * (0.03 + 0.016 * (1 - v)), s.d * (0.02 + v * 0.32)] }, 10, 4, { flip: true })
      b.sheet('fabric', c, (u, v) => { const a = PI * (1 - u); return [k * 0.055 + Math.cos(a) * 0.045, 0.012 + Math.sin(a) * (0.029 + 0.016 * (1 - v)), s.d * (0.02 + v * 0.32)] }, 10, 4)
    }
  }),
  boots: form(0.24, 0.3, 0.28, (b, s) => {
    const c = s.c || s.pick(['#5b7a5e', '#46586b', '#c9a24b'])
    for (const k of [-1, 1]) {
      const x = k * 0.062, z = -s.d * 0.22
      foot(b, x, s.d, 0.1, [0.06, 0.09, 0.1, 0.085, 0.055, 0.044, 0.02], c, '#8a7a5a', 'paint')
      b.loft('paint', c, [[0.06, 0.044, 0.056], [0.14, 0.041, 0.05], [s.h - 0.01, 0.05, 0.06], [s.h, 0.051, 0.061], [s.h, 0.046, 0.056], [s.h * 0.5, 0.04, 0.05]].map(([y, rx, rz]) => ringOf(y, ellipse(rx, rz, 20, x, z))))
    }
  }),
  hat: form(0.24, 0.12, 0.24, (b, s) => {
    const c = s.c || s.pick(CLOTH), r = s.w * 0.36
    b.lathe('fabric', c, [[0, 0.002], [s.w / 2, 0], [s.w / 2, 0.003], [r, 0.012], [r * 0.98, 0.05], [r * 0.8, s.h * 0.86], [r * 0.4, s.h], [0, s.h]], { seg: 26 })
  }),
  helmet: form(0.21, 0.15, 0.28, (b, s) => {
    const { w, h, d } = s, c = s.c || s.pick(['#e8e5dd', '#c8553d', '#3f7cac', '#5b8e7d']), y0 = 0.018
    const dome = (k) => Array.from({ length: 9 }, (_, i) => {
      const a = i / 8 * PI / 2
      return ringOf(y0 + Math.sin(a) * (h - y0) * k, ellipse(w / 2 * Math.cos(a) * k + 1e-4, d / 2 * Math.cos(a) * k + 1e-4, 28, 0, -0.012 * Math.sin(a)))
    })
    b.loft('matte', DARK, [ringOf(0.004, ellipse(w * 0.44, d * 0.44)), ringOf(y0, ellipse(w * 0.49, d * 0.49))], { capBottom: true })
    b.loft('gloss', c, dome(1))
    for (let j = -2; j <= 2; j++) {
      const al = j * 0.36, path = Array.from({ length: 13 }, (_, i) => {
        const be = -1.05 + i / 12 * 2.0
        return [Math.sin(al) * w / 2 * 0.985, y0 + Math.cos(al) * Math.cos(be) * (h - y0) * 0.985, Math.cos(al) * Math.sin(be) * d / 2 * 0.985 - 0.012 * Math.cos(al) * Math.cos(be)]
      })
      b.tube('matte', '#26282b', path, (t) => 0.0005 + 0.0085 * Math.sin(t * PI) ** 0.6, { seg: 8 })
    }
  }),
  glasses: form(0.145, 0.045, 0.13, (b, s) => {
    const lens = s.c || '#2c3440', y = s.h / 2
    for (const flip of [false, true]) b.sheet('gloss', lens, (u, v) => { const a = (u - 0.5) * 1.9; return [Math.sin(a) * s.w * 0.62, y + (v - 0.5) * 0.04 * (1 - 0.25 * Math.abs(a)), s.d / 2 - 0.045 + Math.cos(a) * 0.045 - (flip ? 0.0015 : 0)] }, 14, 3, { flip })
    for (const k of [-1, 1]) b.tube('satin', DARK, curve([[k * s.w * 0.49, y + 0.004, s.d / 2 - 0.02], [k * s.w * 0.47, y + 0.004, -s.d * 0.2], [k * s.w * 0.43, 0.004, -s.d / 2]], 10), 0.0026, { seg: 6 })
  }),
  goggles: form(0.17, 0.045, 0.09, (b, s) => {
    const c = s.c || '#2f5f86'
    for (const k of [-1, 1]) b.at(k * 0.034, s.h / 2, s.d / 2 - 0.018, [PI / 2, k * 0.2, 0], () => {
      b.loft('satin', DARK, [ringOf(-0.012, ellipse(0.031, 0.021, 20)), ringOf(0.006, ellipse(0.029, 0.019, 20))], { capBottom: true })
      b.loft('gloss', c, [ringOf(0.005, ellipse(0.026, 0.0165, 20)), ringOf(0.01, ellipse(0.02, 0.012, 20))], { capTop: true })
    })
    b.tube('satin', DARK, curve([[-0.06, s.h / 2, s.d / 2 - 0.022], [-0.082, s.h / 2, 0], [-0.05, s.h / 2, -s.d / 2 + 0.006], [0.05, s.h / 2, -s.d / 2 + 0.006], [0.082, s.h / 2, 0], [0.06, s.h / 2, s.d / 2 - 0.022]], 20), 0.0032, { seg: 6 })
  }),
  umbrella: form(0.3, 0.06, 0.06, (b, s) => lay(b, s.w, s.h / 2, () => {
    const L = s.w, R = s.h / 2, c = s.c || s.pick(['#46586b', '#8c4a4f', '#5b6b52', '#33363b'])
    const ring = (y, r, tw) => Array.from({ length: 24 }, (_, i) => { const a = i / 24 * TAU + tw, k = r * (1 - 0.16 * (i % 3 === 0 ? 1 : 0)); return [Math.cos(a) * k, y, Math.sin(a) * k] })
    b.loft('fabric', c, [ring(L * 0.2, R * 0.7, 0), ring(L * 0.23, R * 0.86, 0.1), ring(L * 0.5, R * 0.84, 0.35), ring(L * 0.82, R * 0.76, 0.6), ring(L * 0.94, R * 0.6, 0.8), ring(L * 0.965, R * 0.36, 0.85)], { capTop: true, capBottom: true })
    b.lathe('fabric', c, [[R * 0.84, L * 0.44], [R * 0.9, L * 0.45], [R * 0.9, L * 0.5], [R * 0.84, L * 0.51]], { seg: 20 })
    b.lathe('satin', DARK, [[0, 0], [R * 0.5, 0.002], [R * 0.6, L * 0.06], [R * 0.52, L * 0.21], [0, L * 0.21]], { seg: 14 })
    b.cyl('satin', DARK, 0, L * 0.96, L, 0, 0.007, 0.0055, { seg: 10 })
  }), { stack: true }),
  suitcase: form(0.4, 0.6, 0.25, (b, s) => {
    const { w, h, d } = s, c = s.c || s.pick(['#5f7f8c', '#a8806a', '#4a5560', '#8a9a7c']), y = 0.045, top = h - 0.02
    b.box('paint', c, -w / 2, y, -d / 2, w / 2, top, d / 2 - 0.006, { r: 0.028 })
    for (let i = 0; i < 7; i++) { const x = (i - 3) * w * 0.12; b.box('paint', c, x - w * 0.033, y + 0.05, d / 2 - 0.012, x + w * 0.033, top - 0.05, d / 2, { r: 0.006 }) }
    b.box('satin', '#33363b', -w / 2 - 0.001, y + 0.01, -0.004, w / 2 + 0.001, top + 0.001, 0.004, { r: 0.002 })
    b.tube('satin', '#33363b', curve([[-0.06, top - 0.004, 0], [-0.055, h - 0.003, 0], [0.055, h - 0.003, 0], [0.06, top - 0.004, 0]], 10), 0.007)
    for (const x of [-1, 1]) for (const z of [-1, 1]) {
      b.box('satin', '#33363b', x * w * 0.4 - 0.014, 0.025, z * d * 0.34 - 0.014, x * w * 0.4 + 0.014, y + 0.004, z * d * 0.34 + 0.014, { r: 0.004 })
      lay(b, 0.018, 0.02, () => b.cyl('matte', '#1f2023', 0, 0, 0.018, 0, 0.02, 0.02, { seg: 14 }), x * w * 0.4 - 0.009, z * d * 0.34)
    }
  }),
  backpack: form(0.31, 0.44, 0.2, (b, s) => {
    const { w, h, d } = s, c = s.c || s.pick(['#4f5d6b', '#6b7460', '#8a5f52', '#3f4347'])
    b.cushion('fabric', c, -w / 2, 0, -d / 2, w / 2, h - 0.02, d / 2 - 0.045, { r: 0.06, corner: 0.06, bulge: 0.012 })
    b.cushion('fabric', c, -w * 0.38, 0.03, 0, w * 0.38, h * 0.5, d / 2, { r: 0.035, corner: 0.05, bulge: 0.004 })
    b.tube('satin', '#26282b', curve([[-w * 0.4, h * 0.6, d / 2 - 0.05], [-w * 0.34, h * 0.8, d / 2 - 0.054], [0, h * 0.86, d / 2 - 0.058], [w * 0.34, h * 0.8, d / 2 - 0.054], [w * 0.4, h * 0.6, d / 2 - 0.05]], 16), 0.0026, { seg: 6 })
    b.tube('fabric', c, curve([[-0.035, h - 0.03, -d * 0.2], [-0.03, h, -d * 0.2], [0.03, h, -d * 0.2], [0.035, h - 0.03, -d * 0.2]], 10), 0.006)
    tag(b, s.text, 0, h * 0.24, d / 2, w * 0.36, 0.04, '#e6d9b8')
  }),
  bag: form(0.3, 0.32, 0.12, (b, s) => {
    const { w, h, d } = s, c = s.c || s.pick(['#8a5f52', '#b7a48c', '#4a5560', '#6b7460']), y = h * 0.68
    b.cushion('fabric', c, -w / 2, 0, -d / 2, w / 2, y, d / 2, { r: 0.03, corner: 0.03, bulge: 0.006 })
    for (const z of [-1, 1]) b.tube('satin', c, curve([[-w * 0.22, y - 0.04, z * d * 0.46], [-w * 0.18, h - 0.03, z * d * 0.2], [0, h - 0.006, z * d * 0.1], [w * 0.18, h - 0.03, z * d * 0.2], [w * 0.22, y - 0.04, z * d * 0.46]], 16), 0.006)
    tag(b, s.text, 0, y * 0.45, d / 2 + 0.001, w * 0.5, 0.05, '#e6d9b8')
  }),
  bedroll: form(0.4, 0.2, 0.2, (b, s) => {
    const L = s.w, r = s.h / 2, c = s.c || s.pick(['#4f6b58', '#5f6f86', '#a8605a', '#8a7a5a'])
    lay(b, L, r, () => {
      b.lathe('fabric', c, [[0, 0.004], [r * 0.5, 0], [r * 0.86, 0.006], [r * 0.97, 0.03], [r * 0.99, L / 2], [r * 0.97, L - 0.03], [r * 0.86, L - 0.006], [r * 0.5, L], [0, L - 0.004]], { seg: 26 })
      for (const y of [L * 0.2, L * 0.8]) b.lathe('satin', '#33363b', [[r * 0.975, y - 0.013], [r * 1.0, y - 0.012], [r * 1.0, y + 0.012], [r * 0.975, y + 0.013]], { seg: 26 })
    })
    arcTag(b, s, r, r * 0.995, L * 0.42, '#e6d9b8')
  }, { stack: true }),
  mat: form(0.61, 0.12, 0.12, (b, s) => {
    const L = s.w, r = s.h / 2, c = s.c || s.pick(['#7a6a9c', '#5b8e7d', '#c98b6b', '#5f7f8c'])
    lay(b, L, r, () => b.lathe('matte', c, [[r * 0.16, 0], [r, 0], [r, L], [r * 0.16, L], [r * 0.16, 0]], { seg: 26 }))
    for (const k of [-1, 1]) b.tube('matte', '#3b3d41', Array.from({ length: 60 }, (_, i) => { const a = i / 59 * TAU * 3.5, q = r * (0.2 + 0.74 * i / 59); return [k * L / 2, r + Math.cos(a) * q, Math.sin(a) * q] }), 0.0012, { seg: 4 })
    arcTag(b, s, r, r, L * 0.3, '#efe6d2')
  }, { stack: true }),
  neck: form(0.27, 0.1, 0.25, (b, s) => {
    const c = s.c || s.pick(CLOTH), r = s.h / 2, R = s.w / 2 - r
    b.tube('fabric', c, Array.from({ length: 25 }, (_, i) => { const a = PI * (0.68 + i / 24 * 1.64); return [Math.cos(a) * R, r, Math.sin(a) * R] }), (t) => r * Math.sqrt(Math.max(0, Math.min(1, 9 * Math.min(t, 1 - t)))), { seg: 14 })
  }),

  // ---------- 厨房 ----------
  mug: form(0.115, 0.095, 0.084, (b, s) => {
    const r = 0.041, c = s.c || s.pick(['#e8e5dd', '#8fa9b5', '#c98b6b', '#a9b08f']), x = -0.014
    b.lathe('gloss', c, [[0, 0], [r - 0.004, 0], [r, 0.005], [r, s.h - 0.002], [r - 0.0015, s.h], [r - 0.004, s.h - 0.002], [r - 0.005, 0.008], [0, 0.006]], { x, seg: 26 })
    b.tube('gloss', c, curve([[x + r - 0.003, s.h * 0.8, 0], [x + r + 0.022, s.h * 0.78, 0], [x + r + 0.028, s.h * 0.5, 0], [x + r + 0.012, s.h * 0.24, 0], [x + r - 0.003, s.h * 0.22, 0]], 14), 0.0052)
  }),
  glass: form(0.072, 0.12, 0.072, (b, s) => { const r = s.w / 2; b.lathe('glass', '#dfeaec', hollow(r * 0.8, r, s.h, 0.003), { seg: 24 }) }),
  bowl: form(0.13, 0.062, 0.13, (b, s) => {
    const r = s.w / 2, h = s.h, c = s.c || s.pick(['#f0eee8', '#dfe5e6', '#e9dfd0'])
    b.lathe('gloss', c, [[0, 0.004], [r * 0.42, 0], [r * 0.45, 0.007], [r * 0.78, h * 0.42], [r, h - 0.001], [r - 0.002, h], [r - 0.005, h - 0.002], [r * 0.72, h * 0.42], [r * 0.4, 0.013], [0, 0.011]], { seg: 28 })
  }, { stack: 0.32 }),
  plates: form(0.21, 0.032, 0.21, (b, s) => {
    for (let i = 0; i < 3; i++) { const y = i * 0.006, r = s.w / 2; b.lathe('gloss', '#f0eee8', [[0, y + 0.002], [r * 0.55, y], [r * 0.62, y + 0.005], [r, y + 0.018], [r - 0.002, y + 0.0205], [r * 0.6, y + 0.008], [0, y + 0.006]], { seg: 30 }) }
  }, { stack: true }),
  thermos: form(0.07, 0.23, 0.07, (b, s) => {
    const r = s.w / 2, h = s.h, c = s.c || s.pick(['#4f6b63', '#e4e0d6', '#8c4a4f', '#46586b'])
    b.lathe('satin', c, [[0, 0], [r - 0.003, 0], [r, 0.004], [r, h * 0.74], [r * 0.82, h * 0.79]], { seg: 24 })
    b.lathe('metal', STEEL, [[r * 0.82, h * 0.785], [r * 0.82, h * 0.81]], { seg: 24 })
    b.lathe('satin', '#33363b', [[r * 0.82, h * 0.81], [r * 0.86, h * 0.815], [r * 0.86, h - 0.004], [r * 0.78, h], [0, h]], { seg: 24 })
  }),
  water: form(0.065, 0.22, 0.065, (b, s) => {
    const r = s.w / 2, h = s.h
    b.lathe('gloss', '#b9d3dc', [[0, 0.003], [r * 0.8, 0], [r, 0.01], [r, h * 0.68], [r * 0.5, h * 0.88], [0.012, h * 0.93], [0, h * 0.93]], { seg: 22 })
    b.cyl('paint', '#3f7cac', 0, h * 0.92, h, 0, 0.0145, 0.0145, { seg: 14 })
    label(b, s, r, h * 0.3, h * 0.55, '#e8eef0', 1.3)
  }),
  kettle: form(0.24, 0.23, 0.17, (b, s) => {
    const r = 0.08, h = s.h, c = s.c || '#d9d7d1', x = -0.015
    b.lathe('metal', c, [[0, 0.012], [r, 0.012], [r, 0.03], [r * 0.82, h * 0.8], [r * 0.7, h * 0.86], [0, h * 0.88]], { x, seg: 28 })
    b.cyl('satin', DARK, x, 0, 0.014, 0, r * 1.04, r * 1.04, { seg: 28 })
    b.lathe('satin', DARK, [[r * 0.16, h * 0.86], [r * 0.2, h * 0.95], [0, h * 0.97]], { x, seg: 14 })
    const spout = curve([[x + r * 0.8, h * 0.45, 0], [x + r * 1.15, h * 0.62, 0], [s.w / 2 - 0.004, h * 0.8, 0]], 8)
    b.tube('metal', c, [...spout, [s.w / 2 - 0.0036, h * 0.8 + 0.0006, 0]], (t) => (t < 1 ? 0.017 - 0.008 * t : 0))
    b.tube('satin', DARK, curve([[x - r * 0.72, h * 0.84, 0], [x - r * 1.2, h * 0.86, 0], [x - r * 1.28, h * 0.5, 0], [x - r * 0.95, h * 0.2, 0]], 14), 0.009)
  }),
  pan: form(0.44, 0.07, 0.27, (b, s) => {
    const r = s.d / 2, x = -s.w / 2 + r
    b.lathe('satin', '#3b3d41', [[0, 0], [r * 0.8, 0], [r * 0.86, 0.004], [r, 0.047], [r - 0.003, 0.05], [r * 0.82, 0.008], [0, 0.006]], { x, seg: 34 })
    b.at(x + r - 0.006, 0.036, 0, [0, 0, 0.1], () => b.box('satin', '#2a2b2e', 0, -0.006, -0.012, s.w - 2 * r + 0.002, 0.007, 0.012, { r: 0.005 }))
  }, { stack: 0.35 }),
  wok: form(0.52, 0.13, 0.33, (b, s) => {
    const r = s.d / 2, x = -s.w / 2 + r, h = 0.095, prof = (k, o) => Array.from({ length: 8 }, (_, i) => { const a = i / 7 * 1.12; return [Math.sin(a) / Math.sin(1.12) * r * k, o + (1 - Math.cos(a)) / (1 - Math.cos(1.12)) * (h - o)] })
    b.lathe('satin', '#3b3d41', [...prof(1, 0), ...prof(0.975, 0.004).reverse()], { x, seg: 34 })
    lay(b, s.w - 2 * r + 0.004, h + 0.012, () => b.lathe('wood', '#a87b4f', [[0, 0], [0.011, 0.002], [0.013, 0.06], [0.0155, s.w - 2 * r - 0.012], [0, s.w - 2 * r]], { seg: 14 }), x + r - 0.004)
  }),
  pot: form(0.3, 0.17, 0.23, (b, s) => {
    const r = s.d / 2, h = s.h * 0.76
    b.lathe('metal', STEEL, [[0, 0], [r - 0.006, 0], [r, 0.008], [r, h], [r * 0.94, h]], { seg: 32 })
    b.lathe('chrome', STEEL, [[r + 0.002, h], [r + 0.002, h + 0.004], [r * 0.7, h + 0.02], [r * 0.12, h + 0.024], [0, h + 0.024]], { seg: 32 })
    b.lathe('satin', DARK, [[0.006, h + 0.022], [0.016, h + 0.032], [0.014, s.h], [0, s.h]], { seg: 14 })
    for (const k of [-1, 1]) b.tube('satin', DARK, curve([[k * (r - 0.002), h * 0.82, -0.035], [k * (r + 0.026), h * 0.84, -0.028], [k * (r + 0.026), h * 0.84, 0.028], [k * (r - 0.002), h * 0.82, 0.035]], 12), 0.007)
  }),
  cooker: form(0.27, 0.24, 0.27, (b, s) => {
    const { w, d, h } = s, y = h * 0.66, c = s.c || '#eae8e2'
    b.loft('paint', c, [ringOf(0.006, roundRect(w * 0.88, d * 0.88, 0.07)), ringOf(0.03, roundRect(w * 0.97, d * 0.97, 0.08)), ringOf(y * 0.7, roundRect(w, d, 0.085)), ringOf(y, roundRect(w * 0.98, d * 0.98, 0.085))], { capBottom: true })
    b.loft('satin', '#4a4d52', [ringOf(y, roundRect(w * 0.98, d * 0.98, 0.085)), ringOf(y + 0.006, roundRect(w * 0.98, d * 0.98, 0.085))])
    b.loft('paint', c, [ringOf(y + 0.006, roundRect(w * 0.98, d * 0.98, 0.085)), ringOf(h * 0.86, roundRect(w * 0.9, d * 0.9, 0.08)), ringOf(h * 0.95, roundRect(w * 0.66, d * 0.66, 0.07)), ringOf(h * 0.965, roundRect(w * 0.3, d * 0.3, 0.04))], { capTop: true })
    b.box('gloss', '#1f2226', -w * 0.22, y * 0.3, d / 2 - 0.006, w * 0.22, y * 0.78, d / 2 + 0.001, { r: 0.004 })
    tag(b, s.text, 0, y * 0.54, d / 2 + 0.001, w * 0.3, 0.03, '#b9d8d4')
    b.box('satin', '#4a4d52', -0.03, h * 0.95, d * 0.18, 0.03, h * 0.975, d * 0.32, { r: 0.004 })
  }),
  board: form(0.36, 0.26, 0.03, (b, s) => b.at(0, 0, 0.008, [-0.06, 0, 0], () => {
    b.box('wood', '#d2b083', -s.w / 2, 0, -0.018, s.w / 2, s.h, 0, { r: 0.005 })
    face(b, s.w * 0.4, s.h * 0.84, 0.0002, () => b.cyl('matte', '#7b6245', 0, 0, 0.0006, 0, 0.009))
  })),
  knife: form(0.31, 0.022, 0.09, (b, s) => {
    b.box('chrome', STEEL, -s.w / 2 + 0.115, 0.009, -s.d / 2, s.w / 2, 0.0116, s.d / 2, { r: 0.0008 })
    b.box('wood', '#5f4634', -s.w / 2, 0, -s.d / 2 + 0.004, -s.w / 2 + 0.12, 0.02, -s.d / 2 + 0.03, { r: 0.006 })
  }),
  utensils: form(0.11, 0.31, 0.11, (b, s) => {
    const r = 0.048
    b.lathe('gloss', '#e4e0d6', hollow(r, r, 0.14, 0.005), { seg: 24 })
    ;[[0.3, '#c79f6e', 'wood'], [1.9, '#a87b4f', 'wood'], [3.4, STEEL, 'metal'], [4.9, '#33363b', 'satin']].forEach(([a, c, m], i) => {
      const p = [Math.cos(a) * 0.012, 0.01, Math.sin(a) * 0.012], q = [Math.cos(a) * r * 0.86, s.h * (0.74 + i * 0.03), Math.sin(a) * r * 0.86]
      b.rod(m, c, p, q, 0.0045, 0.0045, { seg: 8 })
      b.at(q[0], q[1], q[2], -a, () => i % 2 ? b.box(m, c, -0.003, -0.004, -0.021, 0.003, 0.07, 0.021, { r: 0.0025 }) : ball(b, m, c, 0, 0.026, 0, 0.02, 0.032, 12, 6))
    })
  }),
  opener: form(0.13, 0.02, 0.05, (b, s) => {
    lay(b, 0.085, 0.01, () => b.lathe('wood', '#a87b4f', [[0, 0], [0.008, 0.002], [0.0095, 0.03], [0.007, 0.083], [0, 0.085]], { seg: 12 }), -s.w / 2)
    b.tube('metal', STEEL, Array.from({ length: 16 }, (_, i) => [s.w / 2 - 0.022 + Math.cos(i / 16 * TAU) * 0.02, 0.01, Math.sin(i / 16 * TAU) * 0.016]), 0.0034, { closed: true, seg: 6 })
  }),
  pouch: form(0.15, 0.21, 0.055, (b, s) => {
    const { w, h, d } = s, c = s.c || s.pick(['#d9a441', '#c98b6b', '#a9b08f', '#8fa9b5', '#c8553d', '#efe6d2']), y1 = h - 0.018
    const ring = (y, ww, dd) => ringOf(y, roundRect(ww, dd, dd * 0.49, 5))
    b.loft('gloss', c, [ring(0, w * 0.94, d * 0.82), ring(h * 0.05, w * 0.98, d * 0.96), ring(h * 0.4, w, d), ring(h * 0.7, w * 0.99, d * 0.72), ring(y1, w, 0.004), ring(h, w, 0.003)], { capBottom: true, capTop: true })
    b.at(0, h * 0.4, d / 2, [-0.06, 0, 0], () => { b.decal(s.blank, -w * 0.36, -h * 0.17, w * 0.36, h * 0.14, 0.0012, '#f7f3ea'); tag(b, s.text, 0, 0, 0.0014, w * 0.68, h * 0.24, '#f7f3ea') })
  }, { vary: 0.08 }),
  noodles: form(0.25, 0.045, 0.045, (b, s) => {
    const r = s.h / 2, L = s.w
    lay(b, L, r, () => {
      b.cyl('matte', '#ecdcae', 0, 0, L, 0, r * 0.97, r * 0.97, { seg: 20 })
      b.lathe('satin', '#d8644a', [[r * 0.98, L * 0.12], [r, L * 0.125], [r, L * 0.875], [r * 0.98, L * 0.88]], { seg: 20 })
    })
    arcTag(b, s, r, r, L * 0.5, '#f7f3ea')
  }, { stack: true }),

  // ---------- 家务与大件 ----------
  bagroll: form(0.2, 0.06, 0.06, (b, s) => {
    const r = s.h / 2, c = s.c || s.pick(['#3b4046', '#5f7f8c'])
    lay(b, s.w, r, () => b.lathe('gloss', c, [[0.009, 0], [r * 0.98, 0], [r * 0.98, s.w], [0.009, s.w], [0.009, 0]], { seg: 20 }))
    arcTag(b, s, r, r, s.w * 0.52, '#e6d9b8')
  }, { stack: true }),
  ring: form(0.1, 0.045, 0.1, (b, s) => {
    const R = s.w / 2, r = R * 0.74, h = s.h, c = s.c || '#d9c08a'
    b.lathe('gloss', c, [[r, 0.0005], [R, 0.0005], [R, h - 0.0005], [r, h - 0.0005]], { seg: 28 })
    b.lathe('matte', '#b9966a', [[r - 0.003, 0], [r, 0], [r, h], [r - 0.003, h], [r - 0.003, 0]], { seg: 28 })
  }, { stack: true }),
  mop: form(0.38, 1.25, 0.12, (b, s) => {
    const c = s.pick(['#5b8e7d', '#3f7cac', '#8a97a3'])
    b.cushion('fabric', '#e4e1da', -s.w / 2, 0, -s.d / 2, s.w / 2, 0.022, s.d / 2, { r: 0.009, corner: 0.02, bulge: 0.001 })
    b.box('paint', c, -s.w / 2 + 0.02, 0.02, -s.d / 2 + 0.02, s.w / 2 - 0.02, 0.036, s.d / 2 - 0.02, { r: 0.006 })
    b.rod('metal', STEEL, [0, 0.03, 0], [0, s.h - 0.14, -0.03], 0.0105)
    b.rod('paint', c, [0, s.h - 0.15, -0.0305], [0, s.h, -0.034], 0.0135)
  }, { tall: true }),
  brush: form(0.11, 0.4, 0.11, (b, s) => {
    b.lathe('paint', '#ebe8e1', [[0, 0], [0.05, 0], [0.052, 0.004], [0.044, 0.13], [0.04, 0.13], [0.046, 0.01], [0, 0.006]], { seg: 24 })
    b.cyl('chrome', STEEL, 0, 0.03, s.h - 0.02, 0, 0.0055, 0.0055, { seg: 10 })
    ball(b, 'matte', '#f7f5f0', 0, 0.09, 0, 0.034, 0.045)
    b.lathe('paint', '#ebe8e1', [[0, s.h - 0.03], [0.009, s.h - 0.028], [0.0105, s.h - 0.012], [0.006, s.h], [0, s.h]], { seg: 14 })
  }, { tall: true }),
  poles: form(0.14, 0.68, 0.06, (b, s) => {
    for (const k of [-1, 1]) {
      const c = s.pick(['#c8553d', '#3f7cac', '#d9a441'])
      b.rod('metal', '#4a4d52', [k * 0.05, 0, 0.01], [k * 0.032, s.h * 0.78, -0.012], 0.0055, 0.0085, { seg: 10 })
      b.rod('paint', c, [k * 0.045, s.h * 0.3, 0.003], [k * 0.043, s.h * 0.4, 0.001], 0.0098, 0.0098, { seg: 10 })
      b.rod('matte', '#33363b', [k * 0.032, s.h * 0.77, -0.012], [k * 0.028, s.h, -0.018], 0.0125, 0.0145, { seg: 12 })
      b.lathe('matte', '#33363b', [[0.004, 0], [0.026, 0.002], [0.026, 0.004], [0.004, 0.007]], { x: k * 0.0495, y: 0.045, z: 0.01, seg: 14 })
    }
  }, { tall: true }),
  vacuum: form(0.26, 1.1, 0.24, (b, s) => {
    const h = s.h
    b.cushion('satin', '#4a4d52', -s.w / 2, 0.004, -0.02, s.w / 2, 0.058, 0.1, { r: 0.016, corner: 0.02, bulge: 0.002 })
    b.rod('metal', '#b0503f', [0, 0.05, 0.02], [0, h * 0.72, -0.02], 0.016)
    b.at(0, h * 0.7, -0.025, [-0.05, 0, 0], () => {
      b.lathe('gloss', '#8f9aa3', [[0, 0], [0.05, 0.004], [0.052, 0.13], [0.046, 0.15], [0, 0.15]], { z: 0.03, seg: 24 })
      b.lathe('satin', '#8a8c90', [[0.046, 0.148], [0.054, 0.16], [0.054, 0.22], [0.03, 0.24], [0, 0.242]], { z: 0.03, seg: 24 })
      b.tube('satin', '#33363b', curve([[0, 0.21, -0.01], [0, 0.29, -0.03], [0, 0.26, -0.09], [0, 0.12, -0.075], [0, 0.08, -0.02]], 16), 0.013)
    })
  }, { tall: true }),
  lintroller: form(0.22, 0.045, 0.045, (b, s) => {
    lay(b, 0.105, 0.0225, () => b.lathe('matte', '#f3f1ea', [[0, 0], [0.0215, 0], [0.0225, 0.002], [0.0225, 0.103], [0.0215, 0.105], [0, 0.105]], { seg: 20 }), s.w / 2 - 0.105)
    lay(b, 0.115, 0.0225, () => b.lathe('paint', s.pick(TONES), [[0, 0], [0.009, 0.001], [0.0125, 0.03], [0.01, 0.09], [0.006, 0.116]], { seg: 14 }), -s.w / 2)
  }),
  hairdryer: form(0.21, 0.07, 0.2, (b, s) => {
    const c = s.c || '#c4b3ab', r = s.h / 2, z = -s.d / 2 + r
    lay(b, s.w, r, () => {
      b.lathe('satin', c, [[0, 0.004], [r * 0.7, 0], [r, 0.02], [r, s.w * 0.55], [r * 0.72, s.w * 0.78], [r * 0.72, s.w * 0.8]], { seg: 22 })
      b.lathe('satin', DARK, [[r * 0.7, s.w * 0.79], [r * 0.66, s.w - 0.002], [r * 0.5, s.w], [r * 0.5, s.w - 0.02], [0, s.w - 0.02]], { seg: 22 })
    }, -s.w / 2, z)
    b.at(-s.w * 0.2, 0.02, z + r * 0.5, [0, -0.14, 0], () => b.box('satin', c, -0.018, 0, 0, 0.018, 0.032, 0.115, { r: 0.012 }))
  }),
  shaver: form(0.055, 0.15, 0.045, (b, s) => {
    b.loft('satin', '#3b3f44', [[0, 0.4, 0.4], [0.01, 0.46, 0.46], [s.h * 0.45, 0.4, 0.4], [s.h * 0.75, 0.5, 0.5], [s.h * 0.82, 0.42, 0.44]].map(([y, a, c]) => ringOf(y, ellipse(s.w * a, s.d * c, 20))), { capBottom: true, capTop: true })
    b.loft('metal', STEEL, [ringOf(s.h * 0.82, ellipse(s.w * 0.4, s.d * 0.42, 20)), ringOf(s.h * 0.96, ellipse(s.w * 0.44, s.d * 0.46, 20)), ringOf(s.h, ellipse(s.w * 0.36, s.d * 0.36, 20))], { capTop: true })
    b.box('gloss', '#5b8fb8', -0.007, s.h * 0.48, s.d * 0.4, 0.007, s.h * 0.58, s.d * 0.46, { r: 0.002 })
  }),
  racket: form(0.66, 0.028, 0.22, (b, s) => {
    const a = 0.13, k = s.d / 2 - 0.006, x = s.w / 2 - a - 0.006, y = s.h / 2, c = s.pick(['#c8553d', '#3f7cac', '#33363b'])
    b.tube('gloss', c, Array.from({ length: 34 }, (_, i) => [x + Math.cos(i / 34 * TAU) * a, y, Math.sin(i / 34 * TAU) * k]), 0.0055, { closed: true, seg: 7 })
    b.rod('gloss', c, [-s.w / 2 + 0.17, y, 0], [x - a, y, 0], 0.0042, 0.0036, { seg: 8 })
    lay(b, 0.18, y, () => b.lathe('matte', '#3b3d41', [[0, 0], [0.0138, 0], [0.0132, 0.16], [0.006, 0.18]], { seg: 12 }), -s.w / 2)
    for (let i = -5; i <= 5; i++) {
      const u = i / 6, q = Math.sqrt(1 - u * u)
      b.rod('satin', '#f1efe8', [x + u * a, y, -k * q], [x + u * a, y, k * q], 0.0007, 0.0007, { seg: 3, caps: false })
      if (Math.abs(i) < 5) b.rod('satin', '#f1efe8', [x - a * q, y, u * k], [x + a * q, y, u * k], 0.0007, 0.0007, { seg: 3, caps: false })
    }
  }),
  ball: form(0.22, 0.22, 0.22, (b, s) => {
    const r = s.w / 2, c = s.c || '#c8733f'
    ball(b, 'satin', c, 0, r, 0, r, r, 28, 14)
    for (const rot of [[0, 0, 0], [PI / 2, 0, 0], [0, 0, PI / 2]]) b.at(0, r, 0, rot, () => b.tube('matte', '#33281f', Array.from({ length: 36 }, (_, i) => [Math.cos(i / 36 * TAU) * r, 0, Math.sin(i / 36 * TAU) * r]), 0.0017, { closed: true, seg: 5 }))
  }),
  scooter: form(0.3, 0.68, 0.56, (b, s) => {
    const { w, h, d } = s, c = s.c || '#d9a441'
    b.cushion('satin', c, -0.055, 0.052, -d / 2 + 0.06, 0.055, 0.075, d / 2 - 0.07, { r: 0.01, corner: 0.03, bulge: 0.001 })
    b.rod('metal', STEEL, [0, 0.06, d / 2 - 0.09], [0, h - 0.02, d / 2 - 0.16], 0.014)
    lay(b, w, h - 0.02, () => { b.cyl('metal', STEEL, 0, 0.02, w - 0.02, 0, 0.009); for (const y of [0, w - 0.085]) b.cyl('matte', '#33363b', 0, y, y + 0.085, 0, 0.0145) }, -w / 2, d / 2 - 0.16)
    for (const [x, z, r] of [[-0.09, d / 2 - 0.06, 0.055], [0.09, d / 2 - 0.06, 0.055], [0, -d / 2 + 0.045, 0.045]]) lay(b, 0.026, r, () => {
      b.lathe('matte', '#33363b', [[r * 0.6, 0], [r * 0.94, 0], [r, 0.006], [r, 0.02], [r * 0.94, 0.026], [r * 0.6, 0.026]], { seg: 22 })
      b.cyl('paint', '#efece5', 0, 0.001, 0.025, 0, r * 0.6)
    }, x - 0.013, z)
    lay(b, 0.18, 0.055, () => b.cyl('metal', STEEL, 0, 0, 0.18, 0, 0.008), -0.09, d / 2 - 0.06)
  }, { tall: true }),
  dumbbell: form(0.2, 0.085, 0.085, (b, s) => lay(b, s.w, s.h / 2, () => {
    const r = s.h / 2, L = s.w, c = s.c || '#4a4d52'
    b.cyl('chrome', STEEL, 0, 0.05, L - 0.05, 0, 0.0145)
    for (const y of [0, L - 0.06]) b.lathe('matte', c, [[0, y], [r * 0.86, y], [r, y + 0.008], [r, y + 0.052], [r * 0.86, y + 0.06], [0, y + 0.06]], { seg: 6, crease: 1.1 })
  })),
  bricks: form(0.13, 0.08, 0.1, (b, s) => {
    const u = 0.016, c = ['#c8402f', '#e0b02e', '#2f6fae', '#3f8f55', '#e9e6dd']
    ;[[-3, 0, -2, 4, 2, 0], [1, 0, -2, 2, 4, 1], [-3, 0, 1, 3, 2, 2], [-2, 1, -2, 4, 2, 1], [-1, 1, 1, 2, 2, 4], [2, 1, 0, 2, 2, 3], [-1, 2, -2, 2, 2, 0], [-3, 1, 1, 2, 2, 3]].forEach(([x, y, z, w, d, k]) => {
      const h = 0.0192, X = x * u, Y = y * h, Z = z * u
      b.box('gloss', c[k], X + 0.0002, Y, Z + 0.0002, X + w * u - 0.0002, Y + h - 0.0002, Z + d * u - 0.0002, { r: 0.0006 })
      for (let i = 0; i < w; i++) for (let j = 0; j < d; j++) b.cyl('gloss', c[k], X + (i + 0.5) * u, Y + h, Y + h + 0.0036, Z + (j + 0.5) * u, 0.0048, 0.0048, { seg: 10 })
    })
  }),
}
