// 省电画质: 一点都不用显卡 (WebGL), 另开一个线程用 CPU 把画面算出来, 页面这边只管把算好的图贴上去。
//
// 旧 iPad (第 6 代, 2 GB 内存, 停在 iPadOS 17) 一碰 WebGL 就整页没反应, 显存省到四分之一也一样: 网页和显卡之间
// 的每一问都要等对面答完, 对面卡住, 页面就跟着卡住, 自己连停下来的机会都没有。算图的线程就不会: 它再慢, 按钮
// 照样点得动; 真不回话了, 关掉它就是。
//
// 场景、镜头、点选、标签都和完整画质共用, 这里只把三样换掉: 材质 (只剩名字)、送什么给线程、怎么贴图。
// 图算好要几十毫秒, 贴出来的总是片刻之前的样子: seen 就是那一刻的镜头, 标签照它来摆才不会跟画面错开。
import * as THREE from 'three'
import { BACKDROP, LIGHT } from './light.js'
import { smallTextures } from './materials.js'
import { MATERIALS } from './raster.js'

const PATIENCE = 20              // 等了这么多秒一张都没交回来, 就当线程已经不在了
const PIXELS = 560000            // 一遍最多算这么多像素。停下来以后四遍拼一张大的; 普通屏幕不用拼, 一遍可以多算些

const tint = (css, k) => new THREE.Color(css).multiplyScalar(k).toArray()
const plus = (a, b) => a.map((v, i) => v + b[i])
// 光照和完整画质用同一份预算。天光在镜头动着的时候来不及一个个方向去查, 按朝向估一个平均:
// 朝上的面照得到大半, 竖着的一半多, 朝下的只剩一点。
export const lighting = () => ({
  dir: LIGHT.sunDir.toArray(), size: LIGHT.sunSize, low: LIGHT.low, cone: 0.25, back: tint(BACKDROP, 1),
  sun: tint(LIGHT.sunColor, LIGHT.sun / LIGHT.sunDir.y), sky: tint(LIGHT.skyColor, LIGHT.sky * (1 + LIGHT.low)),
  fillUp: tint('#f4f3f0', LIGHT.fill), fillDown: tint('#d3c2ab', LIGHT.fill),
  up: plus(tint(LIGHT.skyColor, LIGHT.sky * 0.8), tint('#f4f3f0', LIGHT.fill)), down: plus(tint(LIGHT.skyColor, LIGHT.sky * 0.35), tint('#d3c2ab', LIGHT.fill)),
})

export function createLitePipeline({ canvas, scene, camera, onLost, onChange, onShown }) {
  const g = canvas.getContext('2d', { alpha: false })
  const worker = new Worker(new URL('./lite.worker.js', import.meta.url), { type: 'module' })
  const send = (m, move) => worker.postMessage(m, move || [])
  send({ light: lighting() })

  const plain = Object.entries(MATERIALS).map(([name, { both, alpha }]) => [name, Object.assign(new THREE.MeshBasicMaterial({ side: both || alpha ? THREE.DoubleSide : THREE.FrontSide }), { name })])
  const materials = {
    ...Object.fromEntries(plain),
    groundUniforms: { uFade: { value: new THREE.Vector3() }, uBack: { value: new THREE.Color() } },
    setPrintTexture(t) { letters = t },
  }

  // ---------- 送过去 ----------
  // 每次交活都照着场景点一遍, 和上次一样就不送了: 不用到处记"哪里变过"。
  const known = new Map(), gone = [], list = [], marks = []
  let serial = 0, at = new Float32Array(0), bounds = null, regrow = false, letters = null, lettersAt = -1
  function shapeOf(geo, shapes) {
    let id = known.get(geo)
    if (id) return id
    known.set(geo, id = ++serial)
    const a = geo.attributes
    shapes.push({ id, pos: a.position.array, nor: a.normal.array, uv: a.uv.array, col: a.color.array, idx: geo.index.array })
    geo.addEventListener('dispose', function forget() { geo.removeEventListener('dispose', forget); known.delete(geo); gone.push(id) })
    return id
  }
  function gather(move = []) {
    const shapes = []
    let n = 0, moved = regrow, marked = false
    regrow = false
    scene.updateMatrixWorld()
    scene.traverseVisible((o) => {
      if (!o.isMesh) return
      const id = shapeOf(o.geometry, shapes), mat = o.material.name, cast = o.castShadow, mark = o.layers.mask >> 1 & 3, was = list[n], e = o.matrixWorld.elements
      if (!was || was[0] !== id || was[1] !== mat || was[2] !== cast) { list[n] = [id, mat, cast]; moved = true }
      if (marks[n] !== mark) { marks[n] = mark; marked = true }
      if (at.length < (n + 1) * 16) { const old = at; at = new Float32Array((n + 1) * 32); at.set(old) }
      for (let k = 0, i = n * 16; k < 16; k++, i++) { const v = Math.fround(e[k]); if (at[i] !== v) { at[i] = v; moved = true } }
      n++
    })
    if (list.length > n) { list.length = marks.length = n; moved = true }
    const out = { shapes, gone: gone.splice(0) }
    if (moved) {
      const copy = at.slice(0, n * 16)
      out.stock = { list, at: copy, sphere: bounds }
      move.push(copy.buffer)
    }
    if (moved || marked) out.marks = marks
    if (letters && letters.version !== lettersAt) {
      const c = letters.image
      lettersAt = letters.version
      const { data } = c.getContext('2d').getImageData(0, 0, c.width, c.height)
      out.textures = [{ name: 'print', width: c.width, height: c.height, data }]
      move.push(data.buffer)
    }
    return out
  }

  let closed = false
  for (const [name, url] of Object.entries(smallTextures)) {
    const img = new Image()
    img.onload = () => {
      if (closed) return
      const w = img.naturalWidth, h = img.naturalHeight
      const c = document.createElement('canvas'), k = (c.width = w, c.height = h, c.getContext('2d', { willReadFrequently: true }))
      k.drawImage(img, 0, 0)
      const { data } = k.getImageData(0, 0, w, h)
      c.width = c.height = 0
      send({ textures: [{ name, width: w, height: h, data }] }, [data.buffer])
      onChange()
    }
    img.src = url
  }

  // ---------- 交活、收图 ----------
  const seen = new THREE.PerspectiveCamera(), vp = new THREE.Matrix4()
  let size = null, exposure = 1
  let fresh = true, remark = false, still = false      // 有没有新东西要画; 是不是只换了描边; 停下来了没有
  let job = null, waiting = false, finished = false, silent = 0

  function hire(parcel, move) {
    const { w, h, tall } = size, full = Math.min(window.devicePixelRatio || 1, 2), grid = full > 1.2 ? 2 : 1
    const k = Math.min(full / grid, Math.sqrt((still && grid < 2 ? 2 : 1) * PIXELS / (w * h)))
    vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    job = { id: (job?.id || 0) + 1, still, w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)), tall, grid, gain: exposure, view: { vp: vp.elements, eye: camera.position.toArray(), pixel: 2 * Math.tan(camera.fov * Math.PI / 360) } }
    send({ ...parcel, job }, move)
    job.camera = camera.matrixWorldInverse.clone(); job.lens = camera.projectionMatrix.clone()
    waiting = !still; finished = fresh = remark = false
    silent = 0
  }
  worker.onmessage = ({ data: { id, px, w, h, last } }) => {
    silent = 0
    if (id === job.id) {
      waiting = false; finished = last
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
      g.putImageData(new ImageData(new Uint8ClampedArray(px), w, h), 0, 0)
      seen.matrixWorldInverse.copy(job.camera); seen.projectionMatrix.copy(job.lens)
      api.shown = true
      onShown()
    }
    send({ back: px }, [px])
  }
  function quit(why) { if (closed) return; api.dispose(); onLost(why) }
  worker.onerror = (e) => { e.preventDefault(); quit(`算图的线程出错了: ${e.message || '没起来'}`) }
  // 一秒一秒地数, 不看钟: 锁屏、切到后台时两边都会被冻住, 那段时间不算它没回话
  const watch = setInterval(() => {
    silent = document.hidden || finished || !(waiting || still) ? 0 : silent + 1
    if (silent > PATIENCE) quit(`算图的线程 ${PATIENCE} 秒没回话`)
  }, 1000)

  const api = {
    materials, seen, shown: false,
    set exposure(v) { exposure = v },
    get done() { return finished && still && !fresh },
    compile: () => () => 0,

    setSize(w, h) { size = { w, h, tall: h }; fresh = true },
    setBounds({ center, radius }) { bounds = { center: center.toArray(), radius }; regrow = fresh = true },
    touch() { fresh = true },
    direct() { still = false; fresh = true },
    accumulate() { if (!still) still = fresh = true },
    drawMarks() { remark = true },
    // 手里那份动着的还没画完就先等等, 下一帧再交最新的; 停下来慢慢攒的那种随时可以打断
    composite(pulse, again) {
      if (waiting || !size || !(fresh || again || remark)) return
      const move = [], parcel = gather(move)
      if (fresh || again || parcel.stock || parcel.textures) hire(parcel, move)
      else { remark = false; if (parcel.marks) send(parcel, move) }
    },

    dispose() {
      if (closed) return
      closed = true
      clearInterval(watch)
      worker.terminate()
      for (const [, m] of plain) m.dispose()
    },
  }
  return api
}
