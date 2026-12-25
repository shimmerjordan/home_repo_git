<script setup>
// 改数据之前的逐条确认: 一句话拆成几步, 每步记到哪件物品、几件、放哪, 看过再执行。
// 后端只是猜: 名字对不上的一律默认"新建", 想并到已有的那件上, 在"记到"里挑。
// 下拉用原生 select: iPad 上是系统滚轮, 选项再多也好点。
import { computed, ref, watch } from 'vue'
import { api } from '../api'
import { actionLabel, actionTone, opAction } from '../composables/actions'
import { shortPath } from '../composables/places'
import { fail } from '../composables/useToast'
import Icon from './Icon.vue'

const props = defineProps({
  operations: { type: Array, default: () => [] },
  locations: { type: Array, default: () => [] },
  planId: { type: String, default: '' },
  text: { type: String, default: '' },
})
const emit = defineEmits(['applied', 'cancelled'])

const placed = (d) => ['put_in', 'create_item'].includes(d.intent)      // 只有放东西才谈得上放哪
const drafts = ref([])
const busy = ref(false)
watch(() => props.operations, (ops) => {
  drafts.value = ops.map((op, idx) => ({
    idx, pending: !!op.pending, intent: op.intent, tag: opAction(op), speech: op.speech, reason: op.reason,
    itemName: op.item_name || '', newName: op.new_name_default || op.item_name || '',
    path: op.location_path, remaining: op.remaining,
    options: op.options || [], choice: op.selected || 'skip', quantity: op.keep_quantity ? '' : op.quantity || 1,
    back: op.selected && op.selected !== 'skip' ? op.selected : op.allow_new ? 'new' : op.options?.[0]?.key,   // 跳过后点恢复, 回到哪个选择
    spots: op.location_options || [],                                   // 同名的位置有好几个, 得挑一个
    locationId: op.location_id ?? (op.location_options?.length ? null : ''),
    unsure: ['fuzzy', 'ambiguous', 'none'].includes(op.matched_by) || !!op.location_options?.length
      || (placed(op) && !!op.location_name && !op.location_id),         // 说的位置没登记过
  }))
}, { immediate: true })

const facts = computed(() => drafts.value.filter((d) => !d.pending))
const pending = computed(() => drafts.value.filter((d) => d.pending))
const active = computed(() => pending.value.filter((d) => d.choice !== 'skip'))
const places = computed(() => props.locations
  .map((l) => ({ id: l.id, path: shortPath(l.full_path, props.locations) }))
  .sort((a, b) => a.path.localeCompare(b.path, 'zh')))

// 放到家里已有的那件上, 件数空着就是"不变", 只换位置
const moving = (d) => d.intent === 'put_in' && d.quantity === '' && d.choice.startsWith('i:')
const act = (d) => (moving(d) ? 'move' : d.intent)
// 换了记到哪件, 件数跟着换: 有的是加几件, 有的只是挪过来
function pick(d) {
  const n = d.options.find((o) => o.key === d.choice)?.quantity
  if (n != null) d.quantity = n || ''
}

// 拿走过没还的, 放下的就算放回来, 件数会加上。家里还有别的几件时说明一声, 不然像凭空多出来的
function owed(d) {
  const o = d.options.find((x) => x.key === d.choice)
  return d.quantity !== '' && o?.stock ? o.still_out : 0
}

const sure = (d) => d.options.filter((o) => o.kind !== 'fuzzy')
const alike = (d) => d.options.filter((o) => o.kind === 'fuzzy')
const caption = (o, name) => [o.label !== name && o.label, o.sublabel && shortPath(o.sublabel, props.locations)].filter(Boolean).join(' · ')
// 还差什么没填, 没有就能执行
const lacking = computed(() => {
  const d = active.value.find((x) => (x.choice === 'new' && !x.newName.trim()) || (placed(x) && x.locationId === null))
  return !d ? '' : d.locationId === null ? `还没选「${d.newName || d.itemName}」放哪` : '新物品还没有名字'
})

function toggle(d) {
  if (d.choice === 'skip') d.choice = d.back
  else { d.back = d.choice; d.choice = 'skip' }
}

async function apply() {
  const gone = active.value.filter((d) => d.intent === 'delete_item').map((d) => d.itemName)
  if (gone.length && !confirm(`永久删除「${gone.join('、')}」？取放记录会一起消失，不能恢复。`)) return
  busy.value = true
  try {
    emit('applied', await api.voiceApply({
      text: props.text,
      plan_id: props.planId,
      decisions: pending.value.map((d) => ({
        intent: d.intent,
        option_key: d.choice,
        new_item_name: d.choice === 'new' ? d.newName.trim() : (d.itemName || null),
        location_id: d.locationId || null,
        location_name: null,
        quantity: Math.max(1, Number(d.quantity) || 1),
        keep_quantity: moving(d),
      })),
    }))
  } catch (e) { fail('没执行成', e) } finally { busy.value = false }
}
</script>

<template>
  <div>
    <p v-for="d in facts" :key="d.idx" class="flex items-start gap-2 pb-3 text-sm leading-6 text-slate-900">
      <span class="tag mt-0.5 flex-none" :class="actionTone(d.tag)">{{ actionLabel(d.tag) }}</span>
      <span v-if="d.path && d.intent === 'find'" class="min-w-0">{{ d.itemName }}<span class="text-slate-600"> · {{ shortPath(d.path, locations) }} · {{ d.remaining }} 件</span></span>
      <template v-else>{{ d.speech }}</template>
    </p>

    <ul class="divide-y divide-slate-200 border-y border-slate-200">
      <li v-for="d in pending" :key="d.idx" class="space-y-2 py-3">
        <div class="flex items-center gap-2">
          <span class="tag flex-none" :class="actionTone(act(d))">{{ actionLabel(act(d)) }}</span>
          <span class="min-w-0 flex-1 break-words font-medium" :class="d.choice === 'skip' ? 'text-slate-500' : 'text-slate-900'">{{ d.itemName || '没听出是什么' }}</span>
          <label v-if="d.choice !== 'skip' && d.intent !== 'delete_item'" class="flex flex-none items-center gap-1.5 text-sm text-slate-600">
            <input v-model.number="d.quantity" type="number" min="1" inputmode="numeric" class="input w-16 px-1 text-center" :placeholder="moving(d) ? '不变' : '1'" :aria-label="`${d.itemName}的数量`" />件
          </label>
          <button v-if="d.options.length" type="button" class="btn btn-ghost flex-none" @click="toggle(d)">{{ d.choice === 'skip' ? '恢复' : '跳过' }}</button>
        </div>

        <template v-if="d.choice !== 'skip'">
          <label v-if="d.options.length > 1" class="line">
            <span>{{ placed(d) ? '记到' : '哪一件' }}</span>
            <select v-model="d.choice" class="input" @change="pick(d)">
              <option v-for="o in sure(d)" :key="o.key" :value="o.key">{{ caption(o) }}</option>
              <optgroup v-if="alike(d).length" label="名字相近的">
                <option v-for="o in alike(d)" :key="o.key" :value="o.key">{{ caption(o) }}</option>
              </optgroup>
            </select>
          </label>
          <p v-else-if="d.choice !== 'new'" class="hint">{{ caption(d.options[0], d.itemName) }}</p>
          <p v-if="owed(d)" class="hint">之前拿走的 {{ owed(d) }} 件还没放回，这次算放回来。只是换个地方的话，把件数清空。</p>
          <label v-if="d.choice === 'new'" class="line">
            <span>新名称</span>
            <input v-model="d.newName" class="input" placeholder="叫什么" />
          </label>
          <label v-if="placed(d)" class="line">
            <span>放到</span>
            <select v-model="d.locationId" class="input">
              <option v-if="d.spots.length" :value="null" disabled>请选一个位置</option>
              <optgroup v-if="d.spots.length" label="你说的可能是">
                <option v-for="s in d.spots" :key="s.location_id" :value="s.location_id">{{ shortPath(s.path, locations) }}</option>
              </optgroup>
              <option value="">{{ d.choice === 'new' ? '先不指定位置' : '还放原来的位置' }}</option>
              <option v-for="l in places" :key="l.id" :value="l.id">{{ l.path }}</option>
            </select>
          </label>
        </template>
        <p v-if="d.unsure && d.reason" class="flex items-start gap-1.5 text-[13px] leading-5 text-amber-800">
          <Icon name="alert" :size="16" class="mt-0.5 flex-none" />{{ d.reason }}
        </p>
      </li>
    </ul>

    <div class="mt-3 flex items-center justify-end gap-2">
      <p class="hint min-w-0 flex-1">{{ lacking }}</p>
      <button type="button" class="btn btn-ghost" :disabled="busy" @click="emit('cancelled')">取消</button>
      <button type="button" class="btn btn-primary" :disabled="busy || !active.length || !!lacking" @click="apply">
        {{ busy ? '正在执行…' : pending.length > 1 ? `执行 ${active.length} 条` : '执行' }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.line { @apply flex items-center gap-2 text-sm text-slate-600; }
.line > span { @apply w-12 flex-none; }
</style>
