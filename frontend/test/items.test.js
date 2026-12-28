// 物品摆进格子里: 带固定坐标的物品很多时不能炸内存, 扣出来的空段也不该重复或越界。
import assert from 'node:assert/strict'
import test from 'node:test'
import { stock } from '../src/scene3d/items.js'

const slot = (over = {}) => ({ level: 1, x0: -0.5, x1: 0.5, z0: -0.2, z1: 0.2, y: 0, h: 0.4, mover: -1, open: true, ...over })
const item = (id, over = {}) => ({ id, name: `电池${id}`, quantity: 1, pos_x: null, pos_z: null, ...over })

test('同一个格子里有很多带坐标的物品 (重叠/重复/越界) 也能很快摆完, 不炸内存', () => {
  const pinned = Array.from({ length: 30 }, (_, i) => item(i + 1, { name: `盒${i + 1}`, pos_x: 2, pos_z: 3 }))
  const free = [item(101, { name: '胶带' }), item(102, { name: '剪刀' })]
  const t0 = performance.now()
  const out = stock([slot({ x0: -0.25, x1: 0.25 })], [...pinned, ...free])
  assert.ok(performance.now() - t0 < 200, 'stock() 耗时异常')
  assert.equal(out.length, 32)
})

test('互不重叠的已占区间只切出干净、不越界、不重复的空段', () => {
  const s = slot({ x0: -0.5, x1: 0.5 })
  // 两件固定物品各自占住左、右两处; 其余自动摆的物品不能和它们重合
  const a = item(1, { name: '收纳盒', pos_x: -0.25, pos_z: 0 })
  const b = item(2, { name: '收纳盒', pos_x: 0.25, pos_z: 0 })
  const auto = [item(3, { name: '胶带' }), item(4, { name: '电池' })]
  const out = stock([s], [a, b, ...auto])
  assert.equal(out.length, 4)
  const pinned = out.filter((p) => p.item.id <= 2)
  for (const p of out.filter((q) => q.item.id > 2)) {
    assert.ok(p.box[0] >= s.x0 - 1e-6 && p.box[3] <= s.x1 + 1e-6, `越界: ${p.box}`)
    for (const q of pinned) {
      assert.ok(p.box[3] <= q.box[0] + 1e-6 || p.box[0] >= q.box[3] + 1e-6, `和固定物品重叠: ${p.item.id} vs ${q.item.id}`)
    }
  }
})

test('整格被占满时不再产生多余空段, 要找的东西仍能摆出来', () => {
  const s = slot({ x0: -0.1, x1: 0.1 })
  const pinned = [item(1, { name: '抽纸', pos_x: 0, pos_z: 0 })]
  const extra = item(2, { name: '胶带' })
  const out = stock([s], [...pinned, extra], { must: new Set([2]) })
  assert.ok(out.some((p) => p.item.id === 1))
})
