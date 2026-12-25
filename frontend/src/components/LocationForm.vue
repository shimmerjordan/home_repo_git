<script setup>
// 一个位置的全部属性。长度按厘米填, 存的是米; 宽和深说的是站在家具正面看到的, 和 3D 画面里标的数字一致。
// 空间页放在右侧栏, 改一样存一样 (live), 靠撤销反悔; 物品页放在侧滑面板里, 改完一起保存。
import { computed, nextTick, ref, watch } from 'vue'
import { copyText } from '../composables/browser'
import { sceneOf } from '../composables/pieces'
import { KIND_OPTIONS, catalogFor, effectiveGeometry, kindLabel, levelUsage, ownColor, tierable } from '../composables/sceneLayout'
import { compact, plainTiers } from '../composables/tiers'
import { notify } from '../composables/useToast'
import Icon from './Icon.vue'
import StorageEditor from './StorageEditor.vue'

const props = defineProps({
  loc: { type: Object, required: true },
  locations: { type: Array, default: () => [] },
  save: { type: Function, required: true },          // async ([{ id, ...要改的 }], step) → 存上没有。第一条是它自己, 后面是跟着变的
  live: Boolean,
})
const emit = defineEmits(['duplicate', 'remove'])

const scene = computed(() => sceneOf(props.locations))
const shown = computed(() => scene.value.loc(props.loc.id) || props.loc)       // 画出来的样子: 补齐了坐标, 按名字认了类型
const look = computed(() => scene.value.look(props.loc.id))
const find = (id) => scene.value.loc(id)
const kindOf = (l) => l.shape || l.kind
const geoOf = (l) => effectiveGeometry({ ...l, kind: kindOf(l) })
const isRoomy = (l) => l.kind === 'room' || l.kind === 'home'
const cm = (m) => Math.round(m * 1000) / 10
const mod = (deg) => ((Math.round(deg * 10) / 10) % 360 + 360) % 360

const NUMBERS = ['w', 'd', 'h', 'y', 'turned', 'levels']
function read() {
  const g = geoOf(shown.value), p = look.value || { ...g, floor: 0, turned: g.rot }
  return {
    name: props.loc.name, kind: kindOf(shown.value), parent_id: props.loc.parent_id ?? null, note: props.loc.note || '',
    w: cm(p.w), d: cm(p.d), h: cm(p.h), y: cm(p.y - p.floor), turned: mod(p.turned), levels: g.levels,
    tiers: g.tiers ? JSON.stringify(g.tiers) : '', level: g.level, slot: g.slot, color: ownColor(props.loc) || '',
  }
}
const start = ref(read())
const form = ref({ ...start.value })
const saving = ref(false)
const changed = (k) => form.value[k] !== start.value[k]
const dirty = computed(() => Object.keys(start.value).some(changed))
let remap = (n) => n                                 // 拆过、删过层: 原来第几层的东西现在算第几层
// 别处改了它 (在画面里拖、撤销): 用户没动过的栏目跟着变, 正在填的留着。done = 刚存好的那一份, 也算没动过
function sync(done = {}) {
  const now = read()
  for (const k in now) if (!changed(k) || form.value[k] === done[k]) form.value[k] = now[k]
  start.value = now
}
function reset() { start.value = read(); form.value = { ...start.value }; remap = (n) => n }
watch(() => [props.loc.id, props.locations], ([id], [old]) => (id === old ? sync() : reset()))
defineExpose({ dirty })

// ---- 哪些栏目有意义 ----
const isRoom = computed(() => form.value.kind === 'room')
const isHome = computed(() => form.value.kind === 'home')
const parent = computed(() => find(form.value.parent_id))
const inFurniture = computed(() => !!parent.value && !isRoomy(parent.value))
const hostGeo = computed(() => (inFurniture.value ? geoOf(parent.value) : null))
const cells = computed(() => hostGeo.value?.tiers?.[form.value.level - 1]?.cols || 1)
const drawn = computed(() => props.loc.geometry?.polygon?.length >= 3)
const moving = computed(() => changed('parent_id'))       // 换了地方, 位置和朝向都要重新自动找
const guess = computed(() => (shown.value.shape && form.value.kind === shown.value.shape ? kindLabel(shown.value.shape) : ''))

const parents = computed(() => {
  const below = new Set([props.loc.id])
  for (let grew = true; grew;) {
    grew = false
    for (const l of props.locations) if (below.has(l.parent_id) && !below.has(l.id)) { below.add(l.id); grew = true }
  }
  return props.locations.filter((l) => !below.has(l.id)).sort((a, b) => a.full_path.localeCompare(b.full_path, 'zh', { numeric: true }))
})
const groups = ['空间', '能放东西', '家具家电'].map((name) => ({ name, options: KIND_OPTIONS.filter((o) => o.group === name) }))

const crowded = computed(() => {
  if (!(hostGeo.value?.levels >= 2) || !form.value.level || cells.value > 1) return ''
  const { used, kids } = levelUsage(props.locations, form.value.parent_id, form.value.level)
  const need = used + (kids.some((k) => k.id === props.loc.id) ? 0 : form.value.w / 100), room = hostGeo.value.w
  return need > room + 0.005 ? `这一层宽 ${cm(room)} 厘米，全放下要 ${cm(need)} 厘米，放不下` : ''
})

// ---- 收纳空间 ----
const spec = computed(() => ({ kind: form.value.kind, name: form.value.name, w: form.value.w / 100, h: form.value.h / 100, y: form.value.y / 100, levels: form.value.levels }))
const tiers = computed(() => {
  if (!form.value.tiers) return plainTiers(spec.value)
  const list = JSON.parse(form.value.tiers), k = spec.value.h / list.reduce((n, t) => n + t.h, 0)
  return list.map((t) => ({ ...t, h: t.h * k }))
})
// 冰箱这类只能说有几层; 收纳箱里本来分了层的也还能改
const counted = computed(() => !isRoom.value && !isHome.value && !tierable(form.value.kind) && (form.value.kind === 'fridge' || form.value.levels >= 2))
function setTiers(next, { step = '', level } = {}) {
  const kept = compact(next, spec.value)
  Object.assign(form.value, { tiers: kept ? JSON.stringify(kept) : '', levels: next.length })
  if (level) { const before = remap; remap = (n) => level(before(n)) }
  if (props.live) commit(`tier-${step || Date.now()}`)
}

// ---- 朝向: 箭头是画面上正面朝哪边 ----
const DIRECTIONS = [[0, 'down', '朝下'], [90, 'left', '朝左'], [180, 'up', '朝上'], [270, 'right', '朝右']]
const base = computed(() => (look.value ? look.value.rot - look.value.turned : 0))
function face(deg) { form.value.turned = mod(deg - base.value); if (props.live) commit('turn') }

// ---- 改动 ----
function moveTo(id) { Object.assign(form.value, { parent_id: id, level: 0, slot: 0 }) }
// 尺寸没量过 (还是旧类型的默认值), 换类型时就跟着换成新类型的默认值
function retype(kind) {
  const own = props.loc.geometry || {}, was = effectiveGeometry({ kind: form.value.kind }), next = effectiveGeometry({ kind })
  for (const k of ['w', 'h', 'd']) if (!own[k] || form.value[k] === cm(was[k])) form.value[k] = cm(next[k])
  if (!own.levels || form.value.levels === was.levels || !tierable(kind)) form.value.levels = next.levels
  if (!tierable(kind)) form.value.tiers = ''
  form.value.kind = kind
}

// 要存的几条。没填过的尺寸、坐标留空, 继续由程序按类型和名字来定
function changes() {
  const f = form.value, id = props.loc.id, own = props.loc.geometry || {}, patch = {}, geo = {}, size = {}
  for (const k of ['name', 'note', 'kind', 'parent_id']) if (changed(k)) patch[k] = f[k]
  if ('name' in patch) patch.name = patch.name.trim()
  for (const k of ['w', 'h', 'd']) if (changed(k)) size[k] = Math.max(0.05, f[k] / 100)
  if (changed('y')) size.y = Math.max(0, f.y / 100)
  if (changed('turned')) size.turned = f.turned
  if (changed('levels') || changed('tiers')) Object.assign(geo, { levels: Math.max(0, Math.round(f.levels)), tiers: f.tiers ? JSON.parse(f.tiers) : undefined })
  if (changed('color')) geo.color = f.color || undefined
  if (patch.kind) geo.plain = /^(box|other)$/.test(f.kind) || undefined

  let list = [{ id }]
  if (moving.value || (patch.kind && shown.value.auto)) {
    // 坐标是相对上一级的, 换了地方就作废; 本来就是自动摆的, 换了类型也重新找地方
    const { x, y, z, rot, faced, level, slot, ...kept } = own
    if (own.w) kept.w = f.w / 100
    if (own.d) kept.d = f.d / 100
    const { y: up, turned, ...rest } = size
    list[0].geometry = { ...kept, ...rest, ...(up != null && !moving.value && { y: up }), ...(moving.value && f.level && { level: f.level, slot: f.slot || 0 }) }
  } else {
    for (const k of ['level', 'slot']) if (changed(k)) geo[k] = f[k]
    if (Object.keys(size).length) list = scene.value.reshape(id, size)
  }
  if (Object.keys(geo).length || list[0].geometry) list[0].geometry = { ...(list[0].geometry || own), ...geo }
  Object.assign(list[0], patch)
  // 层数、层号变了, 放在里面的盒子跟着换层
  if (changed('levels') || changed('tiers')) {
    for (const l of props.locations) {
      const was = +l.geometry?.level || 0, is = l.parent_id === id && was ? Math.min(remap(was), Math.max(1, f.levels)) : was
      if (is !== was) list.push({ id: l.id, geometry: { ...l.geometry, level: is, slot: 0 } })
    }
  }
  return list
}
async function commit(step = '') {
  for (const k of NUMBERS) if (!Number.isFinite(form.value[k])) form.value[k] = start.value[k]
  if (!form.value.name.trim()) form.value.name = start.value.name
  if (!dirty.value) return true
  const mine = { ...form.value }, list = changes()
  remap = (n) => n
  const ok = await props.save(list, step)
  await nextTick()                                   // 新数据这时候才传进来
  if (ok) sync(mine)
  return ok
}
async function submit() {
  if (props.live || saving.value) return             // 按回车时先来一次 change, 那会儿就存过了
  saving.value = true
  try { await commit() } finally { saving.value = false }
}

const copied = ref(false)
async function copyId() {
  copied.value = await copyText(props.loc.uuid)
  if (copied.value) setTimeout(() => { copied.value = false }, 1500)
  else notify('浏览器不让复制', { kind: 'error' })
}
</script>

<template>
  <form class="space-y-4" @submit.prevent="submit" @change="live && commit()">
    <label class="block"><span class="field">名称</span><input v-model="form.name" class="input" required maxlength="128" /></label>

    <div class="grid grid-cols-2 gap-3">
      <label class="block"><span class="field">类型</span>
        <select class="input" :value="form.kind" @change="retype($event.target.value)">
          <optgroup v-for="g in groups" :key="g.name" :label="g.name">
            <option v-for="o in g.options" :key="o.value" :value="o.value">{{ o.label }}</option>
          </optgroup>
        </select>
      </label>
      <label class="block"><span class="field">放在</span>
        <select class="input" :value="form.parent_id ?? ''" @change="moveTo($event.target.value ? +$event.target.value : null)">
          <option value="">最外层</option>
          <option v-for="p in parents" :key="p.id" :value="p.id">{{ p.full_path }}</option>
        </select>
      </label>
      <p v-if="guess" class="hint col-span-2 -mt-1">按名字认成了{{ guess }}。不对的话改类型就行。</p>
    </div>

    <div v-if="hostGeo?.levels >= 2" class="grid grid-cols-2 gap-3">
      <label class="block"><span class="field">第几层</span>
        <select v-model.number="form.level" class="input" @change="form.slot = 0">
          <option :value="0">自动</option>
          <option v-for="n in hostGeo.levels" :key="n" :value="n">第 {{ n }} 层{{ n === 1 ? '（最下）' : n === hostGeo.levels ? '（最上）' : '' }}</option>
        </select>
      </label>
      <label class="block"><span class="field">左起第几{{ cells > 1 ? '格' : '个' }}</span>
        <select v-model.number="form.slot" class="input" :disabled="!form.level">
          <option :value="0">自动</option>
          <option v-for="n in cells > 1 ? cells : Math.max(8, form.slot)" :key="n" :value="n">{{ n }}</option>
        </select>
      </label>
      <p v-if="crowded" class="col-span-2 -mt-1 text-[13px] text-amber-800">{{ crowded }}</p>
    </div>

    <fieldset v-if="!isHome">
      <legend class="field">尺寸（厘米）</legend>
      <div class="grid grid-cols-3 gap-2">
        <label v-for="[k, label] in [['w', '宽'], ['d', '深'], ['h', '高']]" :key="k" class="relative block">
          <span class="unit">{{ label }}</span>
          <input v-model.number="form[k]" class="input !pr-1 pl-8 tabular-nums" type="number" inputmode="decimal" min="5" step="any" :disabled="drawn && k !== 'h'" />
        </label>
        <label v-if="!isRoom && !inFurniture && !moving" class="relative col-span-2 block">
          <span class="unit">离地高度</span>
          <input v-model.number="form.y" class="input !pr-1 pl-[76px] tabular-nums" type="number" inputmode="decimal" min="0" step="any" />
        </label>
        <label v-if="counted" class="relative block">
          <span class="unit">层</span>
          <input v-model.number="form.levels" class="input !pr-1 pl-8 tabular-nums" type="number" inputmode="numeric" min="0" max="20" step="1" aria-label="层数" />
        </label>
      </div>
      <p v-if="drawn" class="hint mt-1.5">这个房间是画出来的，形状在平面图里拖墙角来改。</p>
    </fieldset>

    <fieldset v-if="tierable(form.kind)">
      <legend class="field">收纳空间（每层高度，厘米）</legend>
      <StorageEditor :key="loc.id" :tiers="tiers" :width="Math.max(0.1, spec.w)" @change="setTiers" />
    </fieldset>

    <div v-if="!isHome && !isRoom && !inFurniture && !moving">
      <span id="facing" class="field">正面朝向</span>
      <div class="seg" role="group" aria-labelledby="facing">
        <button v-for="[deg, icon, label] in DIRECTIONS" :key="deg" type="button" class="px-3.5" :aria-label="label" :title="label" :aria-pressed="mod(form.turned + base) === deg" @click="face(deg)">
          <Icon :name="icon" :size="18" />
        </button>
      </div>
    </div>

    <label class="block"><span class="field">备注</span><textarea v-model="form.note" class="input" rows="2"></textarea></label>

    <details class="group">
      <summary class="link inline-flex cursor-pointer items-center gap-1 py-1 text-sm"><Icon name="right" :size="14" class="transition-transform group-open:rotate-90" />颜色和编号</summary>
      <div class="mt-2 space-y-3">
        <div v-if="!isHome" class="flex items-center gap-3">
          <label class="flex items-center gap-2 text-sm text-slate-700">颜色
            <input type="color" class="h-9 w-12 cursor-pointer rounded-lg border border-slate-300 bg-white p-1" :value="form.color || '#c9a77c'" @input="form.color = $event.target.value" />
          </label>
          <button v-if="form.color" type="button" class="link text-sm" @click="form.color = ''; live && commit()">用回原色</button>
          <span v-else class="hint">现在是材质本来的颜色</span>
        </div>
        <label v-if="!isHome" class="flex items-center gap-2 text-sm text-slate-700">旋转角度
          <input v-model.number="form.turned" class="input !w-24 tabular-nums" type="number" step="any" /> 度
        </label>
        <button v-if="loc.uuid" type="button" class="link flex items-center gap-1.5 text-left font-mono text-xs" @click="copyId">
          <Icon :name="copied ? 'check' : 'copy'" :size="14" />{{ loc.uuid }}
        </button>
      </div>
    </details>

    <div v-if="live" class="flex items-center gap-2 border-t border-slate-200 pt-3">
      <button v-if="!isRoom && !isHome" type="button" class="btn btn-secondary" @click="emit('duplicate')"><Icon name="copy" :size="18" />复制一件</button>
      <button type="button" class="btn btn-danger ml-auto" @click="emit('remove')"><Icon name="trash" :size="18" />删除</button>
    </div>
    <div v-else class="sticky bottom-0 -mx-1 flex items-center gap-2 bg-white px-1 py-3">
      <button class="btn btn-primary" :disabled="!dirty || saving || !form.name.trim()">{{ saving ? '正在存…' : '保存' }}</button>
      <button v-if="dirty" type="button" class="btn btn-ghost" @click="reset">放弃修改</button>
      <button type="button" class="btn btn-danger ml-auto" @click="emit('remove')"><Icon name="trash" :size="18" />删除</button>
    </div>
  </form>
</template>

<style scoped>
.unit { @apply pointer-events-none absolute inset-y-0 left-3 flex items-center text-sm text-slate-500; }
</style>
