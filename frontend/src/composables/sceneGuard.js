// 防止 3D 画面把整个页面拖垮以后, 一打开又垮、怎么都进不来。
//
// 内存不够的时候系统会直接收走整个页面, 页面自己来不及说一声; 浏览器随后自动重开, 又去画 3D, 又被收走。
// 办法是开画之前先在本机记一笔 (哪一档、走到了哪一步), 稳稳画了几秒再擦掉。下次打开时要是还在, 就知道上次栽在
// 这儿了, 降一档: 完整画质 → 省电画质 → 先不自己打开, 等人来点。
const KEY = 'storage.scene3d.opening'
const CALM_MS = 4000
const STUCK_MS = 8000            // 等了这么久还没见着第一张图, 自己关掉、刷新也算栽了

export function createGuard(store, { on = true, win = globalThis, calm = CALM_MS, stuck = STUCK_MS } = {}) {
  const put = (v) => { try { if (v) store.setItem(KEY, v); else store.removeItem(KEY) } catch {} }
  const now = () => performance.now()
  let last = null
  try { last = store.getItem(KEY) } catch {}
  put(null)
  const [level, where = ''] = on && /^(full|lite)\b/.test(last) ? last.split('|') : [null]

  // 正在开画的 (语音页和空间页各有一个画面)。切到别的应用时被收走是常事, 自己关掉、刷新的也不算, 先把账擦了
  const open = new Set()
  function note(leaving) {
    const list = [...open]
    const o = leaving || win.document?.hidden ? list.find((x) => !x.first && now() - x.since > stuck) : list.find((x) => x.level === 'full') || list[0]
    put(o && `${o.level}|${o.where}`)
  }
  if (on) {
    win.document?.addEventListener('visibilitychange', () => note())
    win.addEventListener?.('pagehide', () => note(true))
  }

  return {
    fell: level, where,          // 上次栽在哪一档 ('full' | 'lite' | null)、哪一步
    // 准备开画了。每走一步调 at(); 第一张图出来调 drawn(); 画完第一轮调 settled(), 再过几秒没事就算撑住了; 不画了调 stop()
    start(level, onCalm) {
      const me = { level, where: '', since: now(), first: 0 }, spent = () => Math.round(now() - me.since) || 1
      let timer = 0
      const stop = () => { clearTimeout(timer); if (open.delete(me)) note() }
      const at = (where) => { me.where = where; if (open.has(me)) note() }
      if (on) { open.add(me); note() }
      return {
        stop, at,
        drawn() { me.first ||= spent(); at('画出来以后') },
        settled() { const done = spent(); if (open.has(me)) timer ||= setTimeout(() => { stop(); onCalm?.({ first: me.first, done }) }, calm) },
      }
    },
  }
}
