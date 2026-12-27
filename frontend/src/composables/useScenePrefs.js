// 3D 画面的几个开关, 和"现在看的是哪个家"。语音页和空间页共用一份, 只记在这台设备上。
import { computed, ref, watch } from 'vue'
import { isTouch, isWeak } from './device'
import { createGuard } from './sceneGuard'
import { logEvent } from './useClientLog'

function kept(key, read, write = String) {
  let raw = null
  try { raw = localStorage.getItem(key) } catch {}
  const value = ref(read(raw))
  watch(value, (v) => { try { localStorage.setItem(key, write(v)) } catch {} })
  return value
}
const bit = (v) => (v ? '1' : '0')

const weak = isWeak()
const lowQuality = kept('storage.scene3d.lowQuality', (s) => (s === '0' || s === '1' ? s === '1' : weak), bit)
const openAll = kept('storage.scene3d.openAll', (s) => s === '1', bit)
const chosenHome = kept('storage.activeHomeId', (s) => (s === 'all' ? s : +s || null))     // null = 没选过

// 3D 要不要自己打开: 旧设备等人点; 省电画质也把页面拖垮过的, 哪种设备都等人点, 直到有一次撑住了。
let store = null
try { store = window.localStorage } catch {}
const touch = isTouch()
const guard = createGuard(store, { on: touch })
const held = kept('storage.scene3d.held', (s) => s === '1', bit)
const NAMES = { full: '完整画质', lite: '省电画质' }
if (guard.fell) logEvent('error', `上次打开 3D 时页面没了: ${NAMES[guard.fell]}, 停在「${guard.where}」`)
if (guard.fell === 'full') lowQuality.value = true
if (guard.fell === 'lite') held.value = true
const autoScene = !weak && !held.value

export function useScenePrefs(locations) {
  const byId = computed(() => new Map(locations.value.map((l) => [l.id, l])))
  function homeOf(id) {
    for (let l = byId.value.get(id), n = 0; l && n < 50; l = byId.value.get(l.parent_id), n++) if (l.kind === 'home') return l.id
    return null
  }

  const homes = computed(() => locations.value.filter((l) => l.kind === 'home'))
  const homeless = computed(() => locations.value.some((l) => l.kind !== 'home' && homeOf(l.id) == null))
  // 只有一个家、东西又都在里面, 就没什么可选的
  const canPickHome = computed(() => homes.value.length > 1 || (homes.value.length === 1 && homeless.value))
  // null = 全部。有房间还没归进任何一个家时默认看全部, 不然它们会凭空消失。
  const activeHomeId = computed(() => {
    if (!canPickHome.value || chosenHome.value === 'all') return null
    if (homes.value.some((h) => h.id === chosenHome.value)) return chosenHome.value
    return homeless.value ? null : homes.value[0].id
  })
  const pickHome = (id) => { chosenHome.value = id ?? 'all' }

  // 要看的东西在别的家里: 先切过去, 不然画面上根本没有它。
  function reveal(locationIds) {
    if (activeHomeId.value == null) return
    const at = new Set(locationIds.filter((id) => byId.value.has(id)).map(homeOf))
    if (at.size > 1) pickHome(null)
    else if (at.size && !at.has(activeHomeId.value)) pickHome([...at][0])
  }

  const openRoomIds = computed(() => (openAll.value ? locations.value.filter((l) => l.kind === 'room').map((l) => l.id) : []))

  return { lowQuality, held, autoScene, openAll, openRoomIds, homes, canPickHome, activeHomeId, pickHome, homeOf, reveal }
}

// 画面那边用
let drawing = null                        // 现在占着内存的那个画面, 调它就让出来
export const sceneCare = {
  eased: guard.fell === 'full',           // 上次完整画质把页面拖垮了, 这次是降了档打开的
  // 准备开画了。平板、手机和省电画质: 语音页和空间页只留最后看的那个画面, 不占两份内存
  open(close) {
    if (touch || lowQuality.value) { if (drawing !== close) drawing?.(); drawing = close }
    const level = lowQuality.value ? 'lite' : 'full'
    return guard.start(level, ({ first, done }) => {
      if (level === 'lite') held.value = false
      logEvent('info', `3D 打开了: ${NAMES[level]}, 第一张图 ${first} 毫秒, 画完 ${done} 毫秒`)
    })
  },
  ease() { lowQuality.value = true },     // 完整画质太吃力, 换成省电的
}
