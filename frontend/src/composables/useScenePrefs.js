// 3D 画面的几个开关, 和"现在看的是哪个家"。语音页和空间页共用一份, 只记在这台设备上。
import { computed, ref, watch } from 'vue'
import { isLowEndDevice } from './sceneLayout'

function kept(key, read, write = String) {
  let raw = null
  try { raw = localStorage.getItem(key) } catch {}
  const value = ref(read(raw))
  watch(value, (v) => { try { localStorage.setItem(key, write(v)) } catch {} })
  return value
}
const bit = (v) => (v ? '1' : '0')

const lowQuality = kept('storage.scene3d.lowQuality', (s) => (s === '0' || s === '1' ? s === '1' : isLowEndDevice()), bit)
const openAll = kept('storage.scene3d.openAll', (s) => s === '1', bit)
const chosenHome = kept('storage.activeHomeId', (s) => (s === 'all' ? s : +s || null))     // null = 没选过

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

  return { lowQuality, openAll, openRoomIds, homes, canPickHome, activeHomeId, pickHome, homeOf, reveal }
}
