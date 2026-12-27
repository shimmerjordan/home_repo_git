// 省电画质是自己在 CPU 上画的: 远近、遮挡、影子、描边都没有显卡兜底, 在这里看着。
import assert from 'node:assert/strict'
import test from 'node:test'
import * as THREE from 'three'
import { createRaster, develop } from '../src/scene3d/raster.js'

const BACK = [0.5, 0.25, 0.125]
const LIGHT = { dir: [0, 0.8, 0.6], size: 0.045, low: 1.7, cone: 0.25, back: BACK, sun: [0.6, 0.6, 0.6], sky: [1, 1, 1], fillUp: [0.2, 0.2, 0.2], fillDown: [0.2, 0.2, 0.2], up: [0.5, 0.5, 0.5], down: [0.3, 0.3, 0.3] }
const HOME = { center: [0, 0, 0], radius: 5 }
const W = 80, H = 60

const shape = (g, rgb = [1, 1, 1]) => {
  const { position, normal, uv } = g.attributes
  return { pos: position.array, nor: normal.array, uv: uv.array, col: Float32Array.from({ length: position.count * 4 }, (_, i) => (i % 4 === 3 ? 1 : rgb[i % 4])), idx: g.index.array }
}
const at = (x = 0, y = 0, z = 0) => new THREE.Matrix4().makeTranslation(x, y, z).toArray()
const part = (geo, m = at(), mat = 'matte', cast = true) => ({ geo, m, mat, cast })
const box = (w, h, d, rgb) => shape(new THREE.BoxGeometry(w, h, d), rgb)
const floor = (size, rgb) => shape(new THREE.PlaneGeometry(size, size).rotateX(-Math.PI / 2), rgb)
function look(from, to = [0, 0, 0]) {
  const c = new THREE.PerspectiveCamera(40, W / H, 0.05, 100)
  c.position.set(...from); c.lookAt(...to); c.updateMatrixWorld()
  return { vp: new THREE.Matrix4().multiplyMatrices(c.projectionMatrix, c.matrixWorldInverse).elements, eye: from, pixel: 2 * Math.tan(20 * Math.PI / 180) }
}
function setup(...parts) { const r = createRaster(LIGHT); r.setParts(parts, HOME); return r }
const dot = (r, x, y) => [...r.pixels.subarray((y * W + x) * 3, (y * W + x) * 3 + 3)]
const bare = (r) => { let n = 0; for (let i = 0; i < W * H; i++) if (BACK.every((v, k) => r.pixels[i * 3 + k] === v)) n++; return n }
const near = (a, b, d) => assert.ok(Math.abs(a - b) < d, `${a} ≠ ${b}`)
const RED = [1, 0, 0], GREEN = [0, 1, 0]
const hue = ([r, g, b]) => (r > g && r > b ? '红' : g > r && g > b ? '绿' : '别的')

test('近的挡住远的, 跟谁先谁后没关系; 背面不画', () => {
  const a = part(box(1, 1, 1, RED), at(0, 0, 1)), b = part(box(3, 3, 1, GREEN), at(0, 0, -1))
  for (const list of [[a, b], [b, a]]) {
    const r = setup(...list)
    r.quick(look([0, 0, 6]), W, H)
    assert.equal(hue(dot(r, 40, 30)), '红')
    assert.equal(hue(dot(r, 40, 12)), '绿')
    assert.deepEqual(dot(r, 2, 2), BACK)
  }
  const inside = setup(b)
  inside.quick(look([0, 0, -1]), W, H)                  // 站在盒子里往外看
  assert.equal(bare(inside), W * H)
})

test('拼起来的面没有缝, 也盖不出边', () => {
  const r = setup(part(shape(new THREE.PlaneGeometry(20, 20, 70, 60))))
  for (const from of [[0.3, 0.2, 4], [2, -1.5, 3]]) for (const [dx, dy] of [[0, 0], [0.31, -0.27]]) {
    r.quick(look(from), W, H, dx, dy)
    assert.equal(bare(r), 0)
  }
})

test('地面一直铺到脚下和身后: 在镜头那儿剪开, 不会缺一块、也不会糊满', () => {
  const r = setup(part(floor(60), at(), 'tile', false))
  r.quick(look([0, 1.5, 0], [0, 1.5, -5]), W, H)
  for (let x = 0; x < W; x++) {
    assert.deepEqual(dot(r, x, 25), BACK)
    for (const y of [36, 45, 59]) assert.ok(dot(r, x, y).every((v) => Number.isFinite(v) && v > 0.3) && dot(r, x, y)[2] !== BACK[2], `${x},${y}`)
  }
})

test('太阳照得到的地方是匀的, 挡住的地方暗', () => {
  const r = setup(part(floor(12), at(), 'tile', false), part(box(1, 1, 1, RED), at(0, 1.5, 0)))
  const view = look([0, 12, 0.01])
  r.quick(view, W, H)
  const open = dot(r, 10, 30), dark = dot(r, 40, 24)      // 太阳从 +z 那边斜着来, 影子落在盒子后面 (画面上方)
  near(open[1], 0.8 * 0.6 + 0.5, 0.01)
  near(dark[1], 0.5, 0.01)
  for (const [x, y] of [[10, 5], [70, 55], [40, 55]]) near(dot(r, x, y)[1], open[1], 0.01)
})

test('平整的墙斜着受光, 上面没有麻点', () => {
  const r = setup(part(shape(new THREE.BoxGeometry(6, 6, 0.1).rotateY(1.35)))), view = look([5, 0, 1.1])
  for (let i = 0; i < 24; i++) {
    r.relight(i)
    r.refine(view, W, H, i)
    const c = dot(r, 40, 30)[0]
    for (let y = 22; y < 38; y++) for (let x = 30; x < 50; x++) near(dot(r, x, y)[0], c, 0.02)
  }
})

test('攒出来的和动着的时候差不多亮, 停下来不会一跳', () => {
  const r = setup(part(floor(12), at(), 'tile', false)), view = look([0, 9, 4]), n = 32
  r.quick(view, W, H)
  const live = dot(r, 40, 30)[1]
  let sum = 0
  for (let i = 0; i < n; i++) { r.relight(i); r.refine(view, W, H, i); sum += dot(r, 40, 30)[1] }
  // 天光: 每个方向贡献 cosθ, 强度在 lite.js 里按平均 cosθ 归一。这里的 sky = 1, 平均下来 1 / (1 + low)
  near(sum / n, 0.8 * 0.6 + 0.2 + 1 / (1 + LIGHT.low), 0.04)
  near(live, 0.98, 0.01)
})

test('只挪了一件: 画出来和从头搭一遍一样; 影子可以晚一点跟上', () => {
  const ground = floor(12), cube = box(1, 1, 1, RED), view = look([0, 9, 5])
  const before = [part(ground, at(), 'tile', false), part(cube, at(0, 1, 0))], after = [before[0], part(cube, at(1.5, 1, 1))]
  const want = setup(...after); want.quick(view, W, H)
  const r = setup(...before); r.quick(view, W, H)
  r.setParts(after, HOME)
  r.quick(view, W, H, 0, 0, H, true)
  assert.notDeepEqual(r.pixels, want.pixels)              // 影子还在老地方
  r.quick(view, W, H)
  assert.deepEqual(r.pixels, want.pixels)
  r.setParts([before[0]], HOME)                           // 拿走了
  r.quick(view, W, H)
  near(dot(r, 40, 30)[1], dot(r, 5, 55)[1], 0.01)
})

test('玻璃后面的看得见; 叶子两面都画', () => {
  const pane = shape(new THREE.PlaneGeometry(8, 8)), cube = part(box(1, 1, 1, RED))
  const r = setup(cube); r.quick(look([0, 0, 6]), W, H)
  const plain = dot(r, 40, 30)
  const g = setup(cube, part(pane, at(0, 0, 2), 'glass', false)); g.quick(look([0, 0, 6]), W, H)
  const seen = dot(g, 40, 30)
  assert.equal(hue(seen), '红')
  assert.ok(seen[2] > plain[2] + 0.05)
  for (const z of [6, -6]) { const l = setup(part(pane, at(), 'leaf')); l.quick(look([0, 0, z]), W, H); assert.equal(bare(l), 0) }
})

test('描边: 只画在轮廓外面, 被挡住了也看得见', () => {
  const r = setup(part(box(1, 1, 1), at()), part(box(3, 3, 0.2, GREEN), at(0, 0, 2))), view = look([0, 0, 8])
  r.setMarks([1, 0])
  const out = new Uint32Array(W * H).fill(0xff808080)
  r.outline(view, W, H, out, 1.6)
  const orange = [...out].map((p, i) => [p, i]).filter(([p]) => p !== 0xff808080)
  assert.ok(orange.length > 30 && orange.every(([p]) => (p & 255) > (p >>> 16 & 255)))
  assert.equal(out[30 * W + 40], 0xff808080)              // 里面不涂
  const clean = new Uint32Array(W * H).fill(0xff808080)
  r.setMarks([0, 0]); r.outline(view, W, H, clean, 1.6)
  assert.ok(clean.every((p) => p === 0xff808080))
})

// 把 three 着色器里的 Neutral 曲线原样搬到 JS 里跑: three 升级改了曲线, 两种画质的颜色就对不上了
function shader() {
  const [, body] = /vec3 NeutralToneMapping\( vec3 color \) \{([\s\S]*?)\n\}/.exec(THREE.ShaderChunk.tonemapping_pars_fragment)
  const num = (name) => new Function(`return ${new RegExp(`const float ${name} = ([^;]+);`).exec(body)[1]}`)()
  const start = num('StartCompression'), fade = num('Desaturation')
  const [, low, a, b] = /x < ([\d.]+) \? x - ([\d.]+) \* x \* x : ([\d.]+)/.exec(body).map(Number)
  return (rgb, exposure) => {
    let c = rgb.map((v) => v * exposure)
    const x = Math.min(...c), off = x < low ? x - a * x * x : b
    c = c.map((v) => v - off)
    const peak = Math.max(...c), d = 1 - start
    if (peak < start) return c
    const top = 1 - d * d / (peak + d - start), g = 1 - 1 / (fade * (peak - top) + 1)
    return c.map((v) => v * top / peak * (1 - g) + top * g)
  }
}

test('出图的颜色和完整画质的着色器一样', () => {
  const ref = shader(), out = new Uint32Array(1)
  for (const css of ['#e6e2da', '#ffffff', '#0a0c10', '#7f3010', '#4f5cdb']) for (const gain of [1, 1.18, 1.68, 3]) {
    const from = new THREE.Color(css).toArray(), want = new THREE.Color(...ref(from, gain)).convertLinearToSRGB().toArray()
    develop(Float32Array.from(from), 0, 1, gain, out, 0, 1)
    want.forEach((v, k) => assert.ok(Math.abs((out[0] >>> k * 8 & 255) - Math.min(255, Math.max(0, v * 255))) <= 1.5, `${css} ×${gain}: ${out[0] >>> k * 8 & 255} ≠ ${v * 255}`))
    assert.equal(out[0] >>> 24, 255)
  }
})
