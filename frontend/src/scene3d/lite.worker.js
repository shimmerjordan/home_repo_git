// 省电画质算图的线程。只管算, 不碰页面: 它忙成什么样, 页面都照样点得动。
//
// 页面交来一份活 { id, view, gain, w, h, tall, grid, still }, 算好一张交回去一张:
//   镜头在动 (still = false)  画一遍就交差。太慢就自己把分辨率降一点
//   停下来了 (still = true)   先错开着画几遍, 锯齿没了交一张; 再一份光一份光地攒, 影子慢慢变软
// 每画一遍都歇一下, 看有没有新的活, 有就扔下手里的。只是换了件东西描边的话不算新的活, 拿最近那张重描一遍就行。
import { blend, createRaster, develop, pile } from './raster.js'

const SLOW = 85, FAST = 45, COARSE = 0.5     // 一遍超过、不到多少毫秒, 就把分辨率调低、调高一点; 最低到几成
const SHADOW_MS = 200                        // 动着的时候, 影子最多这么久重画一次
const LIGHTS = 16                            // 停下来以后攒几份光
const HANDOVER = { 5: 0.2, 7: 0.4, 9: 0.6, 12: 0.8, 16: 1 }      // 攒到第几份时交一张, 新的光掺几成进去

const shapes = new Map()
let raster = null, stock = null, marks = null                    // stock、marks: 新送来的零件表和描边, 开画前再用上
let job = null, turn = 0, rung = false, scale = 1, shadowAt = -Infinity
let planes = [], first = null, best = null, spare = []           // 各格攒的光; 只去了锯齿的那张、攒过光的那张
let latest = null                                                // 最近交出去的那张停着的图, 没描边的

const halton = (i, b) => { let f = 1, r = 0; for (i += 1; i > 0; i = Math.floor(i / b)) { f /= b; r += f * (i % b) } return r }

self.onmessage = ({ data: m }) => {
  if (m.light) raster = createRaster(m.light)
  for (const s of m.shapes || []) shapes.set(s.id, s)
  for (const id of m.gone || []) shapes.delete(id)
  for (const t of m.textures || []) raster.setTexture(t.name, t)
  if (m.back) spare.push(m.back)
  if (m.stock) stock = m.stock
  if (m.marks) marks = m.marks
  if (m.job) { job = m.job; job.live = true; turn = 0; latest = null }
  if (!rung && (job?.live || marks)) ring()
}
// 歇一下用 setTimeout, 别换成 MessageChannel: 它在 WebKit 里哪怕两头都在这个线程, 也要从页面那边绕一圈,
// 页面忙 40 毫秒, 这边就跟着干等 35 毫秒 (17.4 里量的)。
function ring() { rung = true; setTimeout(toll) }
function toll() { rung = false; work(); if (job?.live) ring() }

function work() {
  if (stock) {
    const { list, at, sphere } = stock
    raster.setParts(list.map(([id, mat, cast], i) => ({ geo: shapes.get(id), m: at.subarray(i * 16, i * 16 + 16), mat, cast })), sphere)
    stock = null
  }
  if (marks) {
    raster.setMarks(marks)
    marks = null
    if (latest) hand(...latest)
  }
  if (job?.live) { if (job.still) settle(); else glance() }
}

function glance() {
  const { view, gain } = job, w = Math.round(job.w * scale), h = Math.round(job.h * scale), start = performance.now(), rush = start - shadowAt < SHADOW_MS
  if (!rush) shadowAt = start
  raster.quick(view, w, h, 0, 0, h, rush)
  const out = paper(w * h)
  for (let y = 0; y < h; y++) develop(raster.pixels, y * w, w, gain, out, y * w, 1)
  post(out, w, h)
  job.live = false
  const ms = performance.now() - start
  if (ms > SLOW) scale = Math.max(COARSE, scale * 0.8)
  else if (ms < FAST) scale = Math.min(1, scale * 1.15)
}

// 一张大图由 grid × grid 遍拼成, 每遍只算其中一格。分辨率低的屏幕只有一格, 光就多攒几份
function settle() {
  const { view, gain, w, h, grid } = job, cells = grid * grid, W = w * grid, H = h * grid, n = w * h, more = grid > 1 ? 1 : 2
  const early = Math.max(cells, 4), light = Math.floor((turn - early) / cells), k = turn - early - light * cells
  if (turn === 0 || turn === early) {
    if (planes.length !== cells || planes[0].length !== n * 3) {
      planes = Array.from({ length: cells }, () => new Float32Array(n * 3)); first = new Uint32Array(W * H); best = new Uint32Array(W * H)
    } else for (const p of planes) p.fill(0)
  }
  const cell = turn < early ? turn % cells : k, round = turn < early ? Math.floor(turn / cells) : light
  const x = cell % grid, y = (cell / grid | 0) ^ (x & 1 && grid > 1 ? 1 : 0)      // 先画对角的两格
  const dx = 0.5 - (x + halton(round, 2)) / grid, dy = 0.5 - (y + halton(round, 3)) / grid
  if (turn < early) raster.quick(view, w, h, dx, dy, H)
  else { if (!k) raster.relight(light); raster.refine(view, w, h, turn, dx, dy, H) }
  for (let r = 0; r < h; r++) pile(planes[y * grid + x], raster.pixels, r * w, w)
  turn++
  if (turn === early) { print(first, w, h, grid, gain * cells / early); hand(first, W, H) }
  if (turn < early || (turn - early) % cells) return
  const done = (turn - early) / cells, share = HANDOVER[done / more], last = done === LIGHTS * more
  if (share) {
    print(best, w, h, grid, gain / done)
    if (share < 1) for (let y = 0; y < H; y++) blend(best, first, y * W, W, Math.round(256 * (1 - share)))
    if (last) job.live = false
    hand(best, W, H, last)
  }
}
function print(out, w, h, grid, gain) {
  planes.forEach((p, i) => { for (let y = 0; y < h; y++) develop(p, y * w, w, gain, out, (y * grid + (i / grid | 0)) * w * grid + i % grid, grid) })
}

// 交出去的画纸, 页面贴完会还回来接着用
function paper(n) {
  spare = spare.filter((b) => b.byteLength === n * 4)
  return new Uint32Array(spare.pop() || new ArrayBuffer(n * 4))
}
function hand(px, w, h, last = false) {
  latest = [px, w, h, last]
  const out = paper(px.length)
  out.set(px)
  post(out, w, h, last)
}
function post(out, w, h, last = false) {
  raster.outline(job.view, w, h, out, 1.6 * h / job.tall)
  self.postMessage({ id: job.id, px: out.buffer, w, h, moving: !job.still, last }, [out.buffer])
}
