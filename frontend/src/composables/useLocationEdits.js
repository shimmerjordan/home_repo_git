// 位置的新建、修改、删除, 以及撤销和重做。物品页和空间页共用一份历史: 在那边改的, 在这边也能撤销。
//
// 所有操作都不抛错: 失败会弹提示并返回 false。不管成没成, 都会重新读一遍数据。
import { computed, shallowRef } from 'vue'
import { api } from '../api'
import { arrangeUpdates } from './autoLayout'
import { fail, notify } from './useToast'

const MAX_STEPS = 60
const MERGE_MS = 3000            // 隔这么久以内的同一种小改动算一步
const past = shallowRef([]), future = shallowRef([])       // [{ label, jobs: [{ who, undo, redo }], done, step, at }], done = 前几件眼下是做了的
const last = () => past.value[past.value.length - 1]

// 一步连同它的重新读取都做完, 才轮到下一步。手快的人前一件还没存完就拖了下一件,
// 下一步要存什么得等轮到它时再照新数据算, 不然会拿旧位置盖掉刚存好的。
let line = Promise.resolve()
const inLine = (job) => (line = line.then(job, job))

// 历史里记的是哪一个位置, 不是它的编号: 撤销删除会拿到新编号, 而删掉的编号又会给后来的新位置用。
const tags = new Map()           // 眼下的编号 → { id }
const tag = (id) => { if (!tags.has(id)) tags.set(id, { id }); return tags.get(id) }

const saved = ({ name, kind, note, geometry }) => ({ name, kind, note, geometry: geometry || null })
const isRoomy = (l) => l.kind === 'room' || l.kind === 'home'

export function useLocationEdits(locations, items, reload) {
  function raw(id) {
    const loc = locations.value.find((l) => l.id === id)
    if (!loc) throw new Error('这个位置已经不在了')
    return loc
  }
  const nameOf = (id) => locations.value.find((l) => l.id === id)?.name || ''

  const patching = (id, patch) => async () => {
    const loc = raw(id), before = saved(loc), me = tag(id), up = tag(loc.parent_id)
    await api.updateLocation(id, patch)
    const after = { ...before, ...patch }, to = tag(patch.parent_id === undefined ? loc.parent_id : patch.parent_id)
    return {
      who: me,
      undo: () => api.updateLocation(me.id, { ...before, parent_id: up.id }),
      redo: () => api.updateLocation(me.id, { ...after, parent_id: to.id }),
    }
  }
  const creating = (payload) => async () => {
    const up = tag(payload.parent_id ?? null), me = { id: null }
    const redo = async () => {
      const made = await api.createLocation({ ...payload, parent_id: up.id })
      me.id = made.id
      tags.set(made.id, me)
      return made
    }
    const made = await redo()
    return { made, redo, undo: async () => { await api.deleteLocation(me.id); tags.delete(me.id); me.id = null } }
  }
  // 删掉一个位置, 下级会提到上一级、里面的物品变成"未指定位置"。撤销时要一并放回去。
  const removing = (loc, kids, inside) => async () => {
    const before = saved(loc), me = tag(loc.id), up = tag(loc.parent_id), under = kids.map(tag)
    const redo = async () => { await api.deleteLocation(me.id); tags.delete(me.id); me.id = null }
    await redo()
    return {
      redo,
      undo: async () => {
        if (!me.id) {               // 中途断了再按一次撤销, 不能又建一个出来
          me.id = (await api.createLocation({ ...before, parent_id: up.id })).id
          tags.set(me.id, me)
        }
        for (const kid of under) await api.updateLocation(kid.id, { parent_id: me.id })
        for (const id of inside) await api.updateItem(id, { location_id: me.id })
      },
    }
  }

  // 一次操作可能动好几条记录, 撤销时一次全部还原。逐条发: 后端是 SQLite 单写, 并发只会互相
  // 等锁。中途失败的话, 已经改掉的那几条仍然能撤。plan() 轮到这一步时才调用。
  // step: 同一种小改动接连来 (方向键一下一下挪、连着点加号), 合成一步, 撤销时一次退回最早的样子
  const run = (label, plan, step = '') => inLine(async () => {
    const jobs = []
    let result = true
    try {
      for (const job of plan()) {
        const did = await job()
        jobs.push(did)
        if (did.made) result = did.made
      }
    } catch (e) {
      fail('没存上', e)
      result = false
    }
    if (jobs.length) {
      const was = last(), now = Date.now()
      if (step && was?.step === step && now - was.at < MERGE_MS) {
        for (const job of jobs) {
          const same = was.jobs.find((j) => j.who && j.who === job.who)
          if (same) same.redo = job.redo; else was.jobs.push(job)
        }
        Object.assign(was, { done: was.jobs.length, at: now })
      } else past.value = [...past.value, { label, jobs, done: jobs.length, step, at: now }].slice(-MAX_STEPS)
      future.value = []
    }
    await reload()
    return result
  })

  // 没摆过的家具由程序排。用户亲手摆了一件之后, 别的不该跟着换地方 —— 把所有房间、以及同一处
  // 其他家具眼下的位置一起存下来, 算作同一步。
  function pins(ids, ...parents) {
    const here = new Set(parents.map((p) => p ?? null))
    return arrangeUpdates(locations.value)
      .filter((u) => !ids.includes(u.id) && (isRoomy(raw(u.id)) || here.has(raw(u.id).parent_id ?? null)))
      .map((u) => patching(u.id, { geometry: u.geometry }))
  }

  // patch 要照着眼下的样子算的 (例如再转 90 度), 传一个函数进来
  function update(id, patch, step = '') {
    return run(`修改「${nameOf(id)}」`, () => {
      const loc = raw(id), was = loc.geometry || {}, next = typeof patch === 'function' ? patch() : patch, g = next.geometry
      const parent = next.parent_id === undefined ? loc.parent_id : next.parent_id
      const placed = Number.isFinite(g?.x) && (parent !== loc.parent_id || ['x', 'z', 'w', 'd', 'rot'].some((k) => g[k] !== was[k]))
      return [patching(id, next), ...(placed ? pins([id], loc.parent_id, parent) : [])]
    }, step && `${step}:${id}`)
  }

  // 一下子改好几条, 算一步: 拖完一件连同搁在它上面的, 改柜子的分层连同换了层的盒子。第一条是主角
  function several(verb, changes, step = '') {
    const ids = changes.map((c) => c.id)
    const placed = ({ id, parent_id: to, geometry: g }) => {
      const loc = raw(id), was = loc.geometry || {}
      return Number.isFinite(g?.x) && ((to !== undefined && to !== loc.parent_id) || ['x', 'y', 'z', 'w', 'h', 'd', 'rot'].some((k) => g[k] !== was[k]))
    }
    return run(`${verb}「${nameOf(ids[0])}」`, () => [
      ...changes.map(({ id, ...patch }) => patching(id, patch)),
      ...(changes.some(placed) ? pins(ids, ...changes.flatMap((c) => [raw(c.id).parent_id, c.parent_id === undefined ? raw(c.id).parent_id : c.parent_id])) : []),
    ], step && `${step}:${ids[0]}`)
  }
  const arrange = (changes, step) => several('摆放', changes, step), change = (changes, step) => several('修改', changes, step)

  const create = (payload) =>
    run(`新建「${payload.name}」`, () => [creating(payload), ...(Number.isFinite(payload.geometry?.x) ? pins([], payload.parent_id) : [])])

  // 只问个名字, 类型和摆放都先替用户定好: 家里头是房间, 房间里头是收纳, 位置自动找。
  async function addUnder(parent) {
    const name = prompt(parent ? `在「${parent.name}」里新建一个位置，叫什么？` : '新建一个房间，叫什么？')?.trim()
    if (!name) return false
    return create({ name, parent_id: parent?.id ?? null, kind: !parent || parent.kind === 'home' ? 'room' : 'box' })
  }

  const batch = (label, updates) => run(label, () => updates.map((u) => patching(u.id, u.patch)))

  // 提示条上的"撤销"只管它说的那一步。后面又改过别的, 就不能越过去撤。
  function undoable(text) {
    const mine = last()
    notify(text, { action: { label: '撤销', run: () => (last() === mine ? undo() : notify('后面又改过别的，用上面的撤销按钮一步步退回')) } })
  }

  async function remove(id) {
    const name = nameOf(id)
    const kids = locations.value.filter((l) => l.parent_id === id).map((l) => l.id)
    const inside = items.value.filter((i) => i.location_id === id).map((i) => i.id)
    const notes = [kids.length && `里面的 ${kids.length} 个下级位置会提到上一级`, inside.length && `直接放在这里的 ${inside.length} 件物品会变成“未指定位置”`]
    if ((kids.length || inside.length) && !confirm(`删除「${name}」？\n${notes.filter(Boolean).join('\n')}`)) return false
    const ok = await run(`删除「${name}」`, () => [removing(raw(id), kids, inside)])
    if (ok) undoable(`已删除「${name}」`)
    return ok
  }

  // 把房间里的家具都交还给程序摆: 去掉位置和朝向, 尺寸、颜色和柜子里面的分层都留着。
  async function rearrange(ids) {
    const rooms = new Set(locations.value.filter((l) => l.kind === 'room').map((l) => l.id))
    const mine = locations.value.filter((l) => ids.includes(l.id) && rooms.has(l.parent_id) && Number.isFinite(l.geometry?.x))
    if (!mine.length) return notify('这里的家具本来就是自动摆的')
    const ok = await batch('重新摆放家具', mine.map((l) => {
      const { x, z, rot, faced, ...keep } = l.geometry
      return { id: l.id, patch: { geometry: keep } }
    }))
    if (ok) undoable('家具已经重新摆好')
  }

  // 撤销和重做是一回事, 只是方向相反。做完一件记一件, 断了再按就接着做
  const travel = (back) => inLine(async () => {
    const from = back ? past : future, to = back ? future : past, step = from.value[from.value.length - 1], word = back ? '撤销' : '重做'
    if (!step) return
    const left = () => (back ? step.done > 0 : step.done < step.jobs.length)
    let did = false, missing = null
    try {
      while (left()) {
        const job = step.jobs[back ? step.done - 1 : step.done]
        try { await (back ? job.undo() : job.redo()); did = true } catch (e) {
          if (!/^404/.test(e.message)) throw e         // 网络问题留着再试; 东西已经不在了的跳过
          missing = e
        }
        step.done += back ? -1 : 1
      }
      if (did) notify(`已${word}：${step.label}`); else fail(`${word}失败`, missing)
    } catch (e) { fail(`${word}失败`, e) }
    if (!left()) {
      from.value = from.value.filter((s) => s !== step)
      if (did) { step.step = ''; to.value = [...to.value, step] }       // 退回来过的那一步不再和后面的合并
    }
    await reload()
  })
  const undo = () => travel(true), redo = () => travel(false)

  return {
    update, arrange, change, create, addUnder, batch, remove, rearrange, undo, redo, undoable,
    undoLabel: computed(() => last()?.label || ''), redoLabel: computed(() => future.value[future.value.length - 1]?.label || ''),
  }
}
