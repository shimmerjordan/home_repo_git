// 平面图里的家具画法: 照建筑制图的习惯, 只画能认出来的那几笔。
// 坐标以家具中心为原点、单位是米, 正面朝下 (+z); 朝别的方向由外面旋转。
const n = (v) => Math.round(v * 1000) / 1000
const line = (x1, z1, x2, z2) => `M${n(x1)} ${n(z1)}L${n(x2)} ${n(z2)}`
const rect = (x, z, w, d, r = 0) => (r
  ? `M${n(x + r)} ${n(z)}h${n(w - 2 * r)}a${r} ${r} 0 0 1 ${r} ${r}v${n(d - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${r}h${n(2 * r - w)}a${r} ${r} 0 0 1 ${-r} ${-r}v${n(2 * r - d)}a${r} ${r} 0 0 1 ${r} ${-r}z`
  : `M${n(x)} ${n(z)}h${n(w)}v${n(d)}h${n(-w)}z`)
const oval = (x, z, rx, rz = rx) => `M${n(x - rx)} ${n(z)}a${n(rx)} ${n(rz)} 0 1 0 ${n(2 * rx)} 0a${n(rx)} ${n(rz)} 0 1 0 ${n(-2 * rx)} 0z`
const every = (from, to, size) => {
  const k = Math.max(1, Math.round((to - from) / size))
  return Array.from({ length: k - 1 }, (_, i) => from + (to - from) * (i + 1) / k)
}

// 柜门: 正面一条线, 门缝处断开一小截
const doors = (w, d) => line(-w / 2, d / 2 - 0.05, w / 2, d / 2 - 0.05) + every(-w / 2, w / 2, 0.5).map((x) => line(x, d / 2 - 0.05, x, d / 2)).join('')

const GLYPHS = {
  cabinet: doors, drawer: doors, fridge: doors,
  wardrobe: (w, d) => doors(w, d) + line(-w / 2 + 0.06, -0.02, w / 2 - 0.06, -0.02) + every(-w / 2 + 0.06, w / 2 - 0.06, 0.16).map((x) => line(x, -d * 0.3, x, d * 0.22)).join(''),
  shelf: (w, d) => every(-w / 2, w / 2, 0.8).map((x) => line(x, -d / 2, x, d / 2)).join(''),
  bed: (w, d) => {
    const two = w >= 1.35, pw = two ? w / 2 - 0.12 : w - 0.2
    const pillows = (two ? [-w / 4, w / 4] : [0]).map((x) => rect(x - pw / 2, -d / 2 + 0.1, pw, 0.36, 0.08)).join('')
    return pillows + line(-w / 2, -d / 2 + 0.6, w / 2, -d / 2 + 0.6) + line(-w / 2, -d / 2 + 0.78, w / 2, -d / 2 + 0.78)
  },
  sofa: (w, d) => {
    const arm = Math.min(0.18, w * 0.12), back = Math.min(0.24, d * 0.3)
    return line(-w / 2 + arm, -d / 2 + back, w / 2 - arm, -d / 2 + back) + [-1, 1].map((s) => line(s * (w / 2 - arm), -d / 2 + back, s * (w / 2 - arm), d / 2)).join('')
      + every(-w / 2 + arm, w / 2 - arm, 0.75).map((x) => line(x, -d / 2 + back, x, d / 2)).join('')
  },
  chair: (w, d) => line(-w / 2, -d / 2 + d * 0.2, w / 2, -d / 2 + d * 0.2),
  desk: (w, d) => line(-w / 2, d / 2 - 0.03, w / 2, d / 2 - 0.03),
  stove: (w, d) => (w >= 0.55 ? [-w / 4, w / 4] : [0]).map((x) => oval(x, -0.02, Math.min(w / 5.5, d / 4)) + oval(x, -0.02, Math.min(w / 11, d / 8))).join(''),
  sink: (w, d) => rect(-w * 0.36, -d * 0.24, w * 0.72, d * 0.58, 0.05) + oval(0, 0.04, 0.03) + line(0, -d * 0.4, 0, -d * 0.12),
  toilet: (w, d) => line(-w / 2, -d / 2 + d * 0.26, w / 2, -d / 2 + d * 0.26) + oval(0, d * 0.12, w * 0.38, d * 0.3),
  bathtub: (w, d) => rect(-w / 2 + 0.07, -d / 2 + 0.07, w - 0.14, d - 0.14, Math.min(0.16, d / 4)) + oval(-w / 2 + 0.24, 0, 0.03),
  shower: (w, d) => line(-w / 2, -d / 2, w / 2, d / 2) + line(w / 2, -d / 2, -w / 2, d / 2) + oval(0, 0, 0.06),
  washer: (w, d) => oval(0, 0, Math.min(w, d) * 0.32) + oval(0, 0, Math.min(w, d) * 0.2),
  microwave: (w, d) => rect(-w * 0.4, -d * 0.3, w * 0.58, d * 0.6),
  plant: (w, d) => oval(0, 0, Math.min(w, d) * 0.34) + [0, 60, 120].map((a) => { const t = a * Math.PI / 180, r = Math.min(w, d) * 0.46; return line(-Math.cos(t) * r, -Math.sin(t) * r, Math.cos(t) * r, Math.sin(t) * r) }).join(''),
}

export const planGlyph = (kind, w, d) => GLYPHS[kind]?.(w, d) || ''
