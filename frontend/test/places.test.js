import assert from 'node:assert/strict'
import test from 'node:test'
import { countItems, shortPath } from '../src/composables/places.js'

const L = [
  { id: 1, kind: 'home', name: '我家', parent_id: null, full_path: '我家' },
  { id: 2, kind: 'room', name: '书房', parent_id: 1, full_path: '我家 / 书房' },
  { id: 3, kind: 'shelf', name: '书架', parent_id: 2, full_path: '我家 / 书房 / 书架', geometry: { h: 2, levels: 3, tiers: [1, 2, 1].map((cols) => ({ h: 0.6, cols, front: 'open' })) } },
  { id: 4, kind: 'box', name: '工具箱', parent_id: 3, full_path: '我家 / 书房 / 书架 / 工具箱', geometry: { level: 2, slot: 2 } },
  { id: 5, kind: 'box', name: '相册盒', parent_id: 3, full_path: '我家 / 书房 / 书架 / 相册盒', geometry: { level: 3, slot: 1 } },
  { id: 6, kind: 'box', name: '最下层抽屉', parent_id: 3, full_path: '我家 / 书房 / 书架 / 最下层抽屉', geometry: { level: 1 } },
]
test('路径里说清第几层、第几格', () => {
  assert.equal(shortPath('我家 / 书房 / 书架 / 工具箱', L), '书房 / 书架从下数第2层左起第2格 / 工具箱')
  assert.equal(shortPath('我家 / 书房 / 书架 / 相册盒', L), '书房 / 书架最上层左起第1个 / 相册盒')
  assert.equal(shortPath('我家 / 书房 / 书架 / 最下层抽屉', L), '书房 / 书架 / 最下层抽屉')          // 名字里说过了
  assert.equal(shortPath('我家 / 书房 / 书架 / 工具箱', L, '我家 / 书房 / 书架'), '从下数第2层左起第2格 / 工具箱')
  assert.equal(shortPath('', L), '未指定位置')
})
test('数物品: 下级的也算在上级里', () => {
  const n = countItems(L, [{ location_id: 4 }, { location_id: 4 }, { location_id: 3 }, { location_id: null }])
  assert.deepEqual([n[4], n[3], n[2], n[1], n[0]], [2, 3, 3, 3, 1])
})
