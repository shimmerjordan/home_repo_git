// 家具建模的公共部分: 配色、遮蔽、以及每个家具函数拿到的上下文。
import { Builder } from '../geom.js'

// 默认配色: 浅木 + 白漆 + 一点深色金属, 现代家居最常见的一套。用户给某件家具挑过颜色就用用户的。
export const P = {
  oak: '#cdb08c', birch: '#e2cfae', walnut: '#7b5a40',
  white: '#efece5', inner: '#e6e1d6', sage: '#a3aa9b', fog: '#b9b8b3', oat: '#d6cbb9',
  char: '#46474a', black: '#232326', steel: '#c9ccce', brass: '#c2a068',
  linen: '#ece7dd', mist: '#8b99a1', rust: '#b07a55', ceramic: '#f3f3f0',
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v)

// 开口朝 +z 的柜子: 越靠里越暗。
export const inside = (z0, z1, deep = 0.52, front = 0.95) => (x, y, z) => deep + (front - deep) * clamp01((z - z0) / (z1 - z0))
// 只让朝着某个方向的面变暗 (侧板朝里的那一面), 其余按正常。
export const onlyFrom = (axis, sign, fn) => (x, y, z, nx, ny, nz) =>
  ((axis === 0 ? nx : axis === 1 ? ny : nz) * sign > 0.5 ? fn(x, y, z) : 1)

export class Furniture {
  // split: 门、抽屉单独成块 (要动起来时用); 平时全部并进同一块, 绘制次数少一大截。
  constructor(spec, split) {
    Object.assign(this, { color: null, name: '', room: '', levels: 1, tiers: null, y: 0, id: 0 }, spec)
    this.split = split
    this.pieces = { n: Math.round((spec.id || 0) * 37) % 997 }
    this.b = new Builder(this.pieces)
    this.movers = []       // 会动的部件: { type, pivot, amount, b }
    this.slots = []        // 能放东西的面: { level, x0, x1, z0, z1, y, h, mover, open }, 竖着隔开的还有 { col, cols }
    this.hit = null        // 点选用的几个盒子; 不给就是整个外框
    this.lift = 0          // 第一层的底板比地面高多少
    this.label = null
    this.pull = false
  }

  // 默认材质。用户自己挑过颜色时改成那个颜色的漆面 (布的还是布)。
  finish(mat, color) {
    if (!this.color) return { mat, color }
    return { mat: mat === 'wood' || mat === 'metal' ? 'paint' : mat, color: this.color }
  }

  // 会动的部件, 坐标照样用家具自己的。amount: swing = 绕轴转多少弧度 (数字就是绕 y), slide = 往前拉多少米。
  mover(type, pivot, amount, draw) {
    const b = this.split ? new Builder(this.pieces) : this.b
    this.movers.push({ type, pivot, amount: Array.isArray(amount) || type === 'slide' ? amount : [0, amount, 0], b, draw: (fn) => fn(b) })
    draw(b)
    return this.movers.length - 1
  }

  // spare: 正常放不下才用 (柜顶)。bin: 箱子, 东西是一件件码进去的, 不是摆成一排。
  slot(s) { this.slots.push({ mover: -1, open: false, ...s }) }
}
