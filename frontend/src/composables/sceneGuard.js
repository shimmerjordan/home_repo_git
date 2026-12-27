// 防止 3D 画面把整个页面拖垮以后, 一打开又垮、怎么都进不来。
//
// 显存不够的时候系统会直接收走整个页面, 页面自己来不及说一声; 浏览器随后自动重开, 又去画 3D, 又被收走。
// 办法是开画之前先在本机记一笔, 稳稳画了几秒再擦掉。下次打开时要是还在, 就知道上次栽在这儿了, 降一档:
// 完整画质 → 省电画质 → 先不自己打开, 等人来点。
const KEY = 'storage.scene3d.opening'
const CALM_MS = 4000

export function createGuard(store, { on = true, win = globalThis, calm = CALM_MS } = {}) {
  const put = (v) => { try { if (v) store.setItem(KEY, v); else store.removeItem(KEY) } catch {} }
  let last = null
  try { last = store.getItem(KEY) } catch {}
  put(null)

  // 正在开画的 (语音页和空间页各有一个画面)。切到别的应用时被收走是常事, 自己关掉、刷新的也不算, 先把账擦了
  const open = new Map()
  const note = () => put(!open.size || win.document?.hidden ? null : [...open.values()].includes('full') ? 'full' : 'lite')
  if (on) {
    win.document?.addEventListener('visibilitychange', note)
    win.addEventListener?.('pagehide', () => put(null))
  }

  return {
    // 上次栽在哪一档: 'full' | 'lite' | null
    fell: on && (last === 'full' || last === 'lite') ? last : null,
    // 准备开画了。画完第一轮调 settled(), 再过几秒没事就算撑住了; 不画了调 stop()
    start(level, onCalm) {
      const me = {}
      let timer = 0
      if (on) { open.set(me, level); note() }
      const stop = () => { clearTimeout(timer); if (open.delete(me)) note() }
      return { stop, settled() { if (open.has(me)) timer ||= setTimeout(() => { stop(); onCalm?.() }, calm) } }
    },
  }
}
