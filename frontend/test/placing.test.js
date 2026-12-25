// node --test test/
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildWorldMap } from '../src/composables/sceneLayout.js'
import { corners, facingMap, resolveLayout } from '../src/composables/autoLayout.js'
import { GAP, asStored, clash, gaps, hang, keepInside, rise, shift, slide, spin, standsOn, stretch, toWall, touching, wallHit } from '../src/composables/placing.js'

const near = (a, b, e = 0.002) => assert.ok(Math.abs(a - b) <= e, `${a} ≠ ${b}`)
const room = [[-2, -1.5], [2, -1.5], [2, 1.5], [-2, 1.5]]                                  // 4 × 3 米
const ell = [[-3, -2], [3, -2], [3, 0], [0, 0], [0, 2], [-3, 2]]                          // L 形, 内角在 (0, 0)
const piece = (o) => ({ id: 1, kind: 'cabinet', x: 0, y: 0, z: 0, rot: 0, w: 1.2, h: 2, d: 0.5, ...o })
const inside = (p, poly) => { const q = keepInside(p, poly); near(q.x, p.x); near(q.z, p.z) }

test('靠近哪面墙就背对哪面墙', () => {
  for (const [x, z, rot, wx, wz] of [[0, -1.2, 0, 0, -1.25 + GAP], [0, 1.2, 180, 0, 1.25 - GAP], [-1.7, 0, 270, -1.75 + GAP, 0], [1.7, 0, 90, 1.75 - GAP, 0]]) {
    const p = slide(piece(), { x, z }, { poly: room })
    near(p.rot, rot); near(p.x, wx); near(p.z, wz); assert.notEqual(p.wall, null)
  }
})
test('屋子中间不吸也不转', () => {
  const p = slide(piece({ rot: 90 }), { x: 0.3, z: 0.2 }, { poly: room })
  assert.equal(p.wall, null); assert.equal(p.rot, 90); near(p.x, 0.3); near(p.z, 0.2)
})
test('关了吸附只保证不出屋', () => {
  const p = slide(piece({ rot: 30 }), { x: 5, z: 0 }, { poly: room, free: true })
  assert.equal(p.rot, 30); inside(p, room)
  assert.ok(Math.max(...corners(p).map((c) => c[0])) <= 2.001)
})
test('手指拖到墙外, 家具贴着墙走, 到墙角停住', () => {
  const p = slide(piece(), { x: 9, z: -4 }, { poly: room })
  inside(p, room)
  assert.ok(p.x > 1.2 && p.z < -0.7, JSON.stringify(p))
})
test('L 形房间的内角推对方向', () => {
  const p = keepInside(piece({ kind: 'table', w: 1, d: 1, x: 0.4, z: -0.45 }), ell)       // 只有一角伸到内墙里, 往上退 0.05 就行
  near(p.x, 0.4); near(p.z, -0.5)
  inside(slide(piece(), { x: 2, z: 1.5 }, { poly: ell }), ell)
})
test('挨着别的柜子: 边贴边、离得不远也对得齐', () => {
  const other = piece({ id: 2, x: -1.4 + GAP, z: -1.25 + GAP })
  const p = slide(piece(), { x: -0.15, z: -1.3 }, { poly: room, others: [other] })
  near(p.x, other.x + 1.2); near(p.z, other.z)
  const table = slide(piece({ kind: 'table', w: 1.4, d: 0.8, h: 0.75 }), { x: -0.86, z: 0.4 }, { poly: room, others: [{ ...other, x: -1 }] })
  near(table.x - 0.7, -1.6); assert.equal(table.guides.length, 1)
})
test('墙角不来回跳: 贴着的墙要拉远一点才松开', () => {
  const at = { x: -1.6, z: -1.2 }, north = slide(piece(), at, { poly: room, held: 0 }), west = slide(piece(), at, { poly: room, held: 3 })
  assert.equal(north.wall, 0); assert.equal(west.wall, 3)
})
test('特意侧着放的, 顺着墙拖不替他转身', () => {
  const p = piece({ rot: 90, x: 0, z: -0.9 }), { held, skip } = touching(p, room)          // 侧面贴着北墙
  assert.equal(held, null); assert.ok(skip.has(0))
  assert.equal(slide(p, { x: 0.4, z: -0.9 }, { poly: room, skip }).rot, 90)
})
test('椅子靠近桌子就对着桌子', () => {
  const table = piece({ id: 2, kind: 'table', w: 1.4, d: 0.8, h: 0.75 }), chair = piece({ kind: 'chair', w: 0.5, d: 0.5, h: 0.9 })
  assert.equal(slide(chair, { x: 0.1, z: 0.6 }, { poly: room, others: [table] }).rot, 180)
  assert.equal(slide(chair, { x: 0.1, z: -0.6 }, { poly: room, others: [table] }).rot, 0)
  assert.equal(slide(chair, { x: 0.95, z: 0 }, { poly: room, others: [table] }).rot, 90)
})
test('一键靠墙: 去最近的墙, 有东西挡着就换个地方', () => {
  const p = toWall(piece({ x: 0.2, z: -0.5, rot: 40 }), room)
  assert.equal(p.rot, 0); near(p.z, -1.25 + GAP)
  const beside = toWall(piece({ x: 0.2, z: -0.5 }), room, [piece({ id: 2, x: 0.2, z: -1.25 + GAP, w: 1 })])
  assert.equal(beside.rot, 0); assert.ok(Math.abs(beside.x - 0.2) >= 1.08, '让开旁边那件')
  const full = [piece({ id: 2, x: 0, z: -1.25 + GAP, w: 3.9 })], q = toWall(piece({ x: 0.2, z: -0.5 }), room, full)
  assert.notEqual(q.rot, 0); assert.equal(clash(q, full), null)
})
test('离四周多远, 照数字挪', () => {
  const other = piece({ id: 2, x: 1.4, z: -1.2, rot: 0, w: 1 }), p = piece({ x: -1, z: -1.2 })
  const g = Object.fromEntries(gaps(p, { poly: room, others: [other] }).map((s) => [s.side, s]))
  near(g.left.dist, 0.4); near(g.right.dist, 1.3); assert.equal(g.right.id, 2); near(g.back.dist, 0.05); near(g.front.dist, 2.45)
  near(shift(p, 'right', 0.3).x, -0.7); near(shift(p, 'left', -0.1).x, -0.9)
  const turned = Object.fromEntries(gaps(piece({ rot: 90, x: 1.7, z: 0 }), { poly: room }).map((s) => [s.side, s.dist]))
  near(turned.back, 0.05); near(turned.front, 3.45)
  // 挂在高处的不挡低处的
  assert.equal(gaps(p, { poly: room, others: [{ ...other, y: 2.1, h: 0.5 }] }).find((s) => s.side === 'right').id, null)
})
test('离地: 落地、搁在别的上面、和旁边挂着的齐平', () => {
  const low = piece({ id: 2, h: 0.8 }), wall = piece({ id: 3, x: 1.4, y: 1.5, h: 0.7 }), up = piece({ h: 0.6 })
  near(rise(up, 0.03, {}), 0); near(rise(up, 0.78, { others: [low] }), 0.8)
  near(rise(up, 1.48, { others: [wall] }), 1.5); near(rise(up, 1.62, { others: [wall] }), 1.6); near(rise(up, 9, {}), 2.1)
  assert.equal(standsOn({ ...up, y: 0.8 }, [low]).id, 2); assert.equal(standsOn({ ...up, y: 1.2 }, [low]), null)
})
test('旋转停在正方向和 15 度上; 斜墙也停得住', () => {
  assert.equal(spin(93), 90); assert.equal(spin(-4), 0); assert.equal(spin(37), 30); assert.equal(spin(37.2, { free: true }), 37)
  const slant = [[0, 0], [3, 0.8], [3, 4], [0, 4]], along = Math.round(Math.atan2(0.8, 3) * 180 / Math.PI)
  near(spin(along + 3, { poly: slant }), Math.atan2(0.8, 3) * 180 / Math.PI, 0.1)
})
test('拉一个面, 对面不动; 靠近墙和旁边的家具会吸住', () => {
  const p = piece({ x: -1, z: -1.235 }), wide = stretch(p, 'right', 1.03, { poly: room })
  near(wide.w, 1.63); near(wide.x - wide.w / 2, -1.6)
  const full = stretch(p, 'right', 2.95, { poly: room, reach: 0.1 })
  near(full.x + full.w / 2, 2 - GAP); near(full.x - full.w / 2, -1.6)
  const by = stretch(p, 'right', 1.42, { poly: room, reach: 0.1, others: [piece({ id: 2, x: 1, z: -1.235 })] })
  near(by.x + by.w / 2, 0.4)
  near(stretch(p, 'left', -5, { poly: room }).w, 0.05)
  const deep = stretch(piece({ rot: 90, x: 1.735 }), 'front', 0.45, { poly: room })          // 背靠东墙, 往屋里加深
  near(deep.d, 0.7); near(deep.x + deep.d / 2, 1.985)
})
test('挂在墙上: 从屋里看过去碰到的那面墙', () => {
  const rooms = [{ id: 9, poly: room, y: 0, h: 2.7 }], hit = wallHit({ from: [0, 3, 4], to: [0, -0.3, -1] }, rooms)
  assert.equal(hit.i, 0); near(hit.up, 3 - 0.3 * 5.5); near(hit.along, 2)
  assert.equal(wallHit({ from: [0, 3, 4], to: [0, -2, -1] }, rooms), null)                  // 看到的是地板
  // 前面那面墙放倒了: 视线穿过去, 碰到的是后面那面
  const two = [...rooms, { id: 8, poly: [[-2, 1.6], [2, 1.6], [2, 3], [-2, 3]], y: 0, h: 2.7 }], ray = { from: [0, 3, 4], to: [0, -0.3, -1] }
  assert.equal(wallHit(ray, two).room.id, 8)
  assert.equal(wallHit(ray, two, (r) => r.id !== 8).room.id, 9)
  assert.equal(wallHit(ray, two, () => false), null)
  const p = hang(piece({ w: 1.4, h: 0.65, d: 0.35 }), { a: room[0], u: [1, 0], n: [0, 1], len: 4 }, 0.2, 5, { room: rooms[0] })
  near(p.x, -1.3 + GAP); near(p.y, 2.05); near(p.z, -1.5 + 0.175 + GAP); assert.equal(p.rot, 0)
})
test('叠在一起了要说, 椅子塞进桌子不算', () => {
  const table = piece({ id: 2, kind: 'table', w: 1.4, d: 0.8, h: 0.75 })
  assert.equal(clash(piece(), [table]).id, 2)
  assert.equal(clash(piece({ kind: 'chair', w: 0.5, d: 0.5, h: 0.9, z: 0.5 }), [table]), null)
  assert.equal(clash(piece({ kind: 'drawer', w: 0.4, d: 0.5, h: 0.6 }), [table]), null)
  assert.equal(clash(piece({ y: 0.75, kind: 'tv' }), [table]), null)
})

// 存进去再读出来, 画面上应当一动不动 —— 房间转过、上级的家具自动转过身都一样
test('存了再读, 和拖完看到的一样', () => {
  const locs = [
    { id: 1, kind: 'home', name: '家', parent_id: null, geometry: { x: 1, y: 0, z: 2, rot: 0 } },
    { id: 2, kind: 'room', name: '卧室', parent_id: 1, geometry: { x: 3, y: 0, z: 1, w: 4, d: 3, h: 2.7, rot: 90 } },
    { id: 3, kind: 'cabinet', name: '柜子', parent_id: 2, geometry: { x: -1.7, y: 0, z: 0, w: 0.5, d: 1.2, h: 2, rot: 0, levels: 3 } },
    { id: 4, kind: 'box', name: '盒子', parent_id: 3, geometry: { x: 0, y: 0, z: 0, w: 0.4, d: 0.3, h: 0.3, rot: 0, level: 2 } },
  ]
  const world = () => { const w = buildWorldMap(resolveLayout(locs)); return { w, f: facingMap(w) } }
  const look = (id) => {
    const { w, f } = world(), i = w.get(id), extra = f.get(id) || 0, across = extra % 180 !== 0
    return { x: i.x, y: i.y, z: i.z, rot: ((i.rotDeg + extra) % 360 + 360) % 360, w: across ? i.geo.d : i.geo.w, h: i.geo.h, d: across ? i.geo.w : i.geo.d }
  }
  assert.notEqual(world().f.get(3), 0)                                                     // 先确认它确实被自动转过身
  for (const [id, up, extra, by] of [[3, 2, () => null, { x: 0.4, rot: 180, w: 1.5 }], [4, 3, (f) => f.get(3), { x: 0.05, z: 0.02, rot: 90 }]]) {
    const { w, f } = world(), p = look(id), want = { ...p, x: p.x + (by.x || 0), z: p.z + (by.z || 0), rot: (p.rot + (by.rot || 0)) % 360, w: by.w || p.w }
    const loc = locs.find((l) => l.id === id), level = loc.geometry.level
    loc.geometry = { ...asStored(want, loc.geometry, w.get(up), extra(f)), ...(level && { level }) }
    const got = look(id)
    for (const k of ['x', 'y', 'z', 'rot', 'w', 'h', 'd']) near(got[k], want[k], 0.003)
  }
})
