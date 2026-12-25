// 柜子分层: 每层多高、隔成几格、什么门面, 数据怎么换算成高度和格子, 建出来的模型对不对得上。
import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveLayout } from '../src/composables/autoLayout.js'
import { MAX_COLS, MAX_TIERS, buildWorldMap, defaultChildY, effectiveGeometry, levelEdges, levelY, usualFront } from '../src/composables/sceneLayout.js'
import { MIN_TIER, compact, dropTier, evenly, moveBoard, plainTiers, setCount, setHeight, splitTier } from '../src/composables/tiers.js'
import { buildFurniture } from '../src/scene3d/furniture/index.js'

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} ≠ ${b}`)
const tier = (h, cols = 1, front = 'open') => ({ h, cols, front })

test('没有 tiers 的旧数据: 还是平均分', () => {
  const g = effectiveGeometry({ kind: 'shelf', geometry: { h: 2, levels: 4 } })
  assert.equal(g.tiers, undefined)
  assert.deepEqual(levelEdges(g), [0, 0.5, 1, 1.5, 2])
  assert.deepEqual([0, 1, 2, 4, 9].map((l) => levelY(g, l)), [0, 0, 0.5, 1.5, 1.5])
  assert.equal(levelY({ h: 2, levels: 1 }, 1), 0)
})

test('每层高度按比例铺满总高, 改了总高跟着伸缩', () => {
  const tiers = [tier(0.4), tier(0.2), tier(0.6)]
  const g = effectiveGeometry({ kind: 'cabinet', geometry: { h: 2.4, levels: 9, tiers } })
  assert.equal(g.levels, 3)
  levelEdges(g).forEach((y, i) => near(y, [0, 0.8, 1.2, 2.4][i]))
  near(g.tiers.reduce((n, t) => n + t.h, 0), 2.4)
  near(levelY(g, 3), 1.2)
  near(levelEdges({ ...g, h: 1.2 })[2], 0.6)               // 传进来的高度和 tiers 之和对不上, 也按比例
})

test('乱填的 tiers 不会弄坏画面', () => {
  const g = effectiveGeometry({ kind: 'cabinet', geometry: { h: 1, tiers: [{ h: -3, cols: 99, front: '??' }, null, { cols: 0 }] } })
  assert.deepEqual(g.tiers.map((t) => [t.cols, t.front]), [[MAX_COLS, 'open'], [1, 'open'], [1, 'open']])
  near(levelEdges(g)[3], 1)
  assert.equal(effectiveGeometry({ kind: 'cabinet', geometry: { h: 1, tiers: Array(40).fill(tier(1)) } }).levels, MAX_TIERS)
  assert.equal(effectiveGeometry({ kind: 'cabinet', geometry: { h: 1, levels: 2, tiers: [] } }).levels, 2)
  assert.equal(effectiveGeometry({ kind: 'cabinet', geometry: { h: 1, levels: 2, tiers: 'x' } }).levels, 2)
})

const host = { id: 1, kind: 'cabinet', name: '柜子', parent_id: null, geometry: { x: 0, z: 0, w: 1.2, h: 1.8, d: 0.4, tiers: [tier(0.6), tier(0.3, 3), tier(0.9, 2, 'door')] } }
test('隔成几格的层: 第几个就是第几格', () => {
  const at = (geometry) => buildWorldMap([host, { id: 2, kind: 'box', parent_id: 1, geometry: { w: 0.3, h: 0.2, d: 0.3, ...geometry } }]).get(2)
  const p = at({ level: 2, slot: 3 })
  near(p.x, 0.4); near(p.y, 0.6)
  near(at({ level: 3, slot: 1 }).x, -0.3)
  near(at({ level: 3, slot: 9 }).x, 0.3)                  // 格子后来减少了, 落到最后一格
  near(at({ level: 1, slot: 1 }).x, -0.45)                // 没隔开的层照旧从左边排起
  near(defaultChildY(host, 3), 0.9)
})

test('没摆过的箱子按格子往里放, 不跨隔板', () => {
  const kids = Array.from({ length: 7 }, (_, i) => ({ id: 10 + i, kind: 'box', name: `箱子${i}`, parent_id: 1, geometry: null }))
  const out = resolveLayout([{ id: 9, kind: 'room', name: '屋', parent_id: null, geometry: { x: 0, z: 0, w: 4, d: 4 } }, { ...host, parent_id: 9 }, ...kids]).filter((l) => l.kind === 'box')
  const edges = levelEdges(effectiveGeometry(host)), cols = [1, 3, 2]
  for (const { geometry: g } of out) {
    near(g.y, edges[g.level - 1], 0.001)
    assert.ok(g.h <= edges[g.level] - edges[g.level - 1], '比这一层还高')
    const cell = 1.2 / cols[g.level - 1], c = Math.floor((g.x + 0.6) / cell)
    assert.ok(g.x - g.w / 2 >= c * cell - 0.6 - 1e-6 && g.x + g.w / 2 <= (c + 1) * cell - 0.6 + 1e-6, '跨过了隔板')
  }
  assert.ok(new Set(out.map((l) => `${l.geometry.level}/${l.geometry.x}`)).size === 7, '叠在一起了')
})

// ---------- 改分层 ----------
const hs = (tiers) => tiers.map((t) => Math.round(t.h * 1000) / 1000)
test('加减层、改高度、挪层板: 总高始终不变, 每层都留得下手', () => {
  const t = [tier(0.4, 2, 'drawer'), tier(0.6, 1, 'door'), tier(1)]
  assert.deepEqual(hs(evenly(t)), [0.667, 0.667, 0.667])
  assert.deepEqual(hs(setCount(t, 4)), [0.3, 0.45, 0.75, 0.5])
  assert.deepEqual(hs(setCount(t, 2)), [0.8, 1.2])
  assert.equal(setCount(t, 99).length, MAX_TIERS)
  assert.equal(setCount(t, 0).length, 1)
  assert.deepEqual(hs(setHeight(t, 0, 0.5)), [0.5, 0.5, 1])             // 找上面那层要
  assert.deepEqual(hs(setHeight(t, 0, 0.3)), [0.3, 0.7, 1])
  assert.deepEqual(hs(setHeight(t, 2, 1.3)), [0.4, 0.3, 1.3])           // 最上面的只能找下面要
  assert.deepEqual(hs(setHeight(t, 1, 9)), [MIN_TIER, 1.9, MIN_TIER])
  assert.deepEqual(hs(setHeight([tier(1)], 0, 0.3)), [1])
  assert.deepEqual(hs(moveBoard(t, 1, 1.2)), [0.4, 0.8, 0.8])
  assert.deepEqual(hs(moveBoard(t, 1, 5)), [0.4, 1.55, MIN_TIER])
  for (const v of [evenly(t), setCount(t, 7), setHeight(t, 1, 0.01), moveBoard(t, 0, -1), splitTier(t, 1).tiers, dropTier(t, 0).tiers]) near(v.reduce((n, x) => n + x.h, 0), 2)
  assert.deepEqual(hs(t), [0.4, 0.6, 1])                                // 不改原来那份
})

test('拆开、删掉一层: 原来第几层的东西现在算第几层', () => {
  const t = [tier(0.4), tier(0.6), tier(1)], cut = splitTier(t, 1), less = dropTier(t, 1), first = dropTier(t, 0)
  assert.deepEqual([hs(cut.tiers), [1, 2, 3].map(cut.level)], [[0.4, 0.3, 0.3, 1], [1, 2, 4]])
  assert.deepEqual([hs(less.tiers), [1, 2, 3].map(less.level)], [[1, 1], [1, 1, 2]])
  assert.deepEqual([hs(first.tiers), [1, 2, 3].map(first.level)], [[1, 1], [1, 1, 2]])
})

test('和默认样子没差别就不存', () => {
  const spec = { kind: 'cabinet', name: '柜子', w: 1.2, h: 2, levels: 4 }
  assert.equal(compact(plainTiers(spec), spec), null)
  assert.equal(compact(plainTiers({ ...spec, levels: 6 }), spec), null)  // 只改了层数, 存 levels 就够
  assert.deepEqual(compact([tier(0.50004, 1, 'door'), tier(1.5, 1, 'door')], spec).map((t) => t.h), [0.5, 1.5])
  assert.ok(compact([tier(1, 2, 'door'), tier(1, 1, 'door')], spec))
  const front = (kind, name, w = 1, h = 1, y = 0) => usualFront({ kind, name, w, h, y })
  assert.deepEqual([front('shelf', '书架'), front('drawer', '斗柜'), front('wardrobe', '衣柜'), front('cabinet', '床头柜'), front('cabinet', '餐边柜', 1.3, 0.85), front('cabinet', '小柜', 0.5, 0.5), front('cabinet', '小吊柜', 0.5, 0.5, 1.5)],
    ['open', 'drawer', 'door', 'drawer', 'door', 'drawer', 'door'])
})

// ---------- 模型 ----------
const SPECS = {
  shelf: [['书架', 1, 1.8, 0.3, 0], ['阳台置物架', 0.9, 1.6, 0.35, 0], ['小书架', 0.3, 0.4, 0.2, 0]],
  cabinet: [['柜子', 1.2, 2, 0.5, 0], ['吊柜', 1.4, 0.65, 0.35, 1.5], ['镜柜', 0.75, 0.7, 0.16, 1.25], ['床头柜', 0.48, 0.52, 0.4, 0], ['橱柜', 1.8, 0.85, 0.6, 0], ['电视柜', 1.8, 0.48, 0.42, 0], ['鞋柜', 1, 1.05, 0.35, 0]],
  wardrobe: [['衣柜', 1.6, 2.2, 0.6, 0]],
  drawer: [['抽屉柜', 1, 0.8, 0.45, 0]],
}
const SETUPS = {
  '一层': [tier(1, 1, 'door')],
  '全敞开': [tier(1), tier(1), tier(1)],
  '全抽屉': [tier(1, 1, 'drawer'), tier(2, 1, 'drawer')],
  '抽屉+柜门+敞开': [tier(0.25, 2, 'drawer'), tier(0.4, 3, 'door'), tier(0.4, 3, 'door'), tier(0.3, 2), tier(0.5, 1, 'glass')],
  '六格玻璃': [tier(1, 6, 'glass'), tier(1, 6, 'glass')],
  '高矮悬殊': [tier(5, 1, 'door'), tier(0.4, 1, 'drawer'), tier(1, 4)],
  '很多层': Array.from({ length: MAX_TIERS }, (_, i) => tier(1, 1 + (i % 3), ['open', 'door', 'glass', 'drawer'][i % 4])),
}
const reach = (parts) => {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
  for (const g of parts.values()) {
    const p = g.getAttribute('position')
    for (let i = 0; i < p.count; i++) for (const [k, v] of [p.getX(i), p.getY(i), p.getZ(i)].entries()) {
      assert.ok(Number.isFinite(v), '顶点不是数字')
      if (v < lo[k]) lo[k] = v
      if (v > hi[k]) hi[k] = v
    }
  }
  return { lo, hi }
}

test('各种柜子配上各种层格: 不出外框, 格子的编号、高度都对', () => {
  for (const [kind, list] of Object.entries(SPECS)) for (const [name, w, h, d, y] of list) for (const [label, tiers] of Object.entries(SETUPS)) {
    const say = `${name} / ${label}`
    const g = effectiveGeometry({ kind, geometry: { w, h, d, tiers } })
    const f = buildFurniture({ kind, id: 3, name, room: '', w, h, d, levels: g.levels, tiers: g.tiers, y, color: null })
    const { lo, hi } = reach(f.parts)
    assert.ok(lo[0] >= -w / 2 - 0.01 && hi[0] <= w / 2 + 0.01, `${say}: 宽 ${lo[0]}..${hi[0]}`)
    assert.ok(lo[1] >= -0.004 && hi[1] <= h + 0.06, `${say}: 高 ${lo[1]}..${hi[1]}`)
    assert.ok(lo[2] >= -d / 2 - 0.01 && hi[2] <= d / 2 + 0.05, `${say}: 深 ${lo[2]}..${hi[2]}`)
    const edges = levelEdges(g), seen = new Set(), legs = /床头|抽屉柜/.test(name)
    for (const s of f.slots.filter((q) => !q.spare)) {
      const { level, col = 1, cols = 1 } = s
      assert.ok(level >= 1 && level <= tiers.length, `${say}: 第 ${level} 层`)
      assert.equal(cols, tiers[level - 1].cols, `${say}: 第 ${level} 层的格数`)
      assert.ok(!seen.has(`${level}/${col}`), `${say}: 重复的格子`)
      seen.add(`${level}/${col}`)
      const x0 = w * (col - 1) / cols - w / 2, x1 = w * col / cols - w / 2
      assert.ok(s.x0 >= x0 - 0.006 && s.x1 <= x1 + 0.006, `${say}: 第 ${level} 层第 ${col} 格 ${s.x0}..${s.x1} 不在 ${x0}..${x1}`)
      // 带脚的抽屉柜: 脚占掉的高度由所有抽屉分摊, 和按总高算的层线对不齐, 只要求不出柜子
      const [low, high] = legs && tiers.every((t) => t.front === 'drawer' && t.cols === 1) ? [0, h] : [edges[level - 1], edges[level]]
      assert.ok(s.y >= low - 0.002 && s.y + s.h <= high + 0.002, `${say}: 第 ${level} 层 ${s.y}+${s.h} 不在 ${low}..${high}`)
      const front = tiers[level - 1].front
      if (front === 'drawer') assert.ok(s.mover >= 0 && f.movers[s.mover].type === 'slide', `${say}: 抽屉里的东西要跟着抽屉走`)
      else assert.equal(!!s.open, front !== 'door', `${say}: 第 ${level} 层是不是敞着`)
    }
    // 只要够高够宽, 每一格都得能放东西
    tiers.forEach((t, i) => { if (edges[i + 1] - edges[i] > 0.2 && w / t.cols > 0.1) for (let c = 1; c <= t.cols; c++) assert.ok(seen.has(`${i + 1}/${c}`), `${say}: 第 ${i + 1} 层第 ${c} 格没有地方放东西`) })
  }
})

test('门面全是原来的样子, 层高也平均: 和没分层时一模一样', () => {
  const usual = { shelf: 'open', cabinet: 'door', wardrobe: 'door', drawer: 'drawer' }
  for (const [kind, list] of Object.entries(SPECS)) for (const [name, w, h, d, y] of list) {
    if (name === '床头柜' || name === '小书架') continue
    const spec = { kind, id: 5, name, room: '', w, h, d, levels: 3, y, color: null }
    const tiers = effectiveGeometry({ kind, geometry: { h, tiers: [1, 1, 1].map((v) => tier(v, 1, usual[kind])) } }).tiers
    const a = buildFurniture(spec), b = buildFurniture({ ...spec, tiers })
    assert.deepEqual([...b.parts.keys()], [...a.parts.keys()], name)
    for (const [mat, g] of a.parts) {
      const p = g.getAttribute('position').array, q = b.parts.get(mat).getAttribute('position').array
      assert.equal(q.length, p.length, `${name}: ${mat}`)
      for (let i = 0; i < p.length; i++) if (Math.abs(p[i] - q[i]) > 1e-5) assert.fail(`${name}: ${mat} 的形状变了`)
    }
    assert.equal(b.slots.length, a.slots.length, name)
  }
})
