// 全场共享的材质。
//
// 家具、物品、墙地面都从这里取, 同一种材质全场只有一份 (不克隆), 颜色差异走顶点色 ——
// 几百块板子最后只剩十几种材质, 着色器只编译几份, iPad 上切换和绘制都便宜。
//
// 顶点色是 4 分量: rgb = 颜色, a = 环境遮蔽 (柜子内部、桌下暗一点)。three 自带的 aoMap 要
// 单独一张贴图, 这里直接把 a 接到同一段着色器上, 不多占贴图。
//
// 贴图都是 CC0: 木头 (plywood)、地板 (laminate_floor_02) 来自 Poly Haven; 布 (Fabric036)、
// 大理石 (Marble012) 来自 ambientCG; 瓷砖是拿 ambientCG 的 Plaster001 和 Marble012 拼的。
// tex/small/ 是同样几张颜色图缩小的, 给省电画质用。
import * as THREE from 'three'
import woodUrl from './tex/wood.webp'
import woodNUrl from './tex/wood_n.webp'
import floorUrl from './tex/floor.webp'
import floorNUrl from './tex/floor_n.webp'
import floorRUrl from './tex/floor_r.webp'
import tileUrl from './tex/tile.webp'
import tileNUrl from './tex/tile_n.webp'
import fabricUrl from './tex/fabric.webp'
import fabricNUrl from './tex/fabric_n.webp'
import marbleUrl from './tex/marble.webp'
import woodSmall from './tex/small/wood.webp'
import floorSmall from './tex/small/floor.webp'
import tileSmall from './tex/small/tile.webp'
import fabricSmall from './tex/small/fabric.webp'
import marbleSmall from './tex/small/marble.webp'

// wood / fabric / marble 三张贴图的平均反照率归一化成了 0.62, 乘回来之后顶点色就等于
// 最终的平均颜色 —— 调色时所见即所得。
const NORM = 1 / 0.62

// 直接光: 0 号是太阳, 1 号是天光采样。天光每次只取一个方向, 它在瓷砖/金属上的高光会变成
// 一个个小亮点, 所以只要它的漫反射。(three 展开循环时会丢掉循环体的大括号, 变量要自己套一层。)
const DIR_LIGHTS = THREE.ShaderChunk.lights_fragment_begin.replace(
  /(#if \( NUM_DIR_LIGHTS > 0 \)[\s\S]*?)(RE_Direct\( directLight[^;]*;)/,
  '$1{ vec3 keepSpecular = reflectedLight.directSpecular;\n$2\n' +
  '#if UNROLLED_LOOP_INDEX > 0\nreflectedLight.directSpecular = keepSpecular;\n#endif\n}',
)
const ENV_MAPS = THREE.ShaderChunk.lights_fragment_maps.replace(
  'iblIrradiance += getIBLIrradiance( geometryNormal );',
  'iblIrradiance += uEnvDiffuse * getIBLIrradiance( geometryNormal );',
)
// 累积时影子怎么查。天空只取几十个方向, 每个方向其实代表一小片天, 所以影子离遮挡物越远就该越虚;
// 当成一个点来查的话, 侧板上会留下一道道台阶。做法: 先随机找几下挡光的东西有多远, 再按距离定虚边
// 的宽度, 在里面随机查几下 —— 单帧是噪点, 几十帧平均下来就是平滑过渡。
// shadowRadius = 1 + 那一小片天的半张角 (正切); 等于 1 时走 three 自带的查法 (镜头在动时)。
const SHADOWS = THREE.ShaderChunk.shadowmap_pars_fragment.replace(
  /if \( frustumTest \) \{(?=\s*#if defined\( SHADOWMAP_TYPE_PCF \))/, /* glsl */`
  // 受光面自己在阴影图里的坡度: 往旁边查时按坡度调整比较深度, 面不会把自己挡住
  vec3 sdx = dFdx( shadowCoord.xyz ), sdy = dFdy( shadowCoord.xyz );
  float sdet = sdx.x * sdy.y - sdx.y * sdy.x;
  if ( frustumTest && shadowRadius > 1.0 ) {
    vec2 slope = abs( sdet ) < 1e-14 ? vec2( 0.0 )
      : clamp( vec2( sdy.y * sdx.z - sdx.y * sdy.z, sdx.x * sdy.z - sdy.x * sdx.z ) / sdet, -6.0, 6.0 );
    vec2 h = fract( sin( vec2( dot( gl_FragCoord.xy, vec2( 12.9898, 78.233 ) ), dot( gl_FragCoord.xy, vec2( 39.346, 11.135 ) ) ) ) * 43758.5453 );
    h = fract( h + uSeed );
    float cone = 1.55 * ( shadowRadius - 1.0 ), gap = 0.0, hits = 0.0;
    for ( int k = 0; k < 4; k ++ ) {
      float a = ( h.x + float( k ) * 0.25 ) * 6.2831853, r = sqrt( ( float( k ) + h.y ) * 0.25 ) * cone * 0.06;
      vec2 o = vec2( cos( a ), sin( a ) ) * r;
      float d = shadowCoord.z + dot( o, slope ) - unpackRGBAToDepth( texture2D( shadowMap, shadowCoord.xy + o ) );
      if ( d > 0.0 ) { gap += d; hits += 1.0; }
    }
    if ( hits > 0.0 ) {
      float wide = max( cone * gap / hits, 0.7 / shadowMapSize.x );
      shadow = 0.0;
      for ( int k = 0; k < 4; k ++ ) {
        float a = ( h.y + float( k ) * 0.25 ) * 6.2831853, r = sqrt( ( float( k ) + h.x ) * 0.25 ) * wide;
        vec2 o = vec2( cos( a ), sin( a ) ) * r;
        shadow += 0.25 * texture2DCompare( shadowMap, shadowCoord.xy + o, shadowCoord.z + dot( o, slope ) );
      }
    }
  } else if ( frustumTest ) {`,
)
const VERTEX_AO = /* glsl */`
#ifdef OPAQUE
  float ambientOcclusion = diffuseColor.a;
  // 白的东西互相反光, 角落里没有深色的那么暗 (Jimenez 2016 的多次反弹近似)
  vec3 dim = ( ( ambientOcclusion * ( 2.0404 * material.diffuseColor - 0.3324 ) - 4.7951 * material.diffuseColor + 0.6417 )
    * ambientOcclusion + 2.7552 * material.diffuseColor + 0.6903 ) * ambientOcclusion;
  reflectedLight.indirectDiffuse *= max( vec3( ambientOcclusion ), dim );
  #if defined( USE_ENVMAP ) && defined( STANDARD )
    float dotNVao = saturate( dot( geometryNormal, geometryViewDir ) );
    reflectedLight.indirectSpecular *= computeSpecularOcclusion( dotNVao, ambientOcclusion, material.roughness );
  #endif
#endif`

function placeholder(css) {
  const c = document.createElement('canvas')
  c.width = c.height = 1
  const g = c.getContext('2d')
  g.fillStyle = css; g.fillRect(0, 0, 1, 1)
  return c
}

// lite: 省电画质。只认颜色和花纹, 凹凸、反光都不要: 着色器短得多, 全场也只剩五份要编译。
const PLAIN = ['map', 'color', 'side', 'transparent', 'opacity', 'depthWrite']

export function createMaterials({ anisotropy = 4, lite = false, onLoad } = {}) {
  const shared = { uEnvDiffuse: { value: 1 }, uSeed: { value: new THREE.Vector2() } }
  const textures = []
  let disposed = false

  // 贴图下载完之前先用 1×1 的平均色顶着, 画面不会先黑一下。
  function tex(url, css, srgb) {
    const t = new THREE.Texture(placeholder(css))
    t.wrapS = t.wrapT = THREE.RepeatWrapping
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace
    t.anisotropy = anisotropy
    t.needsUpdate = true
    textures.push(t)
    const img = new Image()
    img.onload = () => {
      if (disposed) return
      t.dispose()                     // 尺寸变了, 显存里那份 1×1 要重新分配
      t.image = img
      t.needsUpdate = true
      onLoad?.()
    }
    img.src = url
    return t
  }
  const MID = '#cdcdcd'               // 线性 0.62
  const T = lite ? {
    wood: tex(woodSmall, MID, true), floor: tex(floorSmall, '#b99a78', true), tile: tex(tileSmall, '#d9d5ce', true),
    fabric: tex(fabricSmall, MID, true), marble: tex(marbleSmall, MID, true),
  } : {
    wood: tex(woodUrl, MID, true), woodN: tex(woodNUrl, '#8080ff'),
    floor: tex(floorUrl, '#b99a78', true), floorN: tex(floorNUrl, '#8080ff'), floorR: tex(floorRUrl, '#616161'),
    tile: tex(tileUrl, '#d9d5ce', true), tileN: tex(tileNUrl, '#8080ff'),
    fabric: tex(fabricUrl, MID, true), fabricN: tex(fabricNUrl, '#8080ff'),
    marble: tex(marbleUrl, MID, true),
  }

  function patch(mat, extra) {
    mat.onBeforeCompile = (sh) => {
      if (!lite) {
        Object.assign(sh.uniforms, shared)
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', '#include <common>\nuniform float uEnvDiffuse; uniform vec2 uSeed;')
          .replace('#include <shadowmap_pars_fragment>', SHADOWS)
          .replace('#include <lights_fragment_begin>', DIR_LIGHTS)
          .replace('#include <lights_fragment_maps>', ENV_MAPS)
      }
      sh.fragmentShader = sh.fragmentShader.replace('#include <aomap_fragment>', VERTEX_AO)
      extra?.(sh)
    }
    mat.customProgramCacheKey = () => 'storage' + (extra ? extra.name : '')
    return mat
  }
  const only = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => PLAIN.includes(k)))
  const std = (o, extra) => patch(lite
    ? new THREE.MeshLambertMaterial({ vertexColors: true, ...only(o) })
    : new THREE.MeshStandardMaterial({ vertexColors: true, metalness: 0, ...o }), extra)
  const tinted = (o) => { const m = std(o); m.color.setScalar(NORM); return m }

  // 地面: 离屋子越远越淡进背景色, 看不到"地板边缘"。
  const ground = { uFade: { value: new THREE.Vector3(0, 0, 12) }, uBack: { value: new THREE.Color(1, 1, 1) } }
  function groundFade(sh) {
    sh.uniforms.uFade = ground.uFade
    sh.uniforms.uBack = ground.uBack
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vGround;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGround = (modelMatrix * vec4(position, 1.0)).xz;')
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vGround; uniform vec3 uFade; uniform vec3 uBack;')
      .replace('#include <opaque_fragment>',
        `outgoingLight = mix(outgoingLight, uBack, smoothstep(0.35, 1.0, distance(vGround, uFade.xy) / uFade.z));
        #include <opaque_fragment>`)
  }

  // 叶子透光: 背光的那面也是亮绿色, 不会变成黑片。
  function translucent(sh) {
    sh.fragmentShader = sh.fragmentShader.replace('#include <opaque_fragment>',
      'outgoingLight += diffuseColor.rgb * vec3(0.3, 0.36, 0.12);\n#include <opaque_fragment>')
  }

  const M = {
    wood: tinted({ map: T.wood, normalMap: T.woodN, roughness: 0.52 }),
    fabric: tinted({ map: T.fabric, normalMap: T.fabricN, roughness: 0.96 }),
    stone: tinted({ map: T.marble, roughness: 0.24 }),
    paint: std({ roughness: 0.4 }),
    satin: std({ roughness: 0.6 }),
    matte: std({ roughness: 0.92 }),
    gloss: std({ roughness: 0.1 }),
    metal: std({ roughness: 0.3, metalness: 1 }),
    chrome: std({ roughness: 0.1, metalness: 1 }),
    leaf: std({ roughness: 0.55, side: THREE.DoubleSide }, translucent),
    wall: std({ roughness: 0.94 }),
    floor: std({ map: T.floor, normalMap: T.floorN, roughnessMap: T.floorR, roughness: 1.15 }),
    tile: std({ map: T.tile, normalMap: T.tileN, roughness: 0.3 }),
    glass: std({ roughness: 0.04, transparent: true, opacity: 0.16, depthWrite: false, side: THREE.DoubleSide }),
    ground: std({ roughness: 1 }, groundFade),
  }
  if (!lite) {
    M.fabric.normalScale.set(0.9, 0.9)
    M.floor.normalScale.set(0.5, 0.5)
  }
  M.floor.color.setRGB(1.16, 1.21, 1.31)      // 原图偏黄偏深, 提亮成浅橡木色

  // 挡在目标前面的家具临时换成这个: 只剩一层淡影, 不写深度。
  // 变淡的东西: 正对着看几乎全透, 只有轮廓边上能看出一点。几层叠在一起也不会糊成一片白。
  // 打开后立在柜子当中的门更淡一档 —— 俯视时侧着看它, 按家具的浓度会亮成一条光斑。
  const faint = (edge) => new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, uniforms: { edge: { value: edge } },
    vertexShader: 'varying vec3 n, v; void main() { vec4 p = modelViewMatrix * vec4( position, 1.0 ); n = normalMatrix * normal; v = p.xyz; gl_Position = projectionMatrix * p; }',
    fragmentShader: 'uniform float edge; varying vec3 n, v; void main() { float k = 1.0 - abs( dot( normalize( n ), normalize( v ) ) ); gl_FragColor = vec4( 1.0, 0.98, 0.95, 0.02 + edge * k * k * k ); }',
  })
  const ghost = faint(0.26), ajar = faint(0.07)

  return {
    ...M,
    ghost, ajar,
    shared,
    ground: M.ground,
    groundUniforms: ground,
    // 印着文字的面 (标签、书脊、药盒), 贴图由 labels.js 的图集提供。
    setPrintTexture(t) {
      M.print = std({ map: t, roughness: 0.62 })
      this.print = M.print
    },
    dispose() {
      disposed = true
      for (const m of Object.values(M)) m.dispose()
      ghost.dispose(); ajar.dispose()
      for (const t of textures) t.dispose()
    },
  }
}
