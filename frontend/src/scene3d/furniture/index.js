// 家具目录: 位置类型 → 建模函数。
import { cabinet, box, crate, desk, drawer, shelf, table, wardrobe } from './cases.js'
import { ac, bathtub, fridge, microwave, shower, sink, stove, toilet, tv, washer } from './fixtures.js'
import { bed, chair, plant, sofa } from './soft.js'
import { Furniture } from './kit.js'

const MODELS = {
  shelf, cabinet, wardrobe, drawer, box, desk, table, bed, sofa, chair, plant,
  fridge, washer, stove, sink, toilet, bathtub, shower, tv, ac, microwave,
}

// 尺寸是用户手填的, 什么数都可能出现。比这还小就按这个尺寸建模再整体缩过去,
// 把手、水龙头这些固定大小的零件才不会互相穿过去。
const MIN = {
  shelf: [0.25, 0.3, 0.12], cabinet: [0.3, 0.3, 0.12], wardrobe: [0.5, 1, 0.3], drawer: [0.25, 0.3, 0.2], box: [0.14, 0.08, 0.1],
  desk: [0.5, 0.45, 0.3], table: [0.35, 0.3, 0.3], bed: [0.7, 0.3, 1.3], sofa: [0.6, 0.6, 0.6], chair: [0.34, 0.4, 0.34], plant: [0.1, 0.12, 0.1],
  fridge: [0.4, 0.6, 0.4], washer: [0.4, 0.6, 0.35], stove: [0.28, 0.06, 0.32], sink: [0.36, 0.5, 0.34], toilet: [0.32, 0.6, 0.55],
  bathtub: [0.9, 0.4, 0.5], shower: [0.6, 1.4, 0.6], tv: [0.3, 0.2, 0.03], ac: [0.4, 0.16, 0.12], microwave: [0.32, 0.2, 0.24], crate: [0.12, 0.1, 0.1],
}

// spec: { kind, id, name, room(所在房间名), w, h, d, levels, tiers(见 sceneLayout 的"分层", 没设过就 null), y(离地高度), color(用户自己挑的, 没有就 null) }
//
// 平时整件并成一块 (parts); 要开门时再用 split=true 重建一份, 门和抽屉各自成块。
// 同一个 spec 两次建出来的形状、木纹完全一样, 换过去看不出来。
export function buildFurniture(spec, split = false) {
  const kind = MODELS[spec.kind] ? spec.kind : 'crate'
  const real = [spec.w, spec.h, spec.d].map((v) => Math.max(0.02, v || 0))
  const [w, h, d] = real.map((v, i) => Math.max(v, MIN[kind][i]))
  const f = new Furniture({ ...spec, w, h, d }, split)
  ;(MODELS[kind] || crate)(f)
  const [kx, ky, kz] = [real[0] / w, real[1] / h, real[2] / d]
  const fit = (parts) => {
    if (kx < 1 || ky < 1 || kz < 1) for (const g of parts.values()) g.scale(kx, ky, kz)
    return parts
  }
  const box = ([x0, y0, z0, x1, y1, z1]) => [x0 * kx, y0 * ky, z0 * kz, x1 * kx, y1 * ky, z1 * kz]
  return {
    parts: fit(f.b.build()),
    movers: f.movers.map(({ type, pivot, amount, b }) => ({
      type, amount: type === 'slide' ? amount * kz : amount,
      pivot: [pivot[0] * kx, pivot[1] * ky, pivot[2] * kz],
      parts: split ? fit(b.build()) : null,
    })),
    slots: f.slots.map((s) => ({
      ...s, x0: s.x0 * kx, x1: s.x1 * kx, z0: s.z0 * kz, z1: s.z1 * kz, y: s.y * ky, h: s.h * ky, ...(s.rail ? { rail: s.rail * ky } : {}),
    })).filter((s) => s.x1 - s.x0 > 0.02 && s.z1 - s.z0 > 0.02),
    hit: (f.hit || [[-w / 2, 0, -d / 2, w / 2, h, d / 2]]).map(box),
    lift: f.lift * ky,
    label: f.label && { ...f.label, x: f.label.x * kx, w: f.label.w * kx, y: f.label.y * ky, h: f.label.h * ky, z: f.label.z * kz },
    pull: f.pull,
  }
}
