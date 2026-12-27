// 省电画质: 直接画到画布上, 一遍成像。
//
// pipeline.js 那一套要一两百兆显存, 停下来还要接着画几十遍。2 GB 内存的旧平板 (iPad 第 6 代) 扛不住: 先是
// 整页没反应, 然后画布被系统收走, 剩一块白的。这里只留最划算的几样 ——
//   影子: 只有太阳一盏灯投影, 一张小图, 场景变了才重画, 转镜头不用
//   天光: 一盏半球光, 柜子里、桌子底下靠顶点色里的遮蔽变暗
//   抗锯齿: 画布自带的
//   描边: 真有东西要标出来时才建那张小图
import * as THREE from 'three'
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js'
import { BACKDROP, LIGHT, VERT, createMarker } from './pipeline.js'

const SHADOW = 1024
const SHADE_MS = 100             // 门在开、东西在拖的时候, 影子最多这么久重画一次
const STEPS = 5                  // 高亮一闪分几档: 每换一档才重画, 不必每帧都画

// 清屏的底色不经过着色器: 自己照 three 的 Neutral 曲线算一遍, 才跟淡进底色的地面接得上。
export function toned(color, exposure) {
  color.multiplyScalar(exposure)
  const low = Math.min(color.r, color.g, color.b), off = low < 0.08 ? low - 6.25 * low * low : 0.04
  color.setRGB(color.r - off, color.g - off, color.b - off)
  const peak = Math.max(color.r, color.g, color.b), start = 0.76, d = 1 - start
  if (peak < start) return color
  const to = 1 - d * d / (peak + d - start), k = 1 - 1 / (0.15 * (peak - to) + 1), mix = (v) => v * to / peak * (1 - k) + to * k
  return color.setRGB(mix(color.r), mix(color.g), mix(color.b))
}

export function createLitePipeline({ renderer, scene, camera, materials }) {
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = THREE.PCFShadowMap
  renderer.shadowMap.autoUpdate = false
  materials.groundUniforms.uBack.value.set(BACKDROP)

  const sun = new THREE.DirectionalLight(LIGHT.sunColor, LIGHT.sun * Math.PI / LIGHT.sunDir.y)
  sun.castShadow = true
  sun.shadow.mapSize.set(SHADOW, SHADOW)
  sun.shadow.bias = -0.0004
  const sky = new THREE.HemisphereLight('#f3f5f8', '#d3c2ab', (LIGHT.sky + LIGHT.fill) * Math.PI)    // 朝下的面映着暖色的地板
  for (const l of [sun, sky]) l.layers.enableAll()               // 描边那一趟只画图层 1/2, 灯也得在, 否则材质会以为灯数变了
  scene.add(sun, sun.target, sky)

  let mask = null, size = [1, 1]
  const out = new THREE.ShaderMaterial({
    uniforms: { mask: { value: null }, pulse: { value: 0 }, px: { value: new THREE.Vector2() } },
    vertexShader: VERT,
    fragmentShader: /* glsl */`
      uniform sampler2D mask;
      uniform float pulse;
      uniform vec2 px;
      varying vec2 vUv;
      void main() {
        vec2 here = texture2D(mask, vUv).rg, edge = vec2(0.0);
        for (int i = 0; i < 8; i++) {
          float a = float(i) * 0.7853982;
          edge = max(edge, texture2D(mask, vUv + vec2(cos(a), sin(a)) * px).rg);
        }
        edge *= 1.0 - here;
        float hot = max(edge.r, here.r * pulse * 0.35);
        gl_FragColor = vec4(mix(vec3(0.31, 0.36, 0.86), vec3(1.0, 0.62, 0.05), step(0.01, hot)), max(hot, edge.g));
      }`,
    transparent: true, depthTest: false, depthWrite: false, toneMapped: false,
  })
  const quad = new FullScreenQuad(out), marker = createMarker({ renderer, scene, camera }), back = new THREE.Color()

  let stale = true, shadedAt = -Infinity    // 影子跟不上场景了; 上次重画影子是什么时候
  let shade = false, fresh = true           // 这一笔要不要连影子一起画; 有没有新东西要画
  let marks = false, glow = 0
  function reshade() { stale = false; shade = fresh = true; shadedAt = performance.now() }

  return {
    get done() { return !stale },

    setSize(w, h, dpr) {
      size = [w, h]
      mask?.setSize(w, h)
      out.uniforms.px.value.set(1.6 * dpr / w, 1.6 * dpr / h)
      fresh = true
    },
    setBounds({ center, radius: r }) {
      sun.target.position.copy(center)
      sun.position.copy(center).addScaledVector(LIGHT.sunDir, r * 2)
      sun.shadow.normalBias = 2.8 * r / SHADOW
      const c = sun.shadow.camera
      c.left = c.bottom = -r; c.right = c.top = r
      c.near = r * 0.5; c.far = r * 3.6
      c.updateProjectionMatrix()
      stale = true
    },
    touch() { stale = true },
    // 还在动: 隔一会儿才补一次影子
    direct() { fresh = true; if (stale && performance.now() - shadedAt > SHADE_MS) reshade() },
    // 停下来了: 影子补到最新就算完
    accumulate: reshade,

    drawMarks(any) {
      if (!any && !marks) return
      marks = any
      fresh = true
      if (!any) return
      if (!mask) out.uniforms.mask.value = (mask = new THREE.WebGLRenderTarget(...size, { depthBuffer: false })).texture
      marker.draw(mask)
    },

    composite(pulse = 0, again = false) {
      const now = Math.round(pulse * STEPS) / STEPS
      if (!fresh && !again && now === glow) return
      fresh = false; glow = now
      if (shade) { renderer.shadowMap.needsUpdate = true; shade = false }
      renderer.setClearColor(toned(back.set(BACKDROP), renderer.toneMappingExposure), 1)
      renderer.render(scene, camera)
      if (!marks) return
      out.uniforms.pulse.value = now
      renderer.autoClear = false
      quad.render(renderer)
      renderer.autoClear = true
    },

    compile: () => renderer.compile(scene, camera),
    dispose() {
      mask?.dispose(); out.dispose(); quad.dispose(); marker.dispose()
      sun.dispose(); sky.dispose()
    },
  }
}
