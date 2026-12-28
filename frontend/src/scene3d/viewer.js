// 3D 视图: 镜头、点选、标签。不依赖 Vue —— Scene3D.vue 只负责把 props 送进来、把事件送出去。
// 摆家具的手势和把手在 arrange.js; 画面怎么画出来归 pipeline.js (完整画质, 用显卡) 或 lite.js (省电画质, 不用显卡)。
//
// 按需渲染: 镜头停下、门开到位、光线累积完就彻底停帧, 一帧都不多画。所有改动都要经过 wake()。
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { isTouch } from '../composables/device.js'
import { catalogFor, pointInPolygon } from '../composables/sceneLayout.js'
import { createArranger } from './arrange.js'
import { createLabels } from './labels.js'
import { createLitePipeline } from './lite.js'
import { createPipeline } from './pipeline.js'
import { createStage } from './stage.js'
import './viewer.css'

const RAD = Math.PI / 180
const HOME_VIEW = { az: 24 * RAD, el: 50 * RAD }
const SETTLE_MS = 140            // 镜头停多久才开始累积
const GLIDE = 0.12               // 松手后的惯性, 越小滑得越远
const PULSE_MS = 3000
const COMPILE_MS = 10000         // 等着色器编译最多这么久。到点还没说编好就直接画, 总比一直等着强
const SLICE_MS = 20              // 头一回搭屋子, 每做这么久就让页面喘口气
const SMALL = 64                 // 在画面里不到这么多像素的, 选中以后没法摆

const smooth = (t) => t * t * t * (t * (6 * t - 15) + 10)
const wrapAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a))

// lite: 省电画质。中途不能换, 要换就重建一个。
// corner: 右上角有按钮压着的那一块 [宽, 高], 名字标签会让开。
// onReady(): 第一帧画出来了。onSettled(): 头一次画完停下来了。
// onLost(why): 画布被系统收走了 (省电画质: 算图的线程没了), 这一个已经废了, 只能 dispose 掉重建。
// onSelect(id | null): 摆家具时选中了哪件。onArrange(changes, step) → Promise: 摆完要存的, 返回 false 就照原样重画。
// onDrag(真的拖起来了?)、onCancel(id): 见 arrange.js。
export function createViewer(host, { lite = false, onPick, onHover, onSelect, onArrange, onDrag, onCancel, onDoubleClick, onReady, onSettled, onLost, corner } = {}) {
  const canvas = document.createElement('canvas')
  canvas.className = 'scene-canvas'
  const tagLayer = document.createElement('div')
  tagLayer.className = 'scene-tags'

  const scene = new THREE.Scene()
  const camera = new THREE.PerspectiveCamera(32, 1, 0.05, 200)
  const pipeline = (lite ? createLitePipeline : createPipeline)({
    canvas, scene, camera,
    onLost(why) { stop(); onLost?.(why) },
    onChange() { dirty = true; wake() },
    onShown() { placeTags(); arranger.place() },
  })
  host.append(canvas, tagLayer)
  const { materials, seen } = pipeline
  const labels = createLabels({ lite })
  materials.setPrintTexture(labels.texture)
  const touch = isTouch()                    // 平板和手机: 分辨率低一档, 光线少累积几遍
  if (touch) pipeline.samples = 48
  const stage = createStage({ scene, materials, labels })

  const controls = new OrbitControls(camera, canvas)
  controls.enableDamping = true
  controls.dampingFactor = GLIDE
  controls.zoomToCursor = true
  controls.screenSpacePanning = false
  controls.maxPolarAngle = 87 * RAD
  controls.minDistance = 0.35
  controls.addEventListener('change', () => wake())
  controls.addEventListener('start', () => { flight?.stop(); wake() })

  // ---------- 循环 ----------
  let raf = 0, last = 0, inLoop = false, disposed = false
  let pageVisible = !document.hidden, inView = true, active = true
  let ready = false, drawn = false, settled = false        // 着色器编好了、画出过东西、停下来过
  let dirty = true, marksDirty = true, repaint = false, layoutDirty = true, lastMove = 0, pulseUntil = 0, ghostsStale = false
  const lastPose = new THREE.Matrix4(), tweens = new Set()

  const canRender = () => ready && !disposed && pageVisible && inView && active && canvas.width > 1
  // controls.update() 会在循环里同步触发 change → wake, inLoop 挡住这种重入排帧。
  function wake() { if (!raf && !inLoop && canRender()) raf = requestAnimationFrame(frame) }
  function stop() { if (raf) cancelAnimationFrame(raf); raf = 0; last = 0 }
  // 离开过又回来: 浏览器可能已经把画布清了, 哪怕什么都没变也重画一次
  function resume() { repaint = true; wake() }

  // 着色器交给显卡进程去编, 编好再开画。在主线程上等的话, 旧平板会整页好几秒点不动。
  let compiling = null
  function compile() {
    ready = false
    stop()
    const left = compiling = pipeline.compile(), until = performance.now() + COMPILE_MS
    const check = () => {
      if (disposed || left !== compiling) return
      if (left() && performance.now() < until) return setTimeout(check, 30)
      ready = true
      wake()
    }
    check()
  }

  // 走进屋里平视的时候满眼都是背光的墙和柜子里面, 像眼睛适应一样把曝光提上来; 退远、抬高就回到 1。
  function exposure() {
    const k = THREE.MathUtils.clamp((7.5 - camera.position.distanceTo(controls.target)) / 4, 0, 1)
    const level = THREE.MathUtils.clamp(1 - view().el / (50 * RAD), 0, 1)
    pipeline.exposure = 1 + k * k * (3 - 2 * k) * (0.18 + 0.5 * level)
  }

  function frame(now) {
    raf = 0
    if (!canRender()) { last = 0; return }
    const dt = last ? Math.min(0.05, (now - last) / 1000) : 1 / 60
    last = now
    inLoop = true
    let busy = false
    try {
      for (const t of [...tweens]) t.step(now)
      controls.update()
      camera.updateMatrixWorld()
      // 滚轮和手势会在循环外直接改镜头, 所以自己和上一帧比, 不信 controls.update() 的返回值。
      // 惯性的尾巴拖得很长: 每帧动得看不出来了, 下一帧就一步走到底 (剩下的不到一个像素), 好早点开始累积。
      const far = Math.max(1, camera.position.distanceTo(controls.target))
      const shift = Math.max(...camera.matrixWorld.elements.map((v, i) => Math.abs(v - lastPose.elements[i]) / (i < 12 ? 1 : far)))
      const moved = shift > 1e-5
      controls.dampingFactor = moved && shift < 5e-5 ? 1 : GLIDE
      if (moved) { lastPose.copy(camera.matrixWorld); lookAtWalls(); ghostsStale = focused.length > 0 }
      const alive = stage.step(dt)
      if (alive) arranger.refresh()                // 柜门在动、箱子在往外抽, 把手要跟上
      if (alive || dirty) pipeline.touch()
      const wasDirty = dirty, wasMarks = marksDirty, wasRepaint = repaint
      if (moved || alive || dirty) {
        pipeline.direct()
        lastMove = now; marksDirty = true; dirty = false
      } else if (now - lastMove > SETTLE_MS) {
        if (ghostsStale) { ghostsStale = false; if (stage.setGhosts(inTheWay())) dirty = true }
        else if (!pipeline.done) pipeline.accumulate()
      }
      if (marksDirty) { pipeline.drawMarks(stage.marked); marksDirty = false }
      exposure()
      pipeline.composite(pulse(now), repaint)
      repaint = false
      // 省电画质停下来攒光时, 新图到了会走 onShown 刷新标签和把手; 没动的时候不必每帧空跑一遍
      if (!lite || moved || alive || wasDirty || dirty || wasMarks || wasRepaint || layoutDirty) {
        layoutDirty = false
        placeTags()
        arranger.place()
      }
      busy = moved || alive || dirty || ghostsStale || tweens.size > 0 || !pipeline.done || now < pulseUntil
    } finally { inLoop = false }
    if (busy) wake(); else last = 0
    if (!drawn && pipeline.shown) { drawn = true; onReady?.() }
    if (!busy && !settled) { settled = true; onSettled?.() }
  }
  const pulse = (now) => {
    const left = pulseUntil - now
    return left > 0 ? (0.5 - 0.5 * Math.cos((PULSE_MS - left) / 1000 * Math.PI * 2)) * Math.min(1, left / 500) : 0
  }

  // 在循环里跑一段动画; 结束或被打断时 resolve(是否走完)。
  function animate(ms, fn) {
    let start = 0, done
    const promise = new Promise((r) => { done = r })
    const t = {
      promise,
      step(now) {
        start ||= now
        const k = Math.min(1, (now - start) / ms)
        fn(k)
        if (k >= 1) { tweens.delete(t); done(true) }
      },
      stop() { if (tweens.delete(t)) done(false) },
    }
    tweens.add(t)
    wake()
    return t
  }

  // ---------- 镜头 ----------
  // 一个视角 = 看哪、多远、从哪个方位和仰角看。
  const offset = new THREE.Vector3(), X = new THREE.Vector3(), Y = new THREE.Vector3(), Z = new THREE.Vector3(), C = new THREE.Vector3(), P = new THREE.Vector3()
  function view() {
    offset.subVectors(camera.position, controls.target)
    const dist = offset.length()
    return { target: controls.target.clone(), dist, az: Math.atan2(offset.x, offset.z), el: Math.asin(offset.y / dist) }
  }
  function setView({ target, dist, az, el }) {
    controls.target.copy(target)
    camera.position.set(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)).multiplyScalar(dist).add(target)
    camera.lookAt(target)
  }
  const cornersOf = (b) => Array.from({ length: 8 }, (_, i) => new THREE.Vector3(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z))
  // 画布右边、底下有多少像素被浮着的面板压着。摆家具时底下还有一排按钮
  let cover = { right: 0, bottom: 0 }
  const blocked = () => ({ right: cover.right, bottom: cover.bottom + (arranger.on ? 72 : 0) })
  // 从给定方位看, 刚好把一堆点 (或一个盒子) 装进画面没被压着的部分: 四个边框平面各自给出一个约束, 直接解出平移和距离。
  // toward: 画面有富余的那个方向往哪边靠 (不给就居中)。head: 顶上留出几成高度放标签。
  function framing(what, az, el, margin = 1.05, toward = null, head = 0) {
    const points = what.isBox3 ? cornersOf(what) : what, out = blocked()
    new THREE.Box3().setFromPoints(points).getCenter(C)
    Z.set(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el))
    X.set(0, 1, 0).cross(Z).normalize(); Y.crossVectors(Z, X)
    const ty = Math.tan(camera.fov * RAD / 2), tl = ty * camera.aspect, tu = ty * (1 - 2 * head)
    const tr = tl * Math.max(0.1, 1 - 2 * out.right / (canvas.clientWidth || 1)), td = ty * Math.max(0.1, 1 - 2 * out.bottom / (canvas.clientHeight || 1))
    let r = -Infinity, l = -Infinity, u = -Infinity, d = -Infinity
    for (const p of points) {
      P.subVectors(p, C)
      const px = P.dot(X), py = P.dot(Y), pz = P.dot(Z)
      r = Math.max(r, px + tr * pz); l = Math.max(l, -px + tl * pz)
      u = Math.max(u, py + tu * pz); d = Math.max(d, -py + td * pz)
    }
    const dist = Math.max((r + l) / (tl + tr), (u + d) / (tu + td), controls.minDistance) * margin, at = C.clone()
    const along = (axis, lo, hi) => at.addScaledVector(axis, toward ? THREE.MathUtils.clamp(P.subVectors(toward, C).dot(axis), lo, hi) : (lo + hi) / 2)
    along(X, r - tr * dist, tl * dist - l); along(Y, u - tu * dist, td * dist - d)
    return { target: at, dist, az, el }
  }

  let flight = null
  function fly(to, ms) {
    flight?.stop()
    const from = view(), turnBy = wrapAngle(to.az - from.az), zoom = Math.log(to.dist / from.dist)
    flight = animate(ms, (t) => {
      const k = smooth(t)
      setView({ target: from.target.clone().lerp(to.target, k), dist: from.dist * Math.exp(zoom * k), az: from.az + turnBy * k, el: from.el + (to.el - from.el) * k })
    })
    return flight.promise
  }

  let homeView = null
  function wholeHome(az, el = HOME_VIEW.el) {
    const seen = stage.silhouette(Math.sin(az), Math.cos(az))
    return framing(seen.length ? seen : new THREE.Box3(new THREE.Vector3(-3, 0, -3), new THREE.Vector3(3, 1, 3)), az, el, 1.06)
  }
  function fitAll(animated = true) {
    request++
    homeView = wholeHome(HOME_VIEW.az)
    controls.maxDistance = homeView.dist * 2.2
    if (animated) return fly(homeView, 800)
    flight?.stop()
    setView(homeView)
    wake()
  }
  // 正上方往下看 / 回到平时的角度。看的是全屋就重新装满画面, 凑近看着哪儿就还看哪儿
  function lookDown(on) {
    request++
    const az = on ? 0 : HOME_VIEW.az, el = on ? 88 * RAD : HOME_VIEW.el
    if (near()) return fly({ ...view(), az, el }, 600)
    const to = wholeHome(az, el)
    if (!on) homeView = to
    return fly(to, 600)
  }
  // 选中的在画面外, 或者被面板、按钮压着: 平移一点让它露出来, 远近和角度都不变。
  // closer: 不是在画面里点的 (从列表里选的、刚添进来的), 小得看不清在哪就走近一点
  function bringIn(id, closer = false) {
    const rec = stage.recs.get(id), w = canvas.clientWidth, h = canvas.clientHeight
    if (!rec || !w || arranger.dragging) return
    camera.updateMatrixWorld()
    const box = stage.boundsOf(id), at = box.getCenter(new THREE.Vector3()), out = blocked()
    const seen = (rec.isRoom ? [at] : cornersOf(box)).map((p) => p.clone().project(camera))
    const go = (target) => fly({ ...view(), target }, 450)
    const span = (k, px) => { const v = seen.map((p) => p[k] / 2 * px); return Math.max(...v) - Math.min(...v) }
    if (closer && !rec.isRoom && Math.max(span('x', w), span('y', h)) < SMALL) {
      const { az, el } = view()
      return fly(framing(box.clone().expandByVector(P.set(1.2, 0.3, 1.2)), az, el), 700)
    }
    if (seen.some((p) => p.z >= 1)) return go(at)
    const by = [[seen.map((p) => (p.x + 1) / 2 * w), 24, w - out.right - 24], [seen.map((p) => (1 - p.y) / 2 * h), 64, h - out.bottom - 24]].map(([v, lo, hi]) => {
      const a = Math.min(...v), z = Math.max(...v)
      return z - a > hi - lo ? (lo + hi - a - z) / 2 : Math.max(0, lo - a) - Math.max(0, z - hi)
    })
    if (Math.hypot(...by) < 4) return
    // 眼下在那个像素上的是同一高度的哪一点, 镜头就挪多少
    const c = at.clone().project(camera), r = canvas.getBoundingClientRect()
    const { origin: o, direction: n } = cast(r.left + (c.x + 1) / 2 * w + by[0], r.top + (1 - c.y) / 2 * h + by[1]), t = (at.y - o.y) / n.y
    if (!(t > 0) || t > controls.maxDistance * 2) return go(at)
    P.copy(o).addScaledVector(n, t)
    return go(controls.target.clone().add(at).sub(P))
  }
  // 面板打开、收起: 画面不跟着动, 只是别让选中的那件被压住
  function setCover({ right = 0, bottom = 0 } = {}) {
    if (right === cover.right && bottom === cover.bottom) return
    cover = { right, bottom }
    layoutDirty = true
    if (selected != null && arranger.on) bringIn(selected)
    wake()
  }
  // 画面正看着哪间房 (退远了看全屋时不算)
  function roomInView() {
    if (near()) for (const r of stage.recs.values()) if (r.isRoom && pointInPolygon(controls.target.x, controls.target.z, r.outline)) return r.id
    return null
  }
  const near = () => !homeView || camera.position.distanceTo(controls.target) < Math.min(7, homeView.dist * 0.72)
  function lookAtWalls() { stage.updateWalls(camera.position, controls.target, near()) }

  // ---------- 聚焦 ----------
  let request = 0                      // 新的聚焦会让旧的作废
  let focused = []                     // 正在给用户看的几个点, 挡在前面的东西要变淡
  let focusKeep = []

  function inTheWay() {
    const count = new Map(), each = (p) => (p.vital ? focused.length : 1)
    for (const p of focused) for (const id of stage.blockers(camera.position, p, focusKeep)) count.set(id, (count.get(id) || 0) + each(p))
    const out = new Set([...count].filter(([, n]) => n * 3 > focused.length).map(([id]) => id))
    // 东西没被挡, 但有件家具凑在镜头跟前占掉一大片画面 (柜子对面的电视、餐桌), 也淡掉
    const near = new Map(), reach = camera.position.distanceTo(controls.target) * 0.7
    for (const x of [-0.7, -0.23, 0.23, 0.7]) for (const y of [-0.7, 0, 0.7]) {
      const p = new THREE.Vector3(x, y, 0.5).unproject(camera).sub(camera.position).setLength(reach).add(camera.position)
      for (const id of stage.blockers(camera.position, p, focusKeep)) near.set(id, (near.get(id) || 0) + 1)
    }
    for (const [id, n] of near) if (n >= 3) out.add(id)
    return out
  }
  // 要找的东西一件都不能被挡 (vital); 其余的点挡掉一小半还可以接受
  const vital = (box) => Object.assign(box.getCenter(new THREE.Vector3()), { vital: true })
  function watchPoints(box) {
    const c = box.getCenter(new THREE.Vector3()), h = box.getSize(new THREE.Vector3()).multiplyScalar(0.35), top = box.max.y - 0.01
    return [c, [1, 1], [-1, 1], [1, -1], [-1, -1]].map((s) => (Array.isArray(s) ? new THREE.Vector3(c.x + h.x * s[0], top, c.z + h.z * s[1]) : s))
  }

  // 站在家具正面、稍微偏一点看过去; 从手边高度到低处, 俯角越来越大。
  function closeUp(rec, box) {
    const whole = stage.boundsOf(rec.id)
    const near = box.clone().expandByVector(new THREE.Vector3(0.5, 0.32, 0.5)).intersect(whole).union(box)
    const f = stage.frontOf(rec.id), front = Math.atan2(f.x, f.z)
    const c = box.getCenter(new THREE.Vector3()), off = c.clone().sub(whole.getCenter(new THREE.Vector3()))
    const lateral = off.x * Math.cos(front) - off.z * Math.sin(front)
    // 对开门的柜子, 中间那两扇门正好立在当中: 东西在哪半边就站到哪半边去看, 角度也别太斜
    const doors = rec.kind !== 'box' && rec.model.movers.some((m) => m.type === 'swing')
    const side = Math.abs(lateral) > 0.12 ? Math.sign(lateral) : wrapAngle(view().az - front) < 0 ? -1 : 1
    const swing = !doors ? 20 : Math.abs(lateral) > 0.12 ? 11 : 4
    const flat = catalogFor(rec.kind)?.placement === 'top'
    const el = rec.kind === 'box' ? 63 : stage.inDrawer(rec) ? 60 : rec.kind === 'washer' ? 50 : flat ? 36 : c.y > 1.5 ? 8 : c.y > 0.9 ? 16 : 26
    return framing(near, front + side * swing * RAD, el * RAD, arranger.on ? 1.6 : 1.3, c)          // 摆的时候四周还有把手
  }

  async function show(rec, box, my) {
    const room = rec.isRoom ? rec : rec.room
    focused = [...watchPoints(box), ...stage.highlighted.itemIds.filter((id) => stage.homeOfItem(id) === rec).map((id) => vital(stage.itemBounds(id)))]
    focusKeep = [rec.id]
    const inRoom = room && near() && pointInPolygon(controls.target.x, controls.target.z, room.outline)
    if (room && !inRoom && !rec.isRoom) {
      const b = stage.boundsOf(room.id)
      b.max.y = Math.min(b.max.y, b.min.y + 1.2)
      const f = stage.frontOf(rec.id)
      if (!await fly(framing(b, Math.atan2(f.x, f.z) * 0.5 + HOME_VIEW.az * 0.5, 42 * RAD), 850) || my !== request) return
    }
    await fly(rec.isRoom ? roomView(rec, box) : closeUp(rec, box), 950)
  }
  // 东西散在几处时站哪边看: 柜子只有正面才看得见里面, 就近转一点, 让尽量多的柜子正面朝着我们
  function bestSide(homes) {
    const fronts = homes.filter((r) => !r.isRoom && r.kind !== 'box' && catalogFor(r.kind)?.placement !== 'top').map((r) => stage.frontOf(r.id))
    let best = 0, most = -Infinity
    for (const deg of [0, -22, 22, -45, 45, -67, 67, -90, 90]) {
      const az = HOME_VIEW.az + deg * RAD
      const score = fronts.reduce((n, f) => n + THREE.MathUtils.clamp((f.x * Math.sin(az) + f.z * Math.cos(az)) * 2, -1, 1), 0) - Math.abs(deg) / 300
      if (score > most) { most = score; best = az }
    }
    return best
  }
  function roomView(rec, box) {
    const b = box.clone(); b.max.y = Math.min(b.max.y, b.min.y + 1.2)
    return framing(b, HOME_VIEW.az, 45 * RAD)
  }

  function beginHighlight(sel) {
    if (stage.setHighlight(sel)) dirty = true
    marksDirty = true
    pulseUntil = performance.now() + PULSE_MS
    refreshTags()
    wake()
  }
  function endFocus() {
    focused = []; focusKeep = []
    if (stage.setGhosts([])) dirty = true
  }

  async function focusItems(ids) {
    const my = ++request
    const list = (ids || []).filter((id) => stage.homeOfItem(id))
    endFocus()
    beginHighlight({ itemIds: list })
    if (!list.length) return false
    const homes = [...new Set(list.map((id) => stage.homeOfItem(id)))]
    if (homes.length === 1) return show(homes[0], boxOf(homes[0], list), my)
    // 东西散在好几处: 退远一点, 一眼看全; 要是已经占了大半个家, 不如直接看全景
    // 直接搁在房间里的东西东一件西一件, 逐件盯着; 装在同一个柜子里的看中间就够了
    focused = homes.flatMap((r) => (r.isRoom ? list.filter((id) => stage.homeOfItem(id) === r).map((id) => vital(stage.itemBounds(id))) : [vital(boxOf(r, list))]))
    focusKeep = homes.map((r) => r.id)
    const spots = homes.flatMap((r) => {
      const b = boxOf(r, list).expandByScalar(0.6)
      b.min.y = Math.max(0, b.min.y)
      if (!r.isRoom) b.max.y = Math.max(b.max.y, stage.boundsOf(r.id).max.y)
      return cornersOf(b)
    })
    // 画面有富余时朝屋子中间让一点, 少露屋外的空地; 让多了要找的东西会贴到画面边上
    const middle = new THREE.Box3().setFromPoints(spots).getCenter(new THREE.Vector3()).lerp(stage.bounds().getCenter(new THREE.Vector3()), 0.35)
    const az = bestSide(homes), to = framing(spots, az, 46 * RAD, 1.05, middle, 0.1)
    return fly(homeView && to.dist > homeView.dist * 0.66 ? wholeHome(az) : to, 1100)
  }
  const boxOf = (rec, ids) => { const b = new THREE.Box3(); for (const id of ids) if (stage.homeOfItem(id) === rec) stage.itemBounds(id, b); return b }
  async function focusLocation(id) {
    const my = ++request
    endFocus()
    beginHighlight({ locationId: id ?? null })
    const rec = stage.recs.get(id)
    if (!rec) return false
    return show(rec, stage.boundsOf(id), my)
  }
  function clearHighlight() {
    request++
    endFocus()
    if (stage.setHighlight({})) dirty = true
    pulseUntil = 0; marksDirty = true
    refreshTags()
    wake()
  }

  // ---------- 名字标签 ----------
  let tags = []
  // at: 房间名写在这个点上; 要找的东西传它的包围盒, 标签立在上方
  function addTag(cls, lines, at, when) {
    const el = document.createElement(cls === 'scene-tag-group' ? 'button' : 'div')
    el.className = `scene-tag ${cls}`
    for (const text of [].concat(lines)) { const row = document.createElement('span'); row.textContent = text; el.append(row) }
    tagLayer.append(el)
    const b = at.isBox3 ? at : null
    tags.push({ el, box: b, at: b ? new THREE.Vector3((b.min.x + b.max.x) / 2, b.max.y, (b.min.z + b.max.z) / 2) : at, when, hot: !!b, w: el.offsetWidth, h: el.offsetHeight })
    return el
  }
  function refreshTags() {
    layoutDirty = true
    tagLayer.replaceChildren()
    tags = []
    for (const r of stage.recs.values()) {
      if (!r.isRoom) continue
      r.mark ||= heart(r.outline)
      addTag('scene-tag-room', r.loc.name || '', new THREE.Vector3(r.mark[0], r.info.y + 0.02, r.mark[1]), (close) => !close && !focused.length && !arranger.picked)
    }
    const byHome = new Map()
    for (const id of stage.highlighted.itemIds) {
      const rec = stage.homeOfItem(id), item = rec?.items.find((i) => i.id === id)
      if (item) byHome.set(rec, [...(byHome.get(rec) || []), item])
    }
    for (const [rec, items] of byHome) {
      const names = new Map(items.map((i) => [i.name, i.id]))         // 同名的只标一次
      const list = [...names.keys()], ids = items.map((i) => i.id), single = (close) => close || byHome.size === 1
      const where = rec.isRoom ? boxOf(rec, ids) : stage.boundsOf(rec.id)   // 搁在房间里的, 标签跟着东西走, 别顶到天花板上
      // 一处就有好多样, 一件一张会摞成一座塔: 只说在哪、有几样, 名字盒子上印着
      if (list.length > 5) addTag('scene-tag-hot', `${rec.loc.name || ''} · ${list.length} 样`, where, single)
      else for (const [name, id] of names) addTag('scene-tag-hot', name, stage.itemBounds(id), single)
      if (byHome.size < 2) continue
      // 散在好几处的时候, 远看按"放在哪"归成一张; 点一下就走近
      const el = addTag('scene-tag-group', [rec.loc.name || '', list.length > 6 ? `${list.slice(0, 5).join('、')} 等 ${list.length} 样` : list.join('、')], where, (close) => !close)
      el.type = 'button'
      el.addEventListener('click', () => { show(rec, boxOf(rec, ids), ++request) })
    }
    const loc = stage.recs.get(stage.highlighted.locationId)
    if (loc && !loc.isRoom) addTag('scene-tag-hot', loc.loc.name || '', stage.boundsOf(loc.id), () => !arranger.on)
  }
  // 多边形里离边最远的点: L 形的房间, 名字也得落在屋里。
  function heart(poly) {
    const xs = poly.map((p) => p[0]), zs = poly.map((p) => p[1])
    const x0 = Math.min(...xs), x1 = Math.max(...xs), z0 = Math.min(...zs), z1 = Math.max(...zs)
    let best = [(x0 + x1) / 2, (z0 + z1) / 2], far = -1
    for (let i = 1; i < 16; i++) {
      for (let j = 1; j < 16; j++) {
        const x = x0 + (x1 - x0) * i / 16, z = z0 + (z1 - z0) * j / 16
        if (!pointInPolygon(x, z, poly)) continue
        const d = Math.min(...poly.map((a, k) => {
          const b = poly[(k + 1) % poly.length], ux = b[0] - a[0], uz = b[1] - a[1]
          const t = Math.max(0, Math.min(1, ((x - a[0]) * ux + (z - a[1]) * uz) / (ux * ux + uz * uz || 1)))
          return Math.hypot(x - a[0] - ux * t, z - a[1] - uz * t)
        }))
        if (d > far) { far = d; best = [x, z] }
      }
    }
    return best
  }
  // 俯视时顶面的远端在画面上更高, 标签要让到它上面去, 不然正好盖住东西
  function edge(b, h) {
    let y = Infinity
    for (const x of [b.min.x, b.max.x]) for (const z of [b.min.z, b.max.z]) { P.set(x, b.max.y, z).project(seen); if (P.z < 1) y = Math.min(y, (1 - P.y) / 2 * h) }
    return y
  }
  let taken = [0, 0]                   // 右上角按钮占的地方
  function placeTags() {
    const w = canvas.clientWidth - cover.right, W = canvas.clientWidth, h = canvas.clientHeight, close = homeView && near()
    const shown = []
    for (const t of tags) {
      P.copy(t.at).project(seen)
      const on = P.z < 1 && Math.abs(P.x) < 1.05 && Math.abs(P.y) < 1.05 && t.when(close)
      t.el.classList.toggle('on', on)
      if (!on) continue
      t.x = (P.x + 1) / 2 * W; t.y = (1 - P.y) / 2 * h
      if (t.hot) { t.y = Math.min(t.y, edge(t.box, h)); shown.push(t) } else t.el.style.transform = `translate(-50%, -50%) translate(${t.x.toFixed(1)}px, ${t.y.toFixed(1)}px)`
    }
    // 标签立在东西上方。挤在一起就把靠上的那张继续往上让, 下面拉一根线指回原处。
    shown.sort((a, b) => b.y - a.y)
    shown.forEach((t, i) => {
      t.left = Math.min(Math.max(t.x - t.w / 2, 4), Math.max(4, w - t.w - 4))
      t.bottom = Math.max(t.y - 6, t.h + 6)
      for (let k = 0; k < i; k++) {
        const o = shown[k]
        if (t.left < o.left + o.w + 4 && o.left < t.left + t.w + 4 && t.bottom > o.bottom - o.h - 4 && t.bottom - t.h < o.bottom + 4) { t.bottom = o.bottom - o.h - 4; k = -1 }
      }
      if (t.bottom - t.h < taken[1] && t.left + t.w > W - taken[0]) t.left = Math.max(4, W - taken[0] - t.w)
      t.el.style.transform = `translate(${t.left.toFixed(1)}px, ${(t.bottom - t.h).toFixed(1)}px)`
      t.el.style.setProperty('--stem', `${Math.max(0, t.y - t.bottom - 6).toFixed(1)}px`)
      t.el.style.setProperty('--stem-x', `${(t.x - t.left).toFixed(1)}px`)
    })
  }

  // ---------- 点选 ----------
  const ray = new THREE.Raycaster(), mouse = new THREE.Vector2()
  let down = null, hoverTimer = 0, hoverAt = null
  function cast(x, y) {
    const r = canvas.getBoundingClientRect()
    mouse.set((x - r.left) / r.width * 2 - 1, 1 - (y - r.top) / r.height * 2)
    ray.setFromCamera(mouse, camera)
    return ray.ray
  }
  const pickAt = (x, y) => { cast(x, y); return data && stage.pick(ray) }          // 屋子还没搭好, 什么都点不中
  // 抬起时才算点中, 而且手指几乎没动过 —— 触屏上转视角不会误选。
  const onDown = (e) => { down = e.isPrimary ? { x: e.clientX, y: e.clientY, t: e.timeStamp } : null }
  const onUp = (e) => {
    const d = down; down = null
    if (!d || arranger.on || !e.isPrimary || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 7 || e.timeStamp - d.t > 600) return
    onPick?.(pickAt(e.clientX, e.clientY))
  }
  const onMove = (e) => {
    if (e.pointerType !== 'mouse' || e.buttons) return
    hoverAt = [e.clientX, e.clientY]
    hoverTimer ||= setTimeout(() => {
      hoverTimer = 0
      if (!hoverAt || disposed) return
      let hit = pickAt(...hoverAt)
      if (arranger.on) hit = arranger.hover(hit, ...hoverAt); else canvas.style.cursor = hit ? 'pointer' : ''
      onHover?.(hit)
    }, 60)
  }
  const onLeave = () => { hoverAt = null; canvas.style.cursor = ''; onHover?.(null) }
  const onDouble = (e) => { const hit = pickAt(e.clientX, e.clientY); if (hit) onDoubleClick?.(hit) }
  canvas.addEventListener('pointerdown', onDown)
  canvas.addEventListener('pointerup', onUp)
  canvas.addEventListener('pointermove', onMove)
  canvas.addEventListener('pointerleave', onLeave)
  canvas.addEventListener('dblclick', onDouble)

  // ---------- 摆家具 ----------
  let selected = null, data = null, waiting = null         // waiting: 拖着的时候来的新数据, 等松手再换
  const redraw = () => { dirty = true; wake() }
  const arranger = createArranger({
    host, canvas, camera, seen, controls, stage, pickAt, cast, redraw,
    halt: () => flight?.stop(),
    restore: () => { if (waiting || data) setData(waiting || data) },
    idle: () => { if (waiting) setData(waiting) },
    onSelect: (id) => onSelect?.(id),
    onChange: (changes, step) => onArrange?.(changes, step),
    onDrag, onCancel,
  })

  // ---------- 尺寸 ----------
  let size = ''
  function resize() {
    const w = host.clientWidth, h = host.clientHeight
    if (!w || !h) return
    taken = corner?.() || taken
    const dpr = Math.min(window.devicePixelRatio || 1, touch ? 1.5 : 2), now = `${w}×${h}×${dpr}`
    if (now === size) return
    size = now
    const refit = homeView && Math.abs(view().dist - homeView.dist) < 1e-3
    camera.aspect = w / h
    camera.updateProjectionMatrix()
    pipeline.setSize(w, h, dpr)
    if (refit) fitAll(false)                 // 还停在全景视角: 画面变宽变窄, 重新取景
    dirty = true
    wake()
  }

  const onVisibility = () => { pageVisible = !document.hidden; if (pageVisible) resume(); else stop() }
  document.addEventListener('visibilitychange', onVisibility)
  const sizes = new ResizeObserver(resize), sight = new IntersectionObserver(([e]) => { inView = e.isIntersecting; if (inView) resume(); else stop() })
  sizes.observe(host); sight.observe(host)
  resize()

  // 只在第一次有东西、或者换了一个家的时候重新取景; 平时刷新数据不动用户的镜头。
  let shownHome, populated = false
  function setData(next) {
    if (arranger.dragging) { waiting = next; return }
    for (const _ of stage.build(next)) { /* 一口气做完 */ }
    built(next)
  }
  // 头一回要造的东西多, 一口气做完的话旧平板会整页一两秒点不动, 所以分成小块。搭好之前别的方法都先别调;
  // 中途被 dispose 了就返回 false
  async function load(next) {
    let until = performance.now() + SLICE_MS
    for (const _ of stage.build(next)) {
      if (performance.now() < until) continue
      await new Promise((r) => { setTimeout(r) })
      if (disposed) return false
      until = performance.now() + SLICE_MS
    }
    built(next)
    return true
  }
  function built(next) {
    data = next; waiting = null
    const sphere = stage.bounds().getBoundingSphere(new THREE.Sphere())
    if (!(sphere.radius > 0)) sphere.set(new THREE.Vector3(), 4)
    sphere.radius += 0.5
    pipeline.setBounds(sphere)
    const some = stage.recs.size > 0
    if ((some && !populated) || shownHome !== data.activeHomeId) fitAll(false)
    if ((some && !populated) || !compiling) compile()
    populated = some; shownHome = data.activeHomeId
    lookAtWalls()
    ghostsStale = focused.length > 0
    refreshTags()
    arranger.refresh()
    redraw()
  }

  return {
    setData, load,
    setOpenRooms(ids) { stage.setOpenRooms(ids); dirty = true; wake() },
    select(id) {
      selected = id ?? null
      stage.select(selected, arranger.on)
      arranger.select(selected)
      if (arranger.on && selected != null) bringIn(selected)
      marksDirty = true
      wake()
    },
    setEditable(on) { arranger.setOn(on); stage.select(selected, arranger.on); marksDirty = true; wake() },
    arranger, bringIn, lookDown, setCover, roomInView,
    setActive(on) { active = on; if (on) { resize(); resume() } else stop() },
    focusItems, focusLocation, clearHighlight, fitAll,
    resize, wake, pickAt, view, setView(v) { flight?.stop(); setView(v); wake() },
    // 眼下的视角。还停在全景就是 null: 画面大小变了要重新装满, 记下来反而不对
    get spot() {
      const v = view(), h = homeView
      return h && Math.abs(v.dist - h.dist) + Math.abs(wrapAngle(v.az - h.az)) + Math.abs(v.el - h.el) + v.target.distanceTo(h.target) < 0.01 ? null : v
    },
    get settled() { return drawn && !raf && !tweens.size && pipeline.done },
    stage, pipeline, canvas, camera, controls,
    dispose() {
      stop()
      disposed = true
      clearTimeout(hoverTimer)
      for (const t of [...tweens]) t.stop()
      sizes.disconnect(); sight.disconnect()
      document.removeEventListener('visibilitychange', onVisibility)
      arranger.dispose(); controls.dispose()
      stage.dispose(); labels.dispose(); pipeline.dispose()
      canvas.remove(); tagLayer.remove()
    },
  }
}
