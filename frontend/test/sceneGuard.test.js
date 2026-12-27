// 画 3D 把整个页面拖垮以后, 下次打开要认得出来, 降一档。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createGuard } from '../src/composables/sceneGuard.js'

const KEY = 'storage.scene3d.opening'
const wait = (ms) => new Promise((r) => { setTimeout(r, ms) })

// 一台设备: 本机存的东西一直在, 页面可以一次次重开
function device() {
  const kept = new Map()
  const store = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k) }
  return {
    store, mark: () => kept.get(KEY) ?? null,
    page(opts) {
      const on = {}, hear = (name, fn) => { on[name] = fn }
      const win = { addEventListener: hear, document: { hidden: false, addEventListener: hear } }
      const guard = createGuard(store, { win, calm: 20, ...opts })
      return { ...guard, hide(v) { win.document.hidden = v; on.visibilitychange?.() }, leave() { on.pagehide?.() } }
    },
  }
}

test('画到一半页面没了: 下次打开知道栽在哪一档, 只认一次', () => {
  for (const level of ['full', 'lite']) {
    const d = device()
    assert.equal(d.page().fell, null)
    d.page().start(level)
    assert.equal(d.page().fell, level)
    assert.equal(d.page().fell, null)
  }
})

test('停在哪一步也记着', () => {
  const d = device(), s = d.page().start('lite')
  s.at('建画面'); s.at('搭屋子')
  const next = d.page()
  assert.deepEqual([next.fell, next.where], ['lite', '搭屋子'])
  d.store.setItem(KEY, 'full')             // 上一版记的没有步骤
  const old = d.page()
  assert.deepEqual([old.fell, old.where], ['full', ''])
})

test('等了很久连第一张图都没见着, 自己刷新的也算栽了; 见着了就不算', async () => {
  const d = device(), p = d.page({ stuck: 20 })
  const s = p.start('lite')
  s.at('等第一张图')
  p.leave()
  assert.equal(d.mark(), null)             // 才一会儿, 不算
  await wait(40)
  p.leave()
  assert.equal(d.mark(), 'lite|等第一张图')
  s.drawn()
  p.leave()
  assert.equal(d.mark(), null)
})

test('稳稳画了几秒就算撑住了, 只报一次', async () => {
  const d = device()
  let calm = 0, spent = null
  const s = d.page().start('lite', (t) => { calm++; spent = t })
  s.drawn(); s.settled(); s.settled()
  assert.equal(d.mark(), 'lite|画出来以后')           // 刚画完还不算
  await wait(40)
  assert.ok(spent.first > 0 && spent.done >= spent.first && spent.done < 20)           // 各花了多久, 不算后面等的那几秒
  s.settled()
  await wait(40)
  assert.equal(calm, 1)
  assert.equal(d.mark(), null)
})

test('还没撑够就关掉画面: 不算栽了, 也不算撑住了', async () => {
  const d = device()
  let calm = 0
  const s = d.page().start('full', () => { calm++ })
  s.settled(); s.stop()
  await wait(40)
  assert.equal(calm, 0)
  assert.equal(d.mark(), null)
  s.settled()                              // 迟到的通知不管用
  await wait(40)
  assert.equal(calm, 0)
})

test('切到别的应用时被收走、自己关掉或刷新: 都不算', () => {
  const d = device(), p = d.page()
  p.start('full')
  p.hide(true)
  assert.equal(d.mark(), null)
  p.hide(false)                            // 回来还在画, 接着看着
  assert.equal(d.mark(), 'full|')
  p.leave()
  assert.equal(d.page().fell, null)
})

test('两个画面一起开: 关掉一个不会把另一个的账也擦了', () => {
  const d = device(), p = d.page()
  const a = p.start('full'), b = p.start('lite')
  assert.equal(d.mark(), 'full|')
  a.stop()
  assert.equal(d.mark(), 'lite|')
  b.stop()
  assert.equal(d.mark(), null)
})

test('电脑上不记账; 隐私模式存不了东西也照常能用', async () => {
  const d = device()
  d.store.setItem(KEY, 'full')
  const p = d.page({ on: false })
  assert.equal(p.fell, null)
  p.start('full')
  assert.equal(d.mark(), null)

  const no = () => { throw new Error('SecurityError') }
  for (const store of [null, { getItem: no, setItem: no, removeItem: no }]) {
    const g = createGuard(store, { win: {}, calm: 5 })
    assert.equal(g.fell, null)
    let calm = 0
    g.start('lite', () => { calm++ }).settled()
    await wait(15)
    assert.equal(calm, 1)
  }
})
