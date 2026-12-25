// 不进 3D 画面改大小、离地、朝向: 和画面里拖出来的一样, 顶上搁着的东西跟着走。
import assert from 'node:assert/strict'
import test from 'node:test'
import { sceneOf } from '../src/composables/pieces.js'
import { spreadRow } from '../src/composables/sceneLayout.js'

const near = (a, b, eps = 2e-3) => assert.ok(Math.abs(a - b) <= eps, `${a} ≠ ${b}`)
const room = { id: 1, kind: 'room', name: '客厅', parent_id: null, geometry: { x: 10, y: 0, z: 0, w: 4, d: 4, h: 2.7, rot: 0 } }
const apply = (list, changes) => list.map((l) => { const c = changes.find((q) => q.id === l.id); return c ? { ...l, ...c } : l })

// 柜子靠着北墙 (正面朝南), 上面搁着电视
const stand = { id: 2, kind: 'cabinet', name: '电视柜', parent_id: 1, geometry: { x: 0, y: 0, z: -1.775, w: 1.8, h: 0.5, d: 0.42, rot: 0, faced: 0 } }
const tv = { id: 3, kind: 'tv', name: '电视', parent_id: 1, geometry: { x: 0.1, y: 0.5, z: -1.78, w: 1.2, h: 0.7, d: 0.1, rot: 0, faced: 0 } }

test('加深: 背靠墙不动往外长; 加高: 上面的电视跟着抬', () => {
  const list = [room, stand, tv]
  const deep = sceneOf(apply(list, sceneOf(list).reshape(2, { d: 0.6 }))).look(2)
  near(deep.d, 0.6); near(deep.z - deep.d / 2, -1.985)
  const changes = sceneOf(list).reshape(2, { h: 0.8 }), after = sceneOf(apply(list, changes))
  assert.deepEqual(changes.map((c) => c.id), [2, 3])
  near(after.look(2).h, 0.8); near(after.look(3).y, 0.8); near(after.look(3).x, 10.1)
})

test('侧着靠墙、数据里宽深是反的: 说的还是站在正面看到的宽和深', () => {
  // 数据写着 0.6 宽 1.6 深, 贴着西墙, 自动转身朝东
  const list = [room, { id: 2, kind: 'wardrobe', name: '衣柜', parent_id: 1, geometry: { x: -1.68, y: 0, z: 0, w: 0.6, h: 2.2, d: 1.6, rot: 0 } }]
  const now = sceneOf(list).look(2)
  near(now.w, 1.6); near(now.d, 0.6); assert.equal(now.rot, 270)
  const next = sceneOf(apply(list, sceneOf(list).reshape(2, { w: 2 }))).look(2)
  near(next.w, 2); near(next.d, 0.6); assert.equal(next.rot, 270); near(next.x, now.x)
})

test('离地和朝向', () => {
  const list = [room, stand]
  const up = sceneOf(apply(list, sceneOf(list).reshape(2, { y: 1.4 }))).look(2)
  near(up.y, 1.4)
  near(sceneOf(apply(list, sceneOf(list).reshape(2, { y: 9 }))).look(2).y, 2.2)       // 顶到天花板为止
  const t = sceneOf(apply(list, sceneOf(list).reshape(2, { turned: 90 }))).look(2)
  assert.equal(t.turned, 90); near(t.w, 1.8)
  assert.ok(t.z - 0.9 >= -2.001, '转过来以后伸到墙外了')
})

test('柜子里的箱子: 只改大小, 还在原来那一格', () => {
  const list = [room, { ...stand, geometry: { ...stand.geometry, h: 1.8, levels: 3 } }, { id: 4, kind: 'box', name: '药箱', parent_id: 2, geometry: { x: 0.3, y: 0.6, z: 0, w: 0.3, h: 0.2, d: 0.2, level: 2 } }]
  const [{ geometry: g, ...rest }] = sceneOf(list).reshape(4, { w: 0.4, h: 0.25 })
  assert.deepEqual([rest.id, rest.parent_id, g.w, g.h, g.d, g.level, g.x], [4, 2, 0.4, 0.25, 0.2, 2, 0.3])
})

test('复制: 右边有地方放右边, 没有就放左边, 都没有就算了', () => {
  const at = (x, w = 1) => sceneOf([room, { ...stand, geometry: { ...stand.geometry, x, w } }]).beside(2)
  near(at(0).x, 1); near(at(1.4).x, 0.4)
  assert.equal(at(0, 3), null)
})

// 没设过朝向的柜子靠着哪面墙就自动背对哪面墙。里面的东西一律从正面看着排, 挪了、改了柜子也不会乱
const walls = { 北: { x: 0, z: -1.75, w: 1.6, d: 0.5 }, 南: { x: 0, z: 1.75, w: 1.6, d: 0.5 }, 西: { x: -1.75, z: 0, w: 0.5, d: 1.6 }, 东: { x: 1.75, z: 0, w: 0.5, d: 1.6 } }
const box = (id, geometry) => ({ id, kind: 'box', name: `箱子${id}`, parent_id: 2, geometry: { w: 0.3, h: 0.3, d: 0.3, ...geometry } })
const across = (list, id) => { const s = sceneOf(list), q = s.look(2), p = s.look(id), a = q.rot * Math.PI / 180; return (p.x - q.x) * Math.cos(a) + (p.z - q.z) * Math.sin(a) }          // 站在正面看, 离柜子中间多远 (左负右正)
for (const [side, g] of Object.entries(walls)) test(`靠${side}墙的柜子: 里面的从左往右排, 改高、挪走以后还是老样子`, () => {
  const host = { id: 2, kind: 'cabinet', name: '柜子', parent_id: 1, geometry: { y: 0, h: 2, rot: 0, tiers: [1, 3, 1].map((cols) => ({ h: 0.6, cols, front: 'open' })), ...g } }
  for (const [kids, want] of [
    [[box(3, { level: 1 }), box(4, { level: 1 })], [-0.61, -0.28]],                                    // 只说了第几层
    [[box(3, { level: 1, slot: 2, x: 0, z: 0 }), box(4, { level: 1, slot: 1, x: 0, z: 0 })], [-0.35, -0.65]],
    [[box(3, { level: 2, slot: 3 }), box(4, { level: 2, slot: 1, x: 0, z: 0 })], [0.457, -0.533]],       // 隔成三格
  ]) {
    const list = [room, host, ...kids]
    kids.forEach((k, n) => near(across(list, k.id), want[n], 0.03))
    assert.equal(sceneOf(list).look(2).turned, { 北: 0, 南: 180, 西: 270, 东: 90 }[side])
    const taller = apply(list, sceneOf(list).reshape(2, { h: 2.2, y: 0.1 }))
    kids.forEach((k, n) => { near(across(taller, k.id), across(list, k.id)); near(sceneOf(taller).look(k.id).turned, 0) })
  }
})

test('排开: 隔成几格的层先分进各格, 每格里不叠着', () => {
  assert.deepEqual(spreadRow(1.2, 1, [0.3, 0.3]), [{ slot: 1 }, { slot: 2 }])                       // 没隔开: 只记第几个
  assert.deepEqual(spreadRow(1.2, 3, [0.3, 0.1]).map((s) => s.slot), [1, 2])                       // 格子够: 一格一个
  for (const [width, cols, sizes] of [[1.2, 2, [0.2, 0.2, 0.2, 0.2]], [1.2, 2, [0.1, 0.3, 0.2]], [1.5, 3, [0.2, 0.1, 0.1, 0.2, 0.3]], [0.9, 2, [0.4, 0.05, 0.05, 0.05]]]) {
    const row = spreadRow(width, cols, sizes), cell = width / cols
    row.forEach(({ slot, x }, i) => {
      const left = (slot - 1) * cell - width / 2, say = JSON.stringify([sizes, row])
      assert.ok(x - sizes[i] / 2 >= left - 1e-9 && x + sizes[i] / 2 <= left + cell + 1e-9, `出了格子 ${say}`)
      if (i) assert.ok(x - sizes[i] / 2 >= row[i - 1].x + sizes[i - 1] / 2 - 1e-9, `叠在一起 ${say}`)
    })
    assert.equal(new Set(row.map((s) => s.slot)).size, cols, '有格子空着')
  }
  const tight = spreadRow(0.8, 2, [0.3, 0.3, 0.3, 0.3])                                            // 放不下: 叠着一点, 但不出格子
  near(tight[0].x, -0.25); near(tight[1].x, -0.15); near(tight[3].x, 0.25)
})
test('转过 90° 的箱子按看到的宽往右排', () => {
  const host = { id: 2, kind: 'shelf', name: '架子', parent_id: 1, geometry: { x: 0, y: 0, z: 0, w: 1.2, h: 1.8, d: 0.5, levels: 3, rot: 0 } }
  const list = [room, host, box(3, { x: 0, z: 0, w: 0.4, d: 0.2, rot: 90, level: 1, slot: 1 }), box(4, { x: 0, z: 0, w: 0.4, d: 0.2, level: 1, slot: 2 })]
  near(across(list, 3), -0.5); near(across(list, 4), -0.2)
})
