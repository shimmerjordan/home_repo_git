// 不进 3D 画面也能改一件家具的大小、离地和朝向 (填表、复制时用), 结果和在画面里拖出来的一样。
import { outlineOf, sceneWorld } from './autoLayout.js'
import { asStored, clash, gaps, keepInside, norm, resize, ridersOf, riding, rise, shift } from './placing.js'
import { pointInPolygon } from './sceneLayout.js'

const isRoomy = (i) => !i || i.loc.kind === 'room' || i.loc.kind === 'home'
const round = (v) => Math.round(v * 1000) / 1000

export function sceneOf(locations) {
  const { world, facing } = sceneWorld(locations), all = [...world.values()]
  const hostOf = (i) => world.get(i.loc.parent_id) || null
  const extraOf = (i) => (i.loc.kind === 'room' ? 0 : facing.get(i.loc.id) || 0)
  const rooms = all.filter((i) => i.loc.kind === 'room').map((info) => ({ info, poly: outlineOf(info) }))
  function roomOf(i) {
    const up = hostOf(i)
    if (i.loc.kind === 'room' || !isRoomy(up)) return null
    return rooms.find((r) => r.info === up) || rooms.find((r) => pointInPolygon(i.x, i.z, r.poly)) || null
  }
  // 站在正面看到的样子, 意思同 placing.js 里的 piece
  function pieceOf(i) {
    const e = extraOf(i), { w, h, d } = i.geo
    return { id: i.loc.id, kind: i.loc.shape || i.loc.kind, name: i.loc.name || '', x: i.x, y: i.y, z: i.z, rot: norm(i.rotDeg + e), w: e % 180 ? d : w, h, d: e % 180 ? w : d }
  }
  const around = (i, room) => all.filter((o) => o !== i && isRoomy(hostOf(o)) && !isRoomy(o) && roomOf(o) === room).map(pieceOf)
  // 里面放着东西的, 坐标系不能转: 那些东西的位置是照它记的
  const hosts = new Set(locations.map((l) => l.parent_id))
  const store = (i, p) => ({ id: i.loc.id, parent_id: i.loc.parent_id ?? null, geometry: asStored(p, i.loc.geometry || {}, hostOf(i), ...(hosts.has(i.loc.id) ? [extraOf(i), true] : [])) })

  return {
    // 画出来的那一份: 补齐了坐标, 按名字认了类型
    loc: (id) => world.get(id)?.loc || null,
    // floor: 脚下的地面有多高。turned: 比房间 (或装着它的家具) 多转了多少
    look(id) {
      const i = world.get(id)
      if (!i) return null
      const p = pieceOf(i), up = hostOf(i)
      return { ...p, floor: up?.y || 0, turned: norm(p.rot - (up ? pieceOf(up).rot : 0)) }
    },
    // change: { w, h, d, y, turned }, 长度是米, y 从地面量起。返回 [{ id, parent_id, geometry }], 顶上搁着的跟着走
    reshape(id, change) {
      const i = world.get(id), up = hostOf(i), has = (k) => change[k] != null
      if (!isRoomy(up)) {                          // 在别的家具里: 只改大小, 放在第几层另说
        const across = extraOf(i) % 180 !== 0, g = { ...(i.loc.geometry || {}) }
        for (const [k, to] of [['w', across ? 'd' : 'w'], ['d', across ? 'w' : 'd'], ['h', 'h']]) if (has(k)) g[to] = round(change[k])
        if (has('turned')) g.rot = norm(change.turned)
        return [{ id, parent_id: i.loc.parent_id, geometry: g }]
      }
      const room = roomOf(i), from = pieceOf(i), near = around(i, room), top = i.loc.kind === 'room' ? [] : ridersOf(from, near), still = near.filter((o) => !top.some((r) => r.piece === o))
      const floor = up?.y || 0
      let p = from
      for (const k of ['w', 'd', 'h']) if (has(k)) p = resize(p, k, change[k], gaps(p, { poly: room?.poly, others: still }))
      if (has('y')) p = { ...p, y: rise(p, floor + change.y, { floor, ceiling: room?.info.geo.h || 2.7, free: true }) }
      if (has('turned')) p = { ...p, rot: norm(change.turned + (up ? pieceOf(up).rot : 0)) }
      if (room) p = keepInside(p, room.poly)
      return [store(i, p), ...top.map((r) => store(world.get(r.piece.id), riding(r, p)))]
    },
    // 紧挨着它再摆一件一样的, 摆在哪 (先右边后左边)。两边都放不下就是 null
    beside(id) {
      const i = world.get(id), room = i && roomOf(i)
      if (!room) return null
      const p = pieceOf(i), near = [p, ...around(i, room)]
      for (const side of ['right', 'left']) {
        const q = shift(p, side, p.w), kept = keepInside(q, room.poly)
        if (Math.hypot(kept.x - q.x, kept.z - q.z) < 0.003 && !clash(q, near)) return store(i, kept).geometry
      }
      return null
    },
  }
}
