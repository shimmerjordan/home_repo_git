// 添家具: 名字不重、摆的地方不撞别的、小东西进得了柜子。
import assert from 'node:assert/strict'
import test from 'node:test'
import { overlap } from '../src/composables/autoLayout.js'
import { CATALOG, copyOf, freshName, holds, newPiece } from '../src/composables/furnishing.js'
import { sceneOf } from '../src/composables/pieces.js'
import { clash } from '../src/composables/placing.js'
import { pointInPolygon } from '../src/composables/sceneLayout.js'
import { buildFurniture } from '../src/scene3d/furniture/index.js'

const all = CATALOG.flatMap((g) => g.items), by = (key) => all.find((e) => e.key === key)
const home = [{ id: 1, kind: 'home', name: '我家', parent_id: null, geometry: null }, { id: 2, kind: 'room', name: '客厅', parent_id: 1, geometry: { x: 3, y: 0, z: 1, w: 6, d: 5, h: 2.7, rot: 0 } }, { id: 3, kind: 'room', name: '没量过的房间', parent_id: 1, geometry: null }]
let next = 100
const add = (list, key, parent = 2) => [...list, { id: next++, ...newPiece(list, by(key), parent) }]

test('目录里每一件都建得出来, 编号和名字不重', () => {
  assert.equal(new Set(all.map((e) => e.key)).size, all.length)
  assert.equal(new Set(all.map((e) => e.name)).size, all.length)
  for (const { kind, name, geometry: g } of all) {
    const f = buildFurniture({ kind, name, id: 1, room: '', color: null, levels: g.levels || 0, tiers: g.tiers || null, y: g.y || 0, w: g.w, h: g.h, d: g.d })
    assert.ok([...f.parts.values()].length, name)
  }
})

test('名字接着往下排, 整个家里都不重', () => {
  const list = ['书架', '书架 2', '床', '2024'].map((name, id) => ({ id, name }))
  assert.deepEqual(['书架', '书架 2', '床', '衣柜', '2024'].map((n) => freshName(list, n)), ['书架 3', '书架 3', '床 2', '衣柜', '2024 2'])
})

test('一件接一件往里添: 都在屋里, 互不相撞, 正面不朝墙', () => {
  let list = home
  for (const key of ['bookshelf', 'sofa', 'tvstand', 'tv', 'custom', 'table', 'chair', 'chair', 'plant', 'wallcabinet', 'ac']) list = add(list, key)
  const s = sceneOf(list), room = [[0, -1.5], [6, -1.5], [6, 3.5], [0, 3.5]], pieces = list.filter((l) => l.id >= 100).map((l) => s.look(l.id))
  for (const p of pieces) {
    assert.ok(pointInPolygon(p.x, p.z, room), `${p.name} 不在屋里`)
    const hit = clash(p, pieces.filter((o) => o !== p))
    assert.ok(!hit, `${p.name} 和 ${hit?.name} 叠着`)
  }
  const tv = pieces.find((p) => p.kind === 'tv'), stand = pieces.find((p) => p.name === '电视柜')
  assert.ok(Math.hypot(tv.x - stand.x, tv.z - stand.z) < 0.01 && Math.abs(tv.y - 0.48) < 0.001, '电视要搁在电视柜上')
  assert.ok(pieces.find((p) => p.name === '吊柜').y > 1.4)
  const shelf = pieces.find((p) => p.name === '书架'), front = { ...shelf, y0: 0, y1: 1, x: shelf.x - Math.sin(shelf.rot * Math.PI / 180) * 0.5, z: shelf.z + Math.cos(shelf.rot * Math.PI / 180) * 0.5 }
  assert.ok(pointInPolygon(front.x, front.z, room) && overlap(front, front))
})

test('找空处照画面上看到的算: 房间改小后留在墙外的、没登记在哪间房的, 都要避开', () => {
  const list = [
    { id: 1, kind: 'home', name: '我家', parent_id: null, geometry: null },
    { id: 2, kind: 'room', name: '客厅', parent_id: 1, geometry: { x: -0.07, y: 0, z: -1.11, w: 4.24, d: 2.32, h: 2.7, rot: 0 } },
    { id: 3, kind: 'cabinet', name: '柜子', parent_id: 2, geometry: { x: 1.1, y: 0, z: -1.46, w: 1.2, h: 2, d: 0.5, rot: 0 } },      // 背板存在墙外半米
    { id: 4, kind: 'desk', name: '旧书桌', parent_id: null, geometry: { x: -0.85, y: 0, z: -1.56, w: 1.2, h: 0.75, d: 0.6, rot: 0 } },      // 正站在客厅里
  ]
  for (const e of all.filter((q) => q.key !== 'bed')) {          // 双人床是真放不下
    const s = sceneOf([...list, { id: 9, ...newPiece(list, e, 2) }]), hit = clash(s.look(9), [s.look(3), s.look(4)])
    assert.ok(!hit, `${e.name} 和 ${hit?.name} 叠着`)
  }
  // 列表里建的, 还没有坐标: 画出来也不撞
  const bare = [...list, ...['书架', '抽屉柜'].map((name, i) => ({ id: 20 + i, name, kind: 'box', parent_id: 2, geometry: null }))], s = sceneOf(bare), ps = [3, 4, 20, 21].map(s.look)
  for (const q of ps) assert.ok(!clash(q, ps.filter((o) => o !== q)), `${q.name} 叠着别的`)
})

test('一个电视柜只托一台电视; 没有房间时一件挨一件排开', () => {
  const two = add(add(add(home, 'tvstand'), 'tv'), 'tv'), s = sceneOf(two), [stand, a, b] = two.slice(-3).map((l) => s.look(l.id))
  assert.ok(Math.abs(a.y - stand.h) < 0.001 && !clash(a, [b]))
  let list = []
  for (const key of ['custom', 'bookshelf', 'desk']) list = add(list, key, null)
  const row = sceneOf(list), ps = list.map((l) => row.look(l.id))
  for (const q of ps) assert.ok(!clash(q, ps.filter((o) => o !== q)), q.name)
})

test('选中柜子时, 箱子放进空着的格子; 书桌上放桌面', () => {
  let list = add(add(home, 'bookshelf'), 'desk')
  const shelf = list.find((l) => l.name === '书架'), desk = list.find((l) => l.name === '书桌')
  assert.deepEqual([holds(shelf, 'box'), holds(shelf, 'sofa'), holds(desk, 'box'), holds(desk, 'microwave'), holds(home[1], 'box')], [true, false, true, true, false])
  for (const key of ['bin', 'bin', 'bin', 'medicine']) list = add(list, key, shelf.id)
  const bins = list.filter((l) => l.parent_id === shelf.id)
  assert.equal(new Set(bins.map((l) => `${l.geometry.level}/${l.geometry.x}`)).size, 4)
  for (const { geometry: g } of bins) assert.ok(g.d <= 0.25 && g.h <= 0.3 && g.level >= 1, JSON.stringify(g))
  list = add(list, 'bin', desk.id)
  assert.equal(list[list.length - 1].geometry.y, 0.75)
})

test('灶具: 有橱柜就嵌上去, 没有就放一台落地的', () => {
  const alone = add(home, 'stove').pop().geometry
  assert.deepEqual([alone.y, alone.h], [0, 0.85])
  const on = add(add(home, 'counter'), 'stove').pop().geometry
  assert.deepEqual([on.y, on.h], [0.85, 0.1])
})

test('房间还没量过也能添; 复制的那件紧挨着、朝向一样', () => {
  const list = add(home, 'cabinet', 3), made = list[list.length - 1]
  const copy = { id: 999, ...copyOf(list, made.id) }, s = sceneOf([...list, copy])
  const a = s.look(made.id), b = s.look(999)
  assert.equal(copy.name, '储物柜 2')
  assert.equal(b.rot, a.rot)
  assert.ok(Math.abs(Math.hypot(a.x - b.x, a.z - b.z) - 1.2) < 0.01 || !clash(b, [a]))
  assert.equal(b.levels ?? copy.geometry.levels, 4)
})
