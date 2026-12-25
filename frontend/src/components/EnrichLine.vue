<script setup>
// 物品页上的一行字: 还有多少种缺信息、补到哪了、补了几种。什么都不缺就不出现。
// 新登记的由后台自己补, 晚一两秒才写进库 —— 也在这里盯着, 补上了叫页面重读。
import { computed, onActivated, onBeforeUnmount, onDeactivated, ref, watch } from 'vue'
import { api } from '../api'
import { useInventoryStore } from '../composables/useInventoryStore'
import { useNav } from '../composables/useNav'
import { fail } from '../composables/useToast'
import { zh } from '../composables/zh'
import Icon from './Icon.vue'

const props = defineProps({ refreshKey: { type: Number, default: 0 }, shown: { type: Boolean, default: true } })
const emit = defineEmits(['changed', 'review'])
const { go } = useNav()

const MANY = 5                          // 后台自己补的, 不到这么多种就不声张
const now = ref(null)                   // 服务端说的进度
const missing = ref(0)                  // 只在停下来时更新, 不然后台补一件新东西, 这一行就要闪一下
const watched = ref(false)              // 这一轮要不要给人看进度
const result = ref(null)                // 补完了: { filled, left, error }
const total = computed(() => (now.value?.running && now.value.total) || 0)       // 刚点下去的那一会儿, 手上还是上一轮的数
const asking = computed(() => total.value && total.value - now.value.done)

// 别的页面早就把物品读进来了的话, 那以后补上的它还不知道
const cached = useInventoryStore().items.value.length > 0
function take(next) {
  const was = now.value || { batch: cached ? '' : next.batch, filled: cached ? 0 : next.filled }
  now.value = next
  if (next.running) watched.value ||= next.total >= MANY
  else {
    missing.value = next.missing
    if (watched.value && next.total) result.value = { filled: next.filled, left: next.total - next.filled, error: next.error }
    watched.value = false
  }
  if (next.filled && (next.batch !== was.batch || next.filled !== was.filled)) emit('changed')
}

let timer = 0, turn = 0, awake = true
async function look(ask = api.enrichStatus) {
  clearTimeout(timer)
  const mine = ++turn
  let next = null
  try { next = await ask() } catch (e) {          // 只是看进度时读不到就算了, 不打扰人
    if (ask !== api.enrichStatus) { watched.value = false; fail('没能开始补全', e) }
  }
  if (mine !== turn || !awake) return
  if (next) take(next)
  if (now.value?.running) timer = setTimeout(look, next ? 1000 : 5000)
}
function start() { result.value = null; watched.value = true; look(api.enrichRun) }

look()
watch(() => props.refreshKey, () => look())
onActivated(() => { if (!awake) { awake = true; look() } })
const sleep = () => { awake = false; clearTimeout(timer); result.value = null }
onDeactivated(sleep)
onBeforeUnmount(sleep)

// 在清单里撤销了几件, 这里的数跟着减; 减没了这一行就收起来
function undone(n) {
  if (!result.value) return
  const filled = result.value.filled - n
  result.value = filled > 0 || result.value.error ? { ...result.value, filled: Math.max(0, filled) } : null
}
defineExpose({ undone })
</script>

<template>
  <div v-if="shown && (watched || result || missing)" class="line" role="status">
    <template v-if="watched">
      <span class="track" aria-hidden="true"><span :style="{ width: `${total && (now.done / total) * 100}%` }" /></span>
      <span>{{ asking ? `${now.filled ? `补了 ${now.filled} 种，` : ''}还有 ${asking} 种在问模型` : '正在补全…' }}</span>
    </template>

    <template v-else-if="result">
      <Icon v-if="result.error" name="alert" :size="18" class="text-amber-800" />
      <span class="min-w-0 max-sm:flex-1">
        <template v-if="result.error">{{ result.filled ? `补了 ${result.filled} 种，剩下` : '有' }} {{ missing }} 种没补成。{{ zh(result.error) }}。</template>
        <template v-else-if="result.filled">补了 {{ result.filled }} 种{{ result.left ? `，另外 ${result.left} 种拿不准，空着没动` : '' }}</template>
        <template v-else>{{ result.left }} 种都拿不准，空着没动</template>
      </span>
      <button v-if="result.filled" type="button" class="link act" @click="emit('review')">看看补了什么</button>
      <template v-if="result.error">
        <button type="button" class="link act" @click="start">再试一次</button>
        <button type="button" class="link act" @click="go('settings', { view: 'ai' })">检查模型设置</button>
      </template>
      <button type="button" class="btn btn-ghost btn-icon -my-1" aria-label="知道了" @click="result = null"><Icon name="close" :size="16" /></button>
    </template>

    <template v-else>
      <span>{{ missing }} 种缺分类、别名或标签</span>
      <button type="button" class="link act" @click="start">自动补全</button>
    </template>
  </div>
</template>

<style scoped>
.line { @apply -mt-2 mb-1 flex flex-wrap items-center gap-x-3 text-[13px] leading-5 text-slate-600; min-height: var(--tap); }
.act { @apply inline-flex items-center; min-height: var(--tap); }
.track { @apply block h-1 w-16 overflow-hidden rounded-full bg-slate-300; }
.track > span { @apply block h-full rounded-full bg-slate-700; transition: width .4s ease-out; }
</style>
