// 省电画质算图的线程: 什么时候交图、交几张、什么时候不用重画。
import assert from 'node:assert/strict'
import test from 'node:test'
import * as THREE from 'three'

// 假装在浏览器的线程里
const inbox = []
let ring = null, dead = false
globalThis.self = { postMessage: (m) => { inbox.push(m); ring?.() } }
const later = globalThis.setTimeout
globalThis.setTimeout = (...a) => (dead ? 0 : later(...a))          // 等不到了就别让它一直转下去, 不然测试停不下来
await import('../src/scene3d/lite.worker.js')
const send = (data) => globalThis.self.onmessage({ data })
// 收图, 直到 enough(收到的) 为真; 之后再等一会儿, 看还有没有多交的
async function until(enough, extra = 0) {
  const got = []
  const take = () => { while (inbox.length) got.push(inbox.shift()) }
  const timer = setTimeout(() => { dead = true; ring?.() }, 5000)
  while (take(), !enough(got)) { assert.ok(!dead, '等了 5 秒还没等到'); await new Promise((r) => { ring = r }) }
  clearTimeout(timer)
  ring = null
  if (extra) { await new Promise((r) => { setTimeout(r, extra) }); take() }
  return got
}

const geo = (g) => ({ pos: g.attributes.position.array, nor: g.attributes.normal.array, uv: g.attributes.uv.array, col: new Float32Array(g.attributes.position.count * 4).fill(1), idx: g.index.array })
const camera = new THREE.PerspectiveCamera(40, 4 / 3, 0.05, 100)
camera.position.set(0, 4, 5); camera.lookAt(0, 0, 0); camera.updateMatrixWorld()
const view = { vp: new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements, eye: camera.position.toArray(), pixel: 0.73 }
const places = (...m) => Float32Array.from(m.flatMap((v) => new THREE.Matrix4().makeTranslation(...v).toArray()))
const stock = (x) => ({ list: [[1, 'tile', false], [2, 'matte', true]], at: places([0, 0, 0], [x, 0.5, 0]), sphere: { center: [0, 0, 0], radius: 4 } })
let id = 0
const job = (still, more) => ({ id: ++id, still, w: 60, h: 45, tall: 45, grid: 2, gain: 1, view, ...more })
const pixels = (m) => new Uint32Array(m.px)
const differ = (a, b) => pixels(a).reduce((n, v, i) => n + (v !== pixels(b)[i]), 0)
const orange = (m) => pixels(m).reduce((n, p) => n + ((p & 255) > 200 && (p >>> 16 & 255) < 90), 0)

send({
  light: { dir: [0, 0.8, 0.6], size: 0.045, low: 1.7, cone: 0.25, back: [0.5, 0.5, 0.5], sun: [0.6, 0.6, 0.6], sky: [1, 1, 1], fillUp: [0.2, 0.2, 0.2], fillDown: [0.2, 0.2, 0.2], up: [0.5, 0.5, 0.5], down: [0.3, 0.3, 0.3] },
  shapes: [{ id: 1, ...geo(new THREE.PlaneGeometry(8, 8).rotateX(-Math.PI / 2)) }, { id: 2, ...geo(new THREE.BoxGeometry(1, 1, 1)) }],
})

test('镜头在动: 画一遍, 交一张', async () => {
  send({ stock: stock(0), marks: [0, 0], job: job(false) })
  const got = await until((g) => g.length, 40)
  assert.equal(got.length, 1)
  const [m] = got
  assert.deepEqual([m.id, m.w, m.h, m.moving, m.last], [id, 60, 45, true, false])
  assert.equal(pixels(m).length, 60 * 45)
  send({ back: m.px })
})

test('停下来: 先交一张去了锯齿的, 再慢慢换成攒好的, 交完就歇着', async () => {
  send({ job: job(true) })
  const got = await until((g) => g.at(-1)?.last, 40)
  assert.equal(got.length, 6)
  assert.ok(got.every((m) => m.id === id && m.w === 120 && m.h === 90 && !m.moving))
  assert.deepEqual(got.map((m) => m.last), [false, false, false, false, false, true])
  // 换一张只差一点点 (平均不到 2 / 255), 看不出跳
  const step = got.slice(1).map((m, k) => pixels(m).reduce((n, p, i) => n + Math.abs((p & 255) - (pixels(got[k])[i] & 255)), 0) / (m.w * m.h))
  assert.ok(step.every((v) => v > 0 && v < 2), step.map((v) => v.toFixed(2)).join())
  // 影子的硬边到最后全化开了
  const [a, b] = [got[0], got.at(-1)].map(pixels), most = a.reduce((n, p, i) => Math.max(n, Math.abs((p & 255) - (b[i] & 255))), 0)
  assert.ok(most > 30, most)
})

test('只换了描边: 拿最近那张重描一遍就行, 不从头再攒; 取消了就和原来一样', async () => {
  send({ job: job(true) })
  const plain = (await until((g) => g.at(-1)?.last)).at(-1)
  assert.equal(orange(plain), 0)
  send({ marks: [0, 1] })
  const [lit, ...rest] = await until((g) => g.length, 40)
  assert.equal(rest.length, 0)
  assert.ok(lit.last && lit.id === id && orange(lit) > 30)
  send({ marks: [0, 0] })
  const [off] = await until((g) => g.length)
  assert.equal(differ(off, plain), 0)
})

test('攒到一半来了新的活: 手里的扔下', async () => {
  send({ job: job(true) })
  await until((g) => g.length)
  const old = id
  send({ stock: stock(1.5), marks: [0, 0], job: job(false) })
  const got = await until((g) => g.some((m) => m.id === id), 40)
  assert.ok(got.filter((m) => m.id === old).length <= 1)
  assert.deepEqual([got.at(-1).id, got.at(-1).moving], [id, true])
})

test('普通分辨率的屏幕也攒得够', async () => {
  send({ job: job(true, { grid: 1 }) })
  const got = await until((g) => g.at(-1)?.last)
  assert.equal(got.length, 6)
  assert.ok(got.every((m) => m.w === 60 && m.h === 45))
})
