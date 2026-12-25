<script setup>
// 刚才改了什么, 逐条列出来。认错了东西可以当场撤销, 或者改到对的那件上。
import { ref, watch } from 'vue'
import { api } from '../api'
import { actionLabel, actionTone, opAction } from '../composables/actions'
import { shortPath } from '../composables/places'
import { fail } from '../composables/useToast'
import { zh } from '../composables/zh'

const props = defineProps({
  operations: { type: Array, default: () => [] },
  locations: { type: Array, default: () => [] },
})
const emit = defineEmits(['changed'])          // 改到了另一件上时带上那件的 id

const open = ref(-1)          // 正在改正第几条
const target = ref(null)      // 改到哪件: 物品 id 或 'new'
const newName = ref('')
const busy = ref(false)
const done = ref({})          // 第几条 → 处理完的说明
watch(() => props.operations, () => { open.value = -1; done.value = {} })

const canNew = (op) => ['put_in', 'create_item'].includes(op.intent)    // 取出一件"新物品"没有意义
const canUndo = (op) => !!op.transaction_id && ['take_out', 'put_in', 'consume', 'create_item'].includes(op.intent)
const others = (op) => (op.candidates || []).filter((c) => c.item_id !== op.item_id)
const canFix = (op) => canUndo(op) && op.matched_by !== 'confirmed' && op.matched_by !== 'created' && (others(op).length || canNew(op))
const about = (op) => [
  { fuzzy: '名字只是相近', created: '新建的' }[op.matched_by],
  op.location_path && shortPath(op.location_path, props.locations),
  op.remaining != null && `现在有 ${op.remaining} 件`,
].filter(Boolean).join(' · ')

function fix(op, i) {
  open.value = open.value === i ? -1 : i
  target.value = others(op)[0]?.item_id ?? 'new'
  newName.value = ''
}
async function run(i, work) {
  busy.value = true
  try {
    const r = await work()
    done.value = { ...done.value, [i]: zh(r.message) }
    open.value = -1
    emit('changed', r.item_id)
  } catch (e) { fail('没改成', e) } finally { busy.value = false }
}
const undo = (op, i) => run(i, () => api.undoTx(op.transaction_id))
const redirect = (op, i) => run(i, () => api.redirectTx(op.transaction_id, target.value === 'new' ? { new_item_name: newName.value.trim() } : { item_id: target.value }))
</script>

<template>
  <ul class="divide-y divide-slate-200 border-y border-slate-200">
    <li v-for="(op, i) in operations" :key="i" class="py-2.5">
      <div class="flex items-center gap-2">
        <span class="tag flex-none" :class="actionTone(opAction(op))">{{ actionLabel(opAction(op)) }}</span>
        <div class="min-w-0 flex-1 text-sm leading-5">
          <p v-if="done[i] || !op.executed" class="text-slate-600">{{ done[i] || op.speech }}</p>
          <template v-else>
            <p class="break-words font-medium text-slate-900">{{ op.item_name }}<span v-if="op.intent !== 'find'" class="font-normal text-slate-600"> × {{ op.quantity }}</span></p>
            <p v-if="about(op)" class="hint">{{ about(op) }}</p>
          </template>
        </div>
        <template v-if="!done[i]">
          <button v-if="canFix(op)" type="button" class="btn btn-ghost" :aria-expanded="open === i" :disabled="busy" @click="fix(op, i)">改正</button>
          <button v-if="canUndo(op)" type="button" class="btn btn-ghost" :disabled="busy" @click="undo(op, i)">撤销</button>
        </template>
      </div>

      <div v-if="open === i" class="mt-1 pl-1">
        <label v-for="c in others(op)" :key="c.item_id" class="check">
          <input v-model="target" type="radio" :name="`fix-${i}`" :value="c.item_id" />
          <span class="min-w-0">{{ c.item_name }}<span class="text-slate-600"> · {{ shortPath(c.location_path, locations) }}</span></span>
        </label>
        <label v-if="canNew(op)" class="check">
          <input v-model="target" type="radio" :name="`fix-${i}`" value="new" />
          <input v-model="newName" class="input" placeholder="都不是，新建一件叫…" aria-label="新物品的名字" @focus="target = 'new'" />
        </label>
        <button type="button" class="btn btn-secondary mt-2" :disabled="busy || (target === 'new' && !newName.trim())" @click="redirect(op, i)">改到这件上</button>
      </div>
    </li>
  </ul>
</template>
