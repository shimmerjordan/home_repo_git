// 省电画质的底色是自己在 CPU 上算的, 要和着色器里画出来的地面一个颜色, 不然屋子外面会有一圈接缝。
import assert from 'node:assert/strict'
import test from 'node:test'
import * as THREE from 'three'
import { toned } from '../src/scene3d/lite.js'
import { BACKDROP } from '../src/scene3d/pipeline.js'

// 把 three 着色器里的 Neutral 曲线原样搬到 JS 里跑: three 升级改了曲线, 这里就会对不上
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

test('和 three 着色器里的曲线算出来一样', () => {
  const ref = shader()
  for (const css of [BACKDROP, '#ffffff', '#0a0c10', '#7f3010']) {
    for (const exposure of [1, 1.18, 1.68, 3]) {
      const from = new THREE.Color(css), want = ref(from.toArray(), exposure)
      toned(from, exposure).toArray().forEach((v, i) => assert.ok(Math.abs(v - want[i]) < 1e-9, `${css} ×${exposure}: ${v} ≠ ${want[i]}`))
    }
  }
})
