<script setup>
// 一件物品的常用操作: 取出、放入直接点, 其余收进"更多"。不经过语音和大模型, 点完立刻生效。
import { computed, ref } from 'vue'
import { api } from '../api'
import { actionLabel } from '../composables/actions'
import { useInventoryStore } from '../composables/useInventoryStore'
import { fail, notify } from '../composables/useToast'
import Icon from './Icon.vue'
import MoreMenu from './MoreMenu.vue'

const props = defineProps({
  itemId: { type: Number, required: true },
  locations: { type: Array, default: () => [] },
})
const emit = defineEmits(['done'])
const { items, invalidate } = useInventoryStore()

const panel = ref('')        // '' | 'take' | 'put' | 'move'
const item = ref(null)
const qty = ref(1)
const busy = ref(false)
const none = computed(() => items.value.find((i) => i.id === props.itemId)?.quantity === 0)

// 点了才取最新的一份: 手上的数量可能已经被飞书、钉钉那边改过。
async function start(kind) {
  if (busy.value) return
  busy.value = true
  try { item.value = await api.getItem(props.itemId) }
  catch (e) { return fail('读取物品失败', e) }
  finally { busy.value = false }
  const { name, quantity } = item.value
  if (kind === 'delete') return confirm(`删除「${name}」？这件物品和它的取放记录都会消失。`) && change(() => api.deleteItem(props.itemId), `已删除「${name}」`)
  if ((kind === 'take' || kind === 'used') && !quantity) return notify(`「${name}」已经没有库存了`)
  if (kind === 'used') return record('consume', quantity)
  // 只有一件时没什么可问的, 直接记; 多件才问数量
  if (kind === 'take' && quantity === 1) return record('take_out', 1)
  if (kind === 'put' && !quantity) return record('put_in', 1)
  qty.value = 1
  panel.value = kind
}

async function change(work, text, back) {
  busy.value = true
  try {
    const done = await work()
    panel.value = ''
    notify(text, back && { action: { label: '撤销', run: () => revert(() => back(done)) } })
    invalidate()
    emit('done')
  } catch (e) { fail('没记上', e) } finally { busy.value = false }
}
// 点"撤销"时这一行可能早就不在页面上了, 所以只刷新共享数据, 不靠事件。
async function revert(work) {
  try { await work(); notify('已撤销') } catch (e) { fail('撤销失败', e) }
  invalidate()
}

const record = (action, quantity) => change(
  () => api.recordTx(props.itemId, { item_id: props.itemId, action, quantity }),
  `${actionLabel(action)}「${item.value.name}」${quantity} 件`,
  (tx) => api.undoTx(tx.id),
)
// 换位置不记取放流水(流水只管数量), 由后端写进改动记录。
function move(id) {
  const from = item.value.location_id ?? null
  if (id === from) { panel.value = ''; return }
  const to = props.locations.find((l) => l.id === id)?.full_path || '未指定位置'
  change(() => api.updateItem(props.itemId, { location_id: id }), `「${item.value.name}」移到了 ${to}`, () => api.updateItem(props.itemId, { location_id: from }))
}
const step = (d) => { qty.value = Math.max(1, Math.min(panel.value === 'take' ? item.value.quantity : 9999, qty.value + d)) }
</script>

<template>
  <!-- 外层的行多半也能点, 别让点按钮变成点那一行 -->
  <div class="flex flex-wrap items-center gap-1.5" @click.stop>
    <template v-if="!panel">
      <button type="button" class="btn btn-secondary" :disabled="busy || none" @click="start('take')"><Icon name="take" />取出</button>
      <button type="button" class="btn btn-secondary" :disabled="busy" @click="start('put')"><Icon name="put" />放入</button>
      <MoreMenu label="换位置、用完、删除">
        <button type="button" @click="start('move')"><Icon name="swap" />换个位置</button>
        <button type="button" :disabled="none" @click="start('used')"><Icon name="empty" />用完了</button>
        <button type="button" class="!text-red-700" @click="start('delete')"><Icon name="trash" />删除</button>
      </MoreMenu>
    </template>

    <template v-else-if="panel === 'move'">
      <select class="input flex-1 min-w-[180px]" :disabled="busy" :value="item.location_id ?? ''" aria-label="移到哪里"
              @change="move($event.target.value ? +$event.target.value : null)">
        <option value="">未指定位置</option>
        <option v-for="l in locations" :key="l.id" :value="l.id">{{ l.full_path }}</option>
      </select>
      <button type="button" class="btn btn-ghost" @click="panel = ''">取消</button>
    </template>

    <template v-else>
      <button type="button" class="btn btn-secondary btn-icon" :disabled="busy || qty <= 1" aria-label="减一件" @click="step(-1)"><Icon name="minus" /></button>
      <span class="w-8 text-center text-base font-medium tabular-nums" aria-live="polite">{{ qty }}</span>
      <button type="button" class="btn btn-secondary btn-icon" :disabled="busy || (panel === 'take' && qty >= item.quantity)" aria-label="加一件" @click="step(1)"><Icon name="plus" /></button>
      <button type="button" class="btn btn-primary" :disabled="busy" @click="record(panel === 'take' ? 'take_out' : 'put_in', qty)">{{ panel === 'take' ? '取出' : '放入' }} {{ qty }} 件</button>
      <button type="button" class="btn btn-ghost" @click="panel = ''">取消</button>
    </template>
  </div>
</template>
