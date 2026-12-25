import { effectiveGeometry } from './sceneLayout.js'

// 每个位置里有几样东西(含下级)。0 号是没指定位置的。
export function countItems(locations, items) {
  const parent = new Map(locations.map((l) => [l.id, l.parent_id]))
  const counts = { 0: 0 }
  for (const i of items) {
    if (!parent.has(i.location_id)) { counts[0]++; continue }
    for (let id = i.location_id, n = 0; id != null && n < 50; id = parent.get(id), n++) counts[id] = (counts[id] || 0) + 1
  }
  return counts
}

// "从下数第2层左起第3个" —— 登记过第几层才有; 名字里已经写明是哪层的不再重复。隔开的层说第几格
function spotOf(loc, host) {
  const { level, slot } = loc?.geometry || {}
  if (!+level || /[层格]/.test(loc.name)) return ''
  const { levels: n = 0, tiers } = host ? effectiveGeometry(host) : {}
  const row = n > 1 && +level === n ? '最上层' : +level === 1 ? '最下层' : `从下数第${level}层`
  return row + (+slot ? `左起第${slot}${tiers?.[level - 1]?.cols > 1 ? '格' : '个'}` : '')
}

// 给人看的路径: 已经在 inside 里面时只报剩下的部分; 只有一个家时不必每行都报家名。
export function shortPath(path, locations, inside = '') {
  if (!path) return '未指定位置'
  const tops = locations.filter((l) => !l.parent_id)
  const head = `${inside || (tops.length === 1 && tops[0].name)} / `
  const names = (path.startsWith(head) ? path.slice(head.length) : path).split(' / ')
  let loc = locations.find((l) => l.full_path === path), text = '', spot = ''
  for (const name of names.reverse()) {
    text = text ? `${name}${spot} / ${text}` : name
    const host = loc && locations.find((l) => l.id === loc.parent_id)
    spot = spotOf(loc, host)
    loc = host
  }
  return spot ? `${spot} / ${text}` : text
}
