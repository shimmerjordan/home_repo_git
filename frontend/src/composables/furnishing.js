// 能往屋里添的家具, 以及新添一件叫什么名字、摆在哪。3D 和平面图用的是同一份。
import { resolveLayout } from './autoLayout.js'
import { sceneOf } from './pieces.js'
import { catalogFor, effectiveGeometry } from './sceneLayout.js'

export const DRAFT = -1                  // 正从目录往画面里拖、还没存的那件用的临时编号

const tier = (h, cols, front) => ({ h, cols, front })
// key 也是缩略图的文件名: public/furniture/<key>.webp, 改了家具模型用 npm run thumbs 重画
const piece = (key, name, kind, w, d, h, more = {}) => ({ key, name, kind, geometry: { w, h, d, ...(more.tiers && { levels: more.tiers.length }), ...more } })
export const CATALOG = [
  { name: '收纳', items: [
    piece('custom', '自定义柜子', 'cabinet', 1.2, 0.45, 2, { tiers: [tier(0.32, 2, 'drawer'), tier(0.78, 2, 'door'), tier(0.45, 1, 'open'), tier(0.45, 2, 'glass')] }),
    piece('bookshelf', '书架', 'shelf', 1, 0.3, 1.8, { levels: 5 }),
    piece('wardrobe', '衣柜', 'wardrobe', 1.6, 0.6, 2.2, { tiers: [tier(0.4, 1, 'door'), tier(1.35, 1, 'door'), tier(0.45, 1, 'door')] }),
    piece('cabinet', '储物柜', 'cabinet', 1.2, 0.45, 2, { levels: 4 }),
    piece('drawers', '抽屉柜', 'drawer', 1, 0.45, 0.8, { levels: 3 }),
    piece('shoes', '鞋柜', 'cabinet', 1, 0.35, 1.05, { levels: 3 }),
    piece('rack', '储物架', 'shelf', 1.1, 0.4, 1.8, { levels: 4 }),
    piece('tvstand', '电视柜', 'cabinet', 1.8, 0.42, 0.48, { levels: 2 }),
    piece('nightstand', '床头柜', 'cabinet', 0.48, 0.4, 0.52, { levels: 2 }),
    piece('sideboard', '餐边柜', 'cabinet', 1.3, 0.4, 0.85, { tiers: [tier(0.6, 2, 'door'), tier(0.25, 2, 'drawer')] }),
    piece('counter', '橱柜', 'cabinet', 1.8, 0.6, 0.85, { levels: 2 }),
    piece('wallcabinet', '吊柜', 'cabinet', 1.4, 0.35, 0.65, { levels: 2, y: 1.5 }),
    piece('mirror', '镜柜', 'cabinet', 0.75, 0.16, 0.7, { levels: 2, y: 1.25 }),
    piece('bin', '收纳箱', 'box', 0.5, 0.36, 0.3),
    piece('medicine', '药箱', 'box', 0.34, 0.22, 0.24),
    piece('toolbox', '工具箱', 'box', 0.44, 0.22, 0.24),
    piece('carton', '纸箱', 'box', 0.5, 0.4, 0.4),
  ] },
  { name: '桌椅床', items: [
    piece('desk', '书桌', 'desk', 1.2, 0.6, 0.75),
    piece('table', '餐桌', 'table', 1.4, 0.8, 0.75),
    piece('round', '圆桌', 'table', 1.1, 1.1, 0.75),
    piece('coffee', '茶几', 'table', 1.1, 0.6, 0.42),
    piece('chair', '椅子', 'chair', 0.48, 0.5, 0.88),
    piece('sofa', '沙发', 'sofa', 2, 0.9, 0.85),
    piece('bed', '双人床', 'bed', 1.8, 2.05, 0.5),
    piece('single', '单人床', 'bed', 1.2, 2.05, 0.5),
  ] },
  { name: '家电', items: [
    piece('fridge', '冰箱', 'fridge', 0.7, 0.7, 1.85, { levels: 4 }),
    piece('washer', '洗衣机', 'washer', 0.6, 0.6, 0.85),
    piece('tv', '电视', 'tv', 1.3, 0.1, 0.8, { y: 0.9 }),
    piece('ac', '空调', 'ac', 0.85, 0.2, 0.3, { y: 2.2 }),
    piece('microwave', '微波炉', 'microwave', 0.5, 0.38, 0.29),
    piece('stove', '燃气灶', 'stove', 0.72, 0.42, 0.1),
  ] },
  { name: '卫浴', items: [
    piece('sink', '洗手台', 'sink', 0.7, 0.5, 0.85),
    piece('toilet', '坐便器', 'toilet', 0.4, 0.7, 0.75),
    piece('bathtub', '浴缸', 'bathtub', 1.7, 0.75, 0.55),
    piece('shower', '淋浴房', 'shower', 0.9, 0.9, 2),
  ] },
  { name: '其他', items: [
    piece('plant', '绿植', 'plant', 0.45, 0.45, 1.1),
    piece('pot', '小盆栽', 'plant', 0.2, 0.2, 0.32),
  ] },
]

// 名字是拿来说话找东西的, 整个家里都不重: 书架、书架 2、书架 3
export function freshName(locations, name) {
  const base = name.replace(/\s*\d+$/, '') || name, taken = new Set(locations.map((l) => l.name))
  for (let n = 1; ; n++) { const v = n > 1 ? `${base} ${n}` : base; if (!taken.has(v)) return v }
}

const isRoomy = (l) => !l || l.kind === 'room' || l.kind === 'home'
const kindOf = (l) => l.shape || l.kind
// 小东西能放进、放上哪件家具
export function holds(host, kind) {
  if (isRoomy(host)) return false
  const cat = catalogFor(kindOf(host)), g = effectiveGeometry({ ...host, kind: kindOf(host) })
  if (/^(box|plant|microwave)$/.test(kind) && cat?.placement === 'top' && cat.container) return true
  return kind === 'box' && kindOf(host) !== 'box' && (!!cat?.container || g.levels >= 2)
}

// 新添的这件摆在哪: 别的都不动, 只替它找地方 —— 贴墙、椅子靠桌子、电视上电视柜、箱子进柜子的空格
export function spotFor(locations, { kind, name, geometry }, parentId) {
  const fixed = resolveLayout(locations).map(({ auto, ...l }) => l), host = fixed.find((l) => l.id === parentId)
  const { x, z, rot, faced, level, slot, ...g } = geometry, inside = !isRoomy(host)
  if (inside) {
    const h = effectiveGeometry({ ...host, kind: kindOf(host) }), tall = Math.max(h.h / Math.max(1, h.levels), ...(h.tiers || []).map((t) => t.h))
    Object.assign(g, { y: 0, w: Math.min(g.w, h.w - 0.08), d: Math.min(g.d, h.d - 0.06) }, catalogFor(kindOf(host))?.placement !== 'top' && { h: Math.min(g.h, Math.max(0.05, tall - 0.07)) })
  }
  const at = resolveLayout([...fixed, { id: DRAFT, kind, name, parent_id: parentId, geometry: g }]).find((l) => l.id === DRAFT).geometry
  const out = { ...g, x: at.x, y: at.y, z: at.z, rot: at.rot || 0, level: at.level || 0, slot: at.slot || 0, ...(inside ? { w: at.w, d: at.d } : { faced: 0 }) }
  if (kind === 'stove' && out.y < 0.1 && out.h < 0.3) out.h = 0.85          // 没有台面给它嵌: 放一台落地的
  return out
}

// 新建要用的一整份。parentId: 放进哪间房, 或者哪件家具
export const newPiece = (locations, { kind, name, geometry }, parentId) => {
  const fresh = freshName(locations, name)
  return { name: fresh, kind, parent_id: parentId, geometry: spotFor(locations, { kind, name: fresh, geometry }, parentId) }
}
// 照着一件再来一件: 紧挨着它放, 挨不下就另找地方。里面的东西不跟着复制
export function copyOf(locations, id) {
  const scene = sceneOf(locations), src = scene.loc(id), kind = kindOf(src), name = freshName(locations, src.name), { w, d } = scene.look(id)
  return { name, kind, parent_id: src.parent_id ?? null, geometry: scene.beside(id) || spotFor(locations, { kind, name, geometry: { ...src.geometry, w, d } }, src.parent_id ?? null) }
}
