<script setup>
// 语音页: 左边说话、看结果, 右边在家里把东西指出来。一次对话怎么一步步走在 useVoiceSession 里。
import { computed, defineAsyncComponent, h, nextTick, ref, watch } from 'vue'
import { shortPath } from '../composables/places'
import { isLowEndDevice } from '../composables/sceneLayout'
import { useInventoryStore } from '../composables/useInventoryStore'
import { useNav } from '../composables/useNav'
import { useScenePrefs } from '../composables/useScenePrefs'
import { api } from '../api'
import { fail, notify } from '../composables/useToast'
import { useVoiceSession } from '../composables/useVoiceSession'
import Icon from './Icon.vue'
import ItemQuickActions from './ItemQuickActions.vue'
import OperationResults from './OperationResults.vue'
import PhrasesSheet from './PhrasesSheet.vue'
import PlanReview from './PlanReview.vue'
import TodoList from './TodoList.vue'
import Waveform from './Waveform.vue'

const Scene3D = defineAsyncComponent({
  loader: () => import('./Scene3D.vue'),
  loadingComponent: { render: () => h('div', { class: 'skeleton h-full' }) },
  delay: 0,
})
const FEW = 8                  // 结果先列这么多件

const props = defineProps({
  settings: { type: Object, default: null },
  refreshKey: { type: [String, Number], default: 0 },
})
const emit = defineEmits(['saved'])           // 改了设置里的东西, 要重新读一遍
const { nav, go } = useNav()
const store = useInventoryStore()

// ---- 数据 ----
const locations = ref([])
const items = ref([])
const ready = ref(false)
const byId = computed(() => new Map(items.value.map((i) => [i.id, i])))
let loaded = null
function load(force = false) {
  loaded = store.loadAll(force)
    .then(([locs, its]) => { locations.value = locs; items.value = its; ready.value = true })
    .catch((e) => fail('读取失败', e))
}
load()
watch(() => props.refreshKey, () => load())

// ---- 对话 ----
const {
  phase, wakeOn, quiet, caption, transcript, asked, heardAnswer, autoLeft, result, errorMsg, micError, history,
  secure, canListen, canWake, wakeWords, wakeHeard, meter,
  pressMic, toggleWake, toggleQuiet, ask, applied, answer, stop, clear,
} = useVoiceSession(props, {
  onChanged: store.invalidate,
  onWake: () => { if (nav.tab !== 'voice') go('voice') },
})
const confirming = computed(() => phase.value.startsWith('confirm'))
const resting = computed(() => phase.value === 'idle' || phase.value === 'speaking')      // 点一下就开始听
const headline = computed(() => ({
  command: caption.value || '在听，请说',
  processing: '正在想…',
  speaking: '正在回答',
}[phase.value] || (wakeOn.value ? `叫“${wakeWords.value[0]}”，或点一下说话` : '点一下，说要找什么、放什么')))
const canSpeak = computed(() => props.settings?.voice?.tts_enabled !== false)

const draft = ref('')
const box = ref(null)
function send() {
  const text = draft.value.trim()
  if (!text) return
  draft.value = ''
  ask(text)
}
async function rewrite(text) {         // 放回输入框里改几个字再发
  stop()
  draft.value = text
  await nextTick()
  box.value?.focus()
}

// 没有结果时给几句能直接点的。自己定过就用自己的; 自动出的都只是查, 不会改数据。
const phrases = computed(() => props.settings?.voice?.phrases || [])
const examples = computed(() => {
  if (phrases.value.length) return phrases.value
  const inside = new Map()
  for (const i of items.value) if (i.quantity) inside.set(i.location_id, (inside.get(i.location_id) || 0) + 1)
  const names = locations.value.map((l) => l.name)
  const [spot] = locations.value
    .filter((l) => inside.get(l.id) >= 3 && names.indexOf(l.name) === names.lastIndexOf(l.name))
    .sort((a, b) => inside.get(b.id) - inside.get(a.id))
  const thing = items.value.find((i) => i.quantity && i.location_id)
  return ['我摔倒了', '我要骑车了', spot && `${spot.name}里有什么`, thing && `${thing.name}在哪`].filter(Boolean)
})
const editing = ref(false)
function phrasesSaved() { editing.value = false; emit('saved') }
async function keep(text) {
  try {
    await api.updateSettings({ voice: { phrases: [text, ...examples.value] } })
    notify('加到“可以这样说”了')
    emit('saved')
  } catch (e) { fail('没加上', e) }
}
const earlier = computed(() => history.value.filter((q) => q.text !== result.value?.question))

// ---- 结果 ----
const expanded = ref(false)            // 列全部
const openRow = ref('')                // 展开操作的那一行
const isPlan = computed(() => result.value?.stage === 'plan')
const steps = computed(() => {
  const ops = result.value?.operations || []
  return !isPlan.value && ops.some((o) => o.intent !== 'find' && (ops.length > 1 || o.executed)) ? ops : []
})
// 下面逐条列了的, 这里就不重复念稿
const said = computed(() => {
  const ok = steps.value.filter((o) => o.executed).length
  const rest = steps.value.length - ok
  if (!ok) return result.value.speech
  return rest ? `办好了 ${ok} 条，${rest} 条没动` : ok > 1 ? `办好了 ${ok} 条` : '办好了'
})
const found = computed(() => {
  const r = result.value
  if (!r || isPlan.value || steps.value.length) return []
  return r.recommendations?.length ? r.recommendations : r.candidates || []
})
const shown = computed(() => (expanded.value || found.value.length <= FEW + 1 ? found.value : found.value.slice(0, FEW)))
// 需要 → 位置 → 物品。查找和列出没有"需要"这一层。
const groups = computed(() => {
  const needs = new Map()
  const told = new Map((result.value?.candidates || []).map((c) => [c.item_id, c]))
  for (const f of shown.value) {
    const item = byId.value.get(f.item_id)          // 刚在别处登记的, 这边还没读到, 先用接口给的名字和位置
    const c = told.get(f.item_id) || f
    const need = f.need || ''
    const path = shortPath(item ? item.location_path : c.location_path, locations.value)
    const spot = item?.location_id || path
    if (!needs.has(need)) needs.set(need, new Map())
    if (!needs.get(need).has(spot)) needs.get(need).set(spot, { id: item?.location_id || 0, path, rows: [] })
    needs.get(need).get(spot).rows.push({ key: `${need}/${f.item_id}`, id: f.item_id, name: item?.name || c.item_name, purpose: f.purpose, quantity: item?.quantity })
  }
  return [...needs].map(([need, spots]) => ({ need, spots: [...spots.values()] }))
})
const missing = computed(() => (result.value?.missing || []).map((m) => m.name).join('、'))

// ---- 在 3D 里指出来 ----
const scene = ref(null)
const stage = ref(null)
const lit = ref([])
const { lowQuality, openRoomIds, activeHomeId, reveal } = useScenePrefs(locations)
// 旧设备(如 iPad 2019)上 three.js 那一坨又大又慢, 打开语音页先不加载 3D,
// 等用户真要看位置时再挂上。会话内记住, 刷新后仍旧按需。
const sceneOn = ref(!isLowEndDevice())
let sceneQueued = null
watch(scene, (s) => { if (s && sceneQueued) { const work = sceneQueued; sceneQueued = null; work(s) } })
function withScene(work) {                 // 要动 3D 的入口都走这里: 没挂载就先挂载, 挂好再补做
  if (scene.value) { work(scene.value); return }
  sceneOn.value = true
  sceneQueued = work
}

function targets(r) {
  if (r.recommendations?.length) return r.recommendations.map((x) => x.item_id)
  const ops = r.operations || []
  if (r.stage === 'plan') return ops.map((o) => (o.pending ? Number(/^i:(\d+)$/.exec(o.selected)?.[1]) : o.item_id))
  const changed = ops.filter((o) => o.executed && o.intent !== 'find')
  if (changed.length) return changed.map((o) => o.item_id)
  const all = r.candidates || []
  return (r.intent === 'list' || ops.length > 1 ? all : all.filter((c) => c.item_name === all[0].item_name)).map((c) => c.item_id)
}
watch(result, async (r) => {
  expanded.value = false
  openRow.value = ''
  if (!r) {
    if (lit.value.length) { lit.value = []; scene.value?.fitAll() }
    return
  }
  if (r.executed) await nextTick()        // 刚标过脏, App 会让 load() 重拉
  else load(true)                         // 别的手机上、群里可能刚动过
  await loaded
  if (result.value !== r) return
  const ids = targets(r).filter((id) => byId.value.has(id))
  reveal(ids.map((id) => byId.value.get(id).location_id))
  lit.value = []
  await nextTick()
  lit.value = ids
})

async function corrected(itemId) {      // 改到另一件上了, 3D 里也改指那件
  store.invalidate()
  if (!itemId) return
  await nextTick(); await loaded
  if (!byId.value.has(itemId)) return
  reveal([byId.value.get(itemId).location_id])
  lit.value = [itemId]
}
async function look(work) {            // 窄屏上 3D 可能在屏幕外面
  await nextTick()
  stage.value?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  withScene(work)
}
function openItem(row) {
  openRow.value = openRow.value === row.key ? '' : row.key
  if (!openRow.value) return
  reveal([byId.value.get(row.id)?.location_id])
  nextTick(() => withScene((s) => s.focusItems([row.id])))
}
function lookAt(spotId) {
  if (!spotId) return
  reveal([spotId])
  look((s) => s.focusLocation(spotId))
}
</script>

<template>
  <div class="voice">
    <!-- 说话 -->
    <section class="card p-4">
      <template v-if="confirming">
        <p class="hint">{{ phase === 'confirm-text' ? '你说的是' : '要这样做吗' }}</p>
        <div class="mt-1 flex items-start gap-2">
          <p class="min-w-0 flex-1 break-words text-xl font-semibold leading-8 text-slate-900" role="status">{{ phase === 'confirm-text' ? transcript : asked.prompt }}</p>
          <button v-if="phase === 'confirm-text'" type="button" class="btn btn-ghost btn-icon flex-none" aria-label="改几个字" @click="rewrite(transcript)"><Icon name="edit" /></button>
        </div>
        <p class="hint mt-1">{{ phase === 'confirm-text' ? `${autoLeft} 秒后自动发送，说“取消”可以停下` : asked.detail }}</p>
        <p v-if="heardAnswer" class="hint mt-1">听到：{{ heardAnswer }}</p>
        <div class="mt-4 flex flex-wrap justify-end gap-2">
          <button type="button" class="btn btn-ghost" @click="answer('no')">取消</button>
          <button v-if="canListen" type="button" class="btn btn-secondary" @click="answer('wake')">重说</button>
          <button type="button" class="btn btn-primary" @click="answer('yes')">{{ phase === 'confirm-text' ? '发送' : '确认' }}</button>
        </div>
      </template>

      <template v-else>
        <div v-if="canListen || phase !== 'idle'" class="mb-4 flex items-center gap-4">
          <button type="button" class="mic" :class="{ busy: !resting }" :aria-label="resting ? '开始说话' : phase === 'command' ? '说完了' : '停止'" @click="canListen ? pressMic() : stop()">
            <Icon v-if="resting" name="mic" :size="30" />
            <span v-else class="h-[22px] w-[22px] rounded-[5px] bg-current" />
          </button>
          <div class="min-w-0 flex-1">
            <p class="break-words text-lg font-semibold leading-7 text-slate-900" :role="caption ? undefined : 'status'">{{ headline }}</p>
            <Waveform v-if="phase === 'command'" :meter="meter" class="mt-1" />
            <p v-else-if="phase === 'speaking'" class="hint">点一下接着问</p>
            <p v-else-if="phase !== 'idle'" class="hint">点一下就停</p>
            <p v-else-if="micError" class="text-[13px] leading-5 text-red-700" role="alert">{{ micError }}</p>
            <p v-else class="hint">{{ wakeOn && wakeHeard ? `听到：${wakeHeard}` : '说完会自己停' }}</p>
          </div>
        </div>
        <form class="flex gap-2" @submit.prevent="send">
          <input ref="box" v-model="draft" class="input flex-1" enterkeyhint="send" autocomplete="off" placeholder="也可以打字，比如：充电宝放进卧室抽屉" aria-label="打字问" />
          <button type="submit" class="btn btn-icon flex-none" :class="canListen ? 'btn-secondary' : 'btn-primary'" :disabled="!draft.trim()" aria-label="发送"><Icon name="send" /></button>
        </form>
        <p v-if="!canListen && phase === 'idle'" class="hint mt-2">
          <template v-if="!secure">现在的地址不是 https，浏览器不让用麦克风。打字一样能用；想说话，<button type="button" class="link" @click="go('settings', { view: 'https' })">装一下局域网证书</button>。</template>
          <template v-else>这个浏览器没有自带的语音识别。打字一样能用；想说话，<button type="button" class="link" @click="go('settings', { view: 'voice' })">换一种识别方式</button>。</template>
        </p>
        <div v-if="canWake || canSpeak" class="mt-2 flex flex-wrap items-center gap-x-5">
          <label v-if="canWake && wakeWords.length" class="check"><input type="checkbox" :checked="wakeOn" @change="toggleWake" />听到“{{ wakeWords[0] }}”就开始</label>
          <button v-else-if="canWake" type="button" class="link text-sm" @click="go('settings', { view: 'voice' })">设一个唤醒词</button>
          <label v-if="canSpeak" class="check"><input type="checkbox" :checked="!quiet" @change="toggleQuiet" />念出回答</label>
        </div>
      </template>
    </section>

    <!-- 结果 -->
    <section class="card p-4" aria-live="polite">
      <div v-if="phase === 'processing' && !result" class="space-y-3" aria-label="正在想">
        <p class="text-sm text-slate-600">“{{ transcript }}”</p>
        <div class="skeleton h-5 w-4/5" /><div class="skeleton h-9" /><div class="skeleton h-9" />
      </div>

      <template v-else-if="result || errorMsg">
        <div class="-mr-2 -mt-2 flex items-start">
          <p class="min-w-0 flex-1 break-words py-2.5 text-sm leading-5 text-slate-600">“{{ result?.question || transcript }}”</p>
          <button type="button" class="btn btn-ghost btn-icon flex-none" aria-label="改几个字再问" @click="rewrite(result?.question || transcript)"><Icon name="edit" :size="18" /></button>
          <button type="button" class="btn btn-ghost btn-icon flex-none" aria-label="清掉这个结果" @click="clear"><Icon name="close" :size="18" /></button>
        </div>

        <template v-if="errorMsg">
          <p class="flex items-start gap-2 break-words text-sm leading-6 text-red-700" role="alert"><Icon name="alert" :size="18" class="mt-[3px] flex-none" />{{ errorMsg }}</p>
          <div class="mt-3 flex flex-wrap gap-2">
            <button type="button" class="btn btn-secondary" @click="ask(transcript)">再试一次</button>
            <button type="button" class="btn btn-ghost" @click="go('settings', { view: 'ai' })">检查 AI 设置</button>
          </div>
        </template>

        <PlanReview v-else-if="isPlan" class="mt-1" :operations="result.operations" :locations="locations" :plan-id="result.plan_id" :text="result.question" @applied="applied" @cancelled="clear" />

        <template v-else>
          <p v-if="phase !== 'confirm-action'" class="whitespace-pre-line break-words text-base leading-7 text-slate-900">{{ said }}</p>
          <OperationResults v-if="steps.length" class="mt-3" :operations="steps" :locations="locations" @changed="corrected" />

          <div :class="groups.length > 1 && 'sm:max-lg:grid sm:max-lg:grid-cols-2 sm:max-lg:items-start sm:max-lg:gap-x-8'">
            <div v-for="g in groups" :key="g.need" class="-mx-2 mt-4">
              <h3 v-if="g.need" class="mb-1 px-2 text-sm font-semibold text-slate-900">{{ g.need }}</h3>
              <div v-for="s in g.spots" :key="s.path" class="mb-1.5">
                <button type="button" class="spot" :disabled="!s.id" @click="lookAt(s.id)">{{ s.path }}</button>
                <div v-for="row in s.rows" :key="row.key">
                  <button type="button" class="row" :aria-expanded="openRow === row.key" @click="openItem(row)">
                    <span class="min-w-0 flex-1 break-words">{{ row.name }}<span v-if="row.purpose" class="block text-[13px] leading-5 text-slate-600">{{ row.purpose }}</span></span>
                    <span v-if="row.quantity === 0" class="tag flex-none bg-amber-50 text-amber-800">已用完</span>
                    <span v-else-if="row.quantity" class="flex-none text-slate-600">{{ row.quantity }} 件</span>
                  </button>
                  <div v-if="openRow === row.key" class="flex flex-wrap items-center gap-2 px-2 pb-2 pt-1">
                    <ItemQuickActions :item-id="row.id" :locations="locations" />
                    <button type="button" class="btn btn-ghost lg:hidden" @click="look((s) => s.focusItems([row.id]))">看在哪</button>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <button v-if="shown.length < found.length" type="button" class="btn btn-ghost w-full" @click="expanded = true">还有 {{ found.length - shown.length }} 件</button>
          <p v-if="missing" class="mt-3 text-sm leading-6 text-slate-600">没找到：{{ missing }}</p>
          <!-- 本地听懂的不经过模型, 快, 但偶尔会想窄了 -->
          <div v-if="result.source === 'local' && !result.executed" class="mt-3 border-t border-slate-200 pt-1">
            <button type="button" class="btn btn-ghost -ml-3.5" :disabled="phase === 'processing'" @click="ask(result.question, { again: true })"><Icon name="spark" :size="18" />{{ phase === 'processing' ? 'AI 正在想…' : '不是想要的？让 AI 再想想' }}</button>
          </div>
        </template>
      </template>

      <div v-if="ready && !items.length && !result && !errorMsg && phase !== 'processing'">
        <h2 class="text-base font-semibold text-slate-900">还没有登记东西</h2>
        <p class="mt-1 text-sm leading-6 text-slate-600">先说一句“把充电宝放进卧室抽屉”就能登记第一件；东西多的话，用表格一次导入更快。</p>
        <div class="mt-3 flex flex-wrap gap-2">
          <button type="button" class="btn btn-secondary" @click="rewrite('把充电宝放进卧室抽屉')">填进输入框</button>
          <button type="button" class="btn btn-ghost" @click="go('items')">去物品页导入</button>
        </div>
      </div>
      <div v-else-if="ready && phase !== 'processing' && !errorMsg && (!result || (result.intent === 'unknown' && !steps.length))" :class="result && 'mt-4'">
        <div class="-mr-2 -mt-2 flex items-center">
          <h2 class="min-w-0 flex-1 text-base font-semibold text-slate-900">可以这样说</h2>
          <button type="button" class="btn btn-ghost flex-none" @click="editing = true">自定义</button>
        </div>
        <p v-if="!phrases.length" class="text-sm leading-6 text-slate-600">找东西、放东西，或者只说遇到了什么事。</p>
        <div class="mt-2 flex flex-wrap gap-2">
          <button v-for="t in examples" :key="t" type="button" class="btn btn-secondary h-auto max-w-full whitespace-normal py-1.5 text-left" @click="ask(t)">{{ t }}</button>
        </div>
      </div>

      <details v-if="earlier.length" class="fold mt-4 border-t border-slate-200 pt-1">
        <summary>之前问过的 {{ earlier.length }} 句<Icon name="down" :size="16" /></summary>
        <div class="-mx-2">
          <div v-for="q in earlier" :key="q.text" class="flex items-center">
            <button type="button" class="row min-w-0" @click="rewrite(q.text)">
              <span class="min-w-0 flex-1">{{ q.text }}<span class="block truncate text-[13px] leading-5 text-slate-600">{{ q.speech }}</span></span>
            </button>
            <button v-if="!phrases.includes(q.text)" type="button" class="btn btn-ghost btn-icon flex-none" :aria-label="`把“${q.text}”加到“可以这样说”`" title="加到“可以这样说”" @click="keep(q.text)"><Icon name="plus" :size="18" /></button>
          </div>
        </div>
      </details>
    </section>

    <section v-if="!ready || locations.length" ref="stage" class="stage card overflow-hidden" aria-label="东西在家里的位置">
      <div v-if="!ready" class="skeleton h-full" />
      <Scene3D v-else-if="sceneOn" ref="scene" height="100%" :locations="locations" :items="items" :active-home-id="activeHomeId" :low-quality="lowQuality"
        :show-items-in-room-ids="openRoomIds" :highlight-item-ids="lit" />
      <!-- 旧设备上先不加载 3D (包大、初始化慢), 点一下或点结果里的“看在哪”再挂上 -->
      <div v-else class="grid h-full place-items-center p-4 text-center">
        <div>
          <button type="button" class="btn btn-secondary" @click="sceneOn = true">显示 3D 画面</button>
          <p class="hint mt-2">这台设备较旧，3D 画面改为按需加载，打开更快</p>
        </div>
      </div>
    </section>

    <TodoList :locations="locations" :refresh-key="refreshKey" @locate="(r) => lookAt(r.placeId)" />
    <PhrasesSheet v-if="editing" :phrases="examples" :custom="!!phrases.length" @close="editing = false" @saved="phrasesSaved" />
  </div>
</template>

<style scoped>
.voice { @apply grid items-start gap-3 sm:gap-4; grid-template-columns: minmax(0, 1fr); }
.stage { height: clamp(280px, 44vh, 460px); scroll-margin: calc(var(--bar) + 0.75rem) 0 0.75rem; }
@media (min-width: 1024px) {
  .voice { grid-template-columns: minmax(23rem, 26rem) minmax(0, 1fr); grid-template-rows: auto auto 1fr; }
  .stage { grid-column: 2; grid-row: 1 / span 3; position: sticky; top: calc(var(--bar) + 1rem); height: var(--page); }
}
.mic { @apply flex h-[4.5rem] w-[4.5rem] flex-none items-center justify-center rounded-full bg-slate-900 text-white transition-colors duration-150 hover:bg-slate-700 active:bg-slate-800; }
.mic.busy { @apply border-2 border-slate-900 bg-white text-slate-900 hover:bg-slate-100 active:bg-slate-200; }
.row { @apply flex w-full items-center gap-3 rounded-lg px-2 py-1.5 text-left text-sm leading-5 text-slate-900 transition-colors duration-150 hover:bg-slate-100 active:bg-slate-200; min-height: var(--tap); }
.spot { @apply w-full rounded-md px-2 py-1 text-left text-[13px] font-medium leading-5 text-slate-600 enabled:hover:text-slate-900; }
</style>
