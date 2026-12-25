// 改柜子的分层: 加减层、挪层板、拆开、删掉。总高不变, 都是自下而上的 [{ h, cols, front }], 返回新的一份。
import { MAX_TIERS, usualFront } from './sceneLayout.js'

export const MIN_TIER = 0.05
const total = (tiers) => tiers.reduce((n, t) => n + t.h, 0)
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))

// 没单独设过时的样子: 平均分, 门面照这种家具平时的
export function plainTiers(spec) {
  const n = clamp(spec.levels || 1, 1, MAX_TIERS), front = usualFront(spec)
  return Array.from({ length: n }, () => ({ h: spec.h / n, cols: 1, front }))
}
// 要存的: 和默认的样子没差别就不必存 (null), 以后换了类型、改了名字还能跟着变
export function compact(tiers, spec) {
  const plain = plainTiers({ ...spec, levels: tiers.length }), same = tiers.every((t, i) => t.cols === 1 && t.front === plain[i].front && Math.abs(t.h - plain[i].h) < 0.002)
  return same ? null : tiers.map((t) => ({ h: Math.round(t.h * 1000) / 1000, cols: t.cols, front: t.front }))
}

export const evenly = (tiers) => tiers.map((t) => ({ ...t, h: total(tiers) / tiers.length }))
// 加的那层在最上面, 照着原来最上面那层的样子; 减的也是最上面
export function setCount(tiers, count) {
  const n = clamp(Math.round(count) || 1, 1, MAX_TIERS), sum = total(tiers), out = tiers.slice(0, n)
  while (out.length < n) out.push({ ...out[out.length - 1], h: sum / tiers.length })
  const k = sum / total(out)
  return out.map((t) => ({ ...t, h: t.h * k }))
}
// 第 i 层改成 h 高: 差的先找上面的层要, 再找下面的
export function setHeight(tiers, i, h) {
  const out = tiers.map((t) => ({ ...t })), n = out.length
  if (n < 2) return out
  const to = clamp(h, MIN_TIER, total(tiers) - MIN_TIER * (n - 1))
  let need = to - out[i].h
  out[i].h = to
  for (const k of [...Array(n).keys()].sort((a, b) => (a > i ? a - i : n + i - a) - (b > i ? b - i : n + i - b))) {
    if (k === i) continue
    const give = Math.min(need, out[k].h - MIN_TIER)
    out[k].h -= give; need -= give
    if (Math.abs(need) < 1e-9) break
  }
  return out
}
// 第 i 层和上面一层之间的层板挪到离柜底 y 高
export function moveBoard(tiers, i, y) {
  const low = total(tiers.slice(0, i)), both = tiers[i].h + tiers[i + 1].h, h = clamp(y - low, MIN_TIER, both - MIN_TIER)
  return tiers.map((t, k) => (k === i ? { ...t, h } : k === i + 1 ? { ...t, h: both - h } : t))
}

// 下面两个还要说清原来第几层的东西现在算第几层: { tiers, level(原来的) → 现在的 }
export const splitTier = (tiers, i) => ({
  tiers: tiers.flatMap((t, k) => (k === i ? [{ ...t, h: t.h / 2 }, { ...t, h: t.h / 2 }] : [t])),
  level: (n) => (n > i + 1 ? n + 1 : n),
})
// 删掉一层, 高度和里面的东西都并给下面那层 (最下面的并给上面)
export const dropTier = (tiers, i) => {
  const to = i ? i - 1 : 1
  return {
    tiers: tiers.map((t, k) => (k === to ? { ...t, h: t.h + tiers[i].h } : t)).filter((_, k) => k !== i),
    level: (n) => (n > i + 1 || (n === i + 1 && i > 0) ? n - 1 : n),
  }
}
