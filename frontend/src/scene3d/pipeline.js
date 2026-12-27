// 渲染管线: 动的时候直接画, 停下来逐帧累积成一张"照片"。
//
// 真实感最大的来源是光: 太阳有大小 (影子近处实、远处虚), 天空从四面八方照下来 (柜子底下、
// 墙角自然变暗)。这两样实时算都很贵, 但仓库里的家具一动不动 —— 所以镜头停下后每一帧只算一个
// 太阳位置 + 一个天空方向, 几十帧加起来取平均, 就得到了柔和的光照, 之后画面静止、不再耗电。
// iPad 也扛得住: 每一帧的开销和普通阴影没有区别。
//
// 镜头在动时用一次成像的近似版 (太阳硬影子 + 正上方补光 + 半球光), 停下约 150ms 后淡入累积结果。
//
// 这一套要一两百兆显存, 旧平板吃不消。省电画质换一条完全不用显卡的路, 见 lite.js。
import * as THREE from 'three'
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js'
import { BACKDROP, LIGHT } from './light.js'
import { createMaterials } from './materials.js'

const PI = Math.PI
// 低差异序列: 前 n 个点总是铺得均匀, 随时停下来都不会偏向一边。
const R4 = [0.8566748838545029, 0.733891856627126, 0.6287067210378087, 0.5385972572236101]
const seq = (i, k) => (0.5 + (i + 1) * R4[k]) % 1
function halton(i, base) {
  let f = 1, r = 0
  for (i += 1; i > 0; i = Math.floor(i / base)) { f /= base; r += f * (i % base) }
  return r
}

// 反射用的环境: 一间白房间, 左前方一扇大窗、右后一扇小窗、头顶一片柔光。
// 瓷面、金属、玻璃上映出的就是这些亮块 —— 有东西可映, 才看得出是瓷是铁。
function studio() {
  const s = new THREE.Scene(), box = new THREE.BoxGeometry(12, 5, 12), quad = new THREE.PlaneGeometry(1, 1)
  const lum = (v, tint = '#ffffff') => new THREE.MeshBasicMaterial({ color: new THREE.Color(tint).multiplyScalar(v), side: THREE.DoubleSide })
  const wall = lum(0.62, '#f6f1ea')
  const room = new THREE.Mesh(box, [wall, wall, lum(0.85), lum(0.66, '#e9dfd2'), wall, wall])
  room.position.y = 1.5
  s.add(room)
  for (const [w, h, x, y, z, v] of [[4.2, 2.6, -3.5, 1.9, 5.9, 5.5], [1.8, 2.2, 5.9, 1.9, -2.5, 3], [3, 3, 0, 3.95, 0, 3.2]]) {
    const m = new THREE.Mesh(quad, lum(v, '#f7faff'))
    m.scale.set(w, h, 1); m.position.set(x, y, z)
    m.lookAt(0, y > 3 ? -9 : y, y > 3 ? 0.01 : 0)
    s.add(m)
  }
  return { scene: s, dispose() { box.dispose(); quad.dispose(); s.traverse((o) => [].concat(o.material || []).forEach((m) => m.dispose())) } }
}

const VERT = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }'

// 要描边的东西单独画进一张小图: 图层 1 = 高亮 (红), 图层 2 = 选中 (绿), 边缘由最后那一步去找。
function createMarker({ renderer, scene, camera }) {
  const flat = [
    new THREE.MeshBasicMaterial({ color: 0xff0000, side: THREE.DoubleSide, depthTest: false }),
    new THREE.MeshBasicMaterial({ color: 0x00ff00, side: THREE.DoubleSide, depthTest: false, blending: THREE.AdditiveBlending }),
  ]
  const clear = new THREE.Color()
  return {
    draw(mask) {
      renderer.getClearColor(clear)
      renderer.setClearColor(0x000000, 0)
      renderer.setRenderTarget(mask)
      renderer.clear()
      renderer.autoClear = false
      flat.forEach((m, i) => {
        camera.layers.set(i + 1)
        scene.overrideMaterial = m
        renderer.render(scene, camera)
      })
      scene.overrideMaterial = null
      camera.layers.set(0)
      renderer.autoClear = true
      renderer.setRenderTarget(null)
      renderer.setClearColor(clear, 1)
    },
    dispose() { for (const m of flat) m.dispose() },
  }
}

// 对外和 lite.js 一样, viewer.js 二选一。onLost(why): 画布被系统收走了, 这一套已经废了; onChange(): 贴图到了, 该重画。
export function createPipeline({ canvas, scene, camera, onLost, onChange }) {
  // 赶在 three 自己的处理之前拦下: 它会让浏览器把上下文原样还回来, 显存不够的时候就成了还一次、垮一次
  const lost = (e) => { e.stopImmediatePropagation(); onLost('画布被系统收走了') }
  canvas.addEventListener('webglcontextlost', lost)
  const renderer = new THREE.WebGLRenderer({ canvas, powerPreference: 'high-performance' })
  renderer.toneMapping = THREE.NeutralToneMapping
  const materials = createMaterials({ anisotropy: Math.min(8, renderer.capabilities.getMaxAnisotropy()), onLoad: onChange })
  const half = renderer.extensions.has('EXT_color_buffer_half_float') || renderer.extensions.has('EXT_color_buffer_float')
  const type = half ? THREE.HalfFloatType : THREE.UnsignedByteType
  const live = new THREE.WebGLRenderTarget(1, 1, { type, samples: 4 })
  const frame = new THREE.WebGLRenderTarget(1, 1, { type })
  const sum = new THREE.WebGLRenderTarget(1, 1, { type, depthBuffer: false })
  const mask = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false })

  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = THREE.PCFSoftShadowMap
  renderer.shadowMap.autoUpdate = false
  materials.groundUniforms.uBack.value.set(BACKDROP)

  // 环境只用来做反射 (金属、瓷、玻璃上映出的亮处), 漫反射由下面几盏灯负责。
  renderer.setClearColor(BACKDROP, 1)
  const pmrem = new THREE.PMREMGenerator(renderer), white = studio(), env = pmrem.fromScene(white.scene, 0.02)
  white.dispose(); pmrem.dispose()
  scene.environment = env.texture
  materials.shared.uEnvDiffuse.value = 0

  // 两盏平行光一直都在、都投影 (着色器里灯的数量一变就要重新编译)。顺序有讲究: 0 太阳, 1 天光。
  const bounds = new THREE.Sphere(new THREE.Vector3(), 8)
  function addLight(color, size) {
    const l = new THREE.DirectionalLight(color, 1)
    l.castShadow = true
    l.shadow.mapSize.set(size, size)
    l.layers.enableAll()               // 描边那一趟只画图层 1/2, 灯也得在, 否则材质会以为灯数变了
    scene.add(l, l.target)
    return l
  }
  const sun = addLight(LIGHT.sunColor, 2048)
  const sky = addLight(LIGHT.skyColor, 1024)
  const fill = new THREE.HemisphereLight('#f4f3f0', '#d3c2ab', 1)    // 朝下的面映着暖色的地板
  fill.layers.enableAll()
  scene.add(fill)

  const dir = new THREE.Vector3(), tx = new THREE.Vector3(), tz = new THREE.Vector3()
  // cone: 这一次取样代表多大一片光 (半张角的正切), 影子按它变虚。0 = 镜头在动, 用 three 自带的查法。
  function aim(light, d, cone = 0) {
    const r = bounds.radius
    light.shadow.radius = 1 + cone
    light.shadow.normalBias = (cone ? 1 : 1.4) * 2 * r / light.shadow.mapSize.x
    light.target.position.copy(bounds.center)
    light.position.copy(bounds.center).addScaledVector(d, r * 2)
    const c = light.shadow.camera
    if (c.right !== r) {
      c.left = c.bottom = -r; c.right = c.top = r
      c.near = r * 0.5; c.far = r * 3.6
      c.updateProjectionMatrix()
      light.shadow.bias = -0.0004
    }
  }

  let count = 0
  let accumulated = false              // 阴影图里现在是累积用的抖动光, 直接画面要用得先重画一次
  let shadowsStale = true

  function lightLive() {
    aim(sun, LIGHT.sunDir)
    sun.intensity = LIGHT.sun * PI / LIGHT.sunDir.y
    aim(sky, dir.set(0.02, 1, 0.03).normalize())
    sky.intensity = LIGHT.liveTop * PI
    fill.intensity = LIGHT.liveFill * PI
  }

  function lightSample(i) {
    const s = LIGHT.sunDir
    tx.set(s.z, 0, -s.x).normalize(); tz.crossVectors(s, tx)
    const a = seq(i, 0) * 2 * PI, r = Math.sqrt(seq(i, 1)) * LIGHT.sunSize
    aim(sun, dir.copy(s).addScaledVector(tx, Math.cos(a) * r).addScaledVector(tz, Math.sin(a) * r).normalize(), 0.012)
    sun.intensity = LIGHT.sun * PI / s.y
    // 照度 = 亮度 × cosθ, cosθ 由着色器自己乘; 这里只决定方向怎么分布, 再按平均 cosθ 归一。
    const y = Math.max(0.03, Math.pow(seq(i, 2), LIGHT.low)), h = Math.sqrt(1 - y * y), b = seq(i, 3) * 2 * PI
    aim(sky, dir.set(Math.cos(b) * h, y, Math.sin(b) * h), 0.16)
    sky.intensity = LIGHT.sky * PI * (1 + LIGHT.low)
    materials.shared.uSeed.value.set((i * 0.7548776662466927) % 1, (i * 0.5698402909980532) % 1)
    fill.intensity = LIGHT.fill * PI
  }

  const add = new THREE.ShaderMaterial({
    uniforms: { map: { value: frame.texture } },
    vertexShader: VERT,
    // 截掉过亮的反光点, 不然一个亮斑要很多帧才能平均掉
    fragmentShader: 'uniform sampler2D map; varying vec2 vUv; void main() { gl_FragColor = vec4(min(texture2D(map, vUv).rgb, vec3(3.0)), 1.0); }',
    depthTest: false, depthWrite: false, toneMapped: false,
    blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendEquation: THREE.AddEquation,
  })
  const out = new THREE.ShaderMaterial({
    uniforms: {
      live: { value: live.texture }, sum: { value: sum.texture }, mask: { value: mask.texture },
      fade: { value: 0 }, scale: { value: 1 }, marks: { value: 0 }, pulse: { value: 0 },
      px: { value: new THREE.Vector2() },
    },
    vertexShader: VERT,
    fragmentShader: /* glsl */`
      uniform sampler2D live, sum, mask;
      uniform float fade, scale, marks, pulse;
      uniform vec2 px;
      varying vec2 vUv;
      void main() {
        vec3 c = texture2D(live, vUv).rgb;
        if (fade > 0.0) c = mix(c, texture2D(sum, vUv).rgb * scale, fade);
        gl_FragColor = vec4(c, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        if (marks > 0.0) {
          vec2 here = texture2D(mask, vUv).rg, edge = vec2(0.0);
          for (int i = 0; i < 12; i++) {
            float a = float(i) * 0.5235988;
            edge = max(edge, texture2D(mask, vUv + vec2(cos(a), sin(a)) * px).rg);
          }
          edge *= 1.0 - here;
          gl_FragColor.rgb = mix(gl_FragColor.rgb, vec3(0.31, 0.36, 0.86), edge.g);
          gl_FragColor.rgb = mix(gl_FragColor.rgb, vec3(1.0, 0.62, 0.05), max(edge.r, here.r * pulse * 0.35));
        }
        // 一点点抖动, 大面积渐变 (墙、地) 才不会出现色带
        gl_FragColor.rgb += (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 255.0;
      }`,
    depthTest: false, depthWrite: false,
  })
  const quad = new FullScreenQuad(add)
  const marker = createMarker({ renderer, scene, camera })

  const api = {
    materials,
    seen: camera,                          // 画布上现在这幅是从哪儿看的: 画完马上就贴出来, 就是眼下的镜头
    shown: true,
    samples: 64,
    set exposure(v) { renderer.toneMappingExposure = v },
    get done() { return !half || count >= api.samples },

    setSize(width, height, dpr) {
      renderer.setPixelRatio(dpr)
      renderer.setSize(width, height, false)
      const w = canvas.width, h = canvas.height
      for (const t of [live, frame, sum, mask]) t.setSize(w, h)
      out.uniforms.px.value.set(1.6 * dpr / w, 1.6 * dpr / h)
      count = 0
    },
    // 影子要罩住的范围。范围越小, 影子越清楚。
    setBounds(sphere) { bounds.copy(sphere); shadowsStale = true },
    // 场景里有东西变了 (不只是镜头): 影子要重画。
    touch() { shadowsStale = true; count = 0 },

    direct() {
      count = 0
      lightLive()
      if (shadowsStale || accumulated) renderer.shadowMap.needsUpdate = true
      shadowsStale = accumulated = false
      renderer.setRenderTarget(live)
      renderer.render(scene, camera)
      renderer.setRenderTarget(null)
    },

    accumulate() {
      lightSample(count)
      renderer.shadowMap.needsUpdate = true
      accumulated = true
      // 每帧错开不到一个像素, 平均之后就是抗锯齿
      camera.setViewOffset(frame.width, frame.height, halton(count, 2) - 0.5, halton(count, 3) - 0.5, frame.width, frame.height)
      renderer.setRenderTarget(frame)
      renderer.render(scene, camera)
      camera.clearViewOffset()
      add.blending = count ? THREE.CustomBlending : THREE.NoBlending
      renderer.autoClear = false
      renderer.setRenderTarget(sum)
      quad.material = add
      quad.render(renderer)
      renderer.setRenderTarget(null)
      renderer.autoClear = true
      count++
    },

    // 只在镜头或标记变了的时候重画
    drawMarks(any) {
      out.uniforms.marks.value = any ? 1 : 0
      if (any) marker.draw(mask)
    },

    composite(pulse = 0) {
      const u = out.uniforms
      u.scale.value = 1 / Math.max(1, count)
      u.fade.value = THREE.MathUtils.smoothstep(count, 5, 20)
      u.pulse.value = pulse
      quad.material = out
      quad.render(renderer)
    },

    // 交给显卡去编译这个场景要用的着色器, 不等它编完。返回一个函数: 还剩几种没编好
    compile() {
      renderer.setRenderTarget(live)
      const left = renderer.compile(scene, camera)
      renderer.setRenderTarget(null)
      return () => {
        for (const m of left) if (renderer.properties.get(m).currentProgram?.isReady() !== false) left.delete(m)
        return left.size
      }
    },
    dispose() {
      for (const t of [live, frame, sum, mask, env]) t.dispose()
      add.dispose(); out.dispose(); quad.dispose(); marker.dispose()
      sun.dispose(); sky.dispose(); fill.dispose()
      materials.dispose()
      canvas.removeEventListener('webglcontextlost', lost)
      renderer.dispose()
      if (!renderer.getContext().isContextLost()) renderer.forceContextLoss()
    },
  }
  return api
}
