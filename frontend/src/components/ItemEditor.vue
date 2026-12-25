<script setup>
// 新增或修改一件物品, 从侧边滑出。数量在这里改是更正库存, 不算取放。
import { computed, nextTick, ref } from 'vue'
import { api } from '../api'
import { useInventoryStore } from '../composables/useInventoryStore'
import { fail, notify, reason } from '../composables/useToast'
import Icon from './Icon.vue'
import Sheet from './Sheet.vue'

const props = defineProps({
  item: { type: Object, default: null },                  // 没有就是新增
  items: { type: Array, default: () => [] },
  locations: { type: Array, default: () => [] },
  locationId: { type: Number, default: null },            // 新增时先放在哪
  counting: Boolean,                                      // 点数量进来的, 直接改数量
})
const emit = defineEmits(['close', 'saved', 'removed'])
const { invalidate } = useInventoryStore()

// 坐标在库里是米, 这里按厘米填; 空着表示自动摆
const cm = (m) => (m == null ? '' : Math.round(m * 1000) / 10)
const metre = (v) => (v === '' || v == null ? null : Number(v) / 100)
const read = (i) => ({
  name: i?.name || '', aliases: i?.aliases || '', category: i?.category || '', tags: i?.tags || '', note: i?.note || '',
  quantity: i?.quantity ?? 1, price: i?.price || '', location_id: i ? i.location_id ?? '' : props.locationId || '',
  pos_x: cm(i?.pos_x), pos_z: cm(i?.pos_z),
})
const pack = (f) => ({
  ...f, quantity: Number(f.quantity) || 0, price: Number(f.price) || 0, location_id: f.location_id || null,
  pos_x: metre(f.pos_x), pos_z: metre(f.pos_z),
})

const start = read(props.item)
const form = ref({ ...start })
const formBox = ref(null), nameBox = ref(null)
const busy = ref(false)
const more = ref(!!(props.item?.price || props.item?.pos_x != null || props.item?.pos_z != null))
const dirty = () => Object.keys(start).some((k) => form.value[k] !== start[k])
const categories = computed(() => [...new Set(props.items.map((i) => i.category).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh')))
const places = computed(() => [...props.locations].sort((a, b) => a.full_path.localeCompare(b.full_path, 'zh', { numeric: true })))
const twin = computed(() => !props.item && props.items.find((i) => i.name === form.value.name.trim()))

// ---- 帮我填: 按名字给空着的叫法、分类、标签提个建议。多半一眨眼就有, 不认识的要问模型, 等几秒 ----
const HELP = { aliases: '叫法', category: '分类', tags: '标签' }
const blanks = computed(() => Object.keys(HELP).filter((k) => !form.value[k].trim()))
const helpable = !props.item || blanks.value.length > 0      // 打开时就都填好了的, 用不着这一行
const names = (keys) => keys.map((k) => HELP[k]).join('、').replace(/、([^、]+)$/, '和$1')
const helping = ref(false), helped = ref(null)               // helped: { ok, text }
const fresh = ref([])                                         // 刚填上的几格, 亮一下
let given = {}                                                // 这一件里替人填上的
async function help() {
  const name = form.value.name.trim(), { aliases, category, tags, note, location_id } = form.value
  helping.value = true
  helped.value = null
  fresh.value = []
  try {
    const got = await api.enrichSuggest({ name, aliases, category, tags, note, location_id: location_id || null })
    if (form.value.name.trim() !== name) return              // 等的时候改了名字, 这份不作数了
    const now = blanks.value.filter((k) => got[k])           // 等的时候自己填上的不动
    for (const k of now) form.value[k] = given[k] = got[k]
    fresh.value = now
    helped.value = { ok: true, text: !now.length ? '拿不准这是什么，自己填吧。' : `填上了${names(now)}${blanks.value.length ? `，${names(blanks.value)}拿不准` : ''}。不对就改。` }
  } catch (e) { helped.value = { ok: false, text: reason(e) } } finally { helping.value = false }
}

function close() { if (!dirty() || confirm('改动还没保存，要放弃吗？')) emit('close') }

async function save(again = false) {
  const name = form.value.name.trim()
  if (!name || busy.value) return nameBox.value?.focus()
  if (!formBox.value.reportValidity()) return          // “添加并继续”不是提交按钮, 浏览器不会自己检查
  if (props.item && !dirty()) return emit('close')
  // 只送改过的栏目: 面板开着的时候, 数量可能已经被飞书、钉钉那边改了
  const touched = (f) => Object.fromEntries(Object.entries(pack(f)).filter(([k]) => !props.item || form.value[k] !== start[k]))
  const data = { ...touched(form.value), name }
  busy.value = true
  try {
    const saved = props.item ? await api.updateItem(props.item.id, data) : await api.createItem(data)
    if (props.item) {
      const old = touched(start)
      notify(`「${name}」已保存`, { action: { label: '撤销', run: () => restore(props.item.id, old) } })
    } else notify(`「${name}」已添加`)
    if (again) {                  // 一口气登记一整个抽屉: 位置和自己写的分类、标签留着
      Object.assign(form.value, { name: '', aliases: '', note: '', quantity: 1, price: '', pos_x: '', pos_z: '' })
      for (const k in given) if (form.value[k] === given[k]) form.value[k] = ''      // 替上一件填的, 下一件用不上
      Object.assign(start, form.value)
      given = {}
      helped.value = null
      fresh.value = []
      nextTick(() => nameBox.value?.focus())
    }
    emit('saved', saved, again)
  } catch (e) { fail('没保存上', e) } finally { busy.value = false }
}
async function restore(id, old) {
  try { await api.updateItem(id, old); notify('已撤销') } catch (e) { fail('撤销失败', e) }
  invalidate()
}
async function remove() {
  if (!confirm(`删除「${props.item.name}」？它的取放记录也会一起消失。`)) return
  busy.value = true
  try { await api.deleteItem(props.item.id); notify(`「${props.item.name}」已删除`); emit('removed') }
  catch (e) { fail('没删掉', e) } finally { busy.value = false }
}
</script>

<template>
  <Sheet :title="item ? item.name : '新增物品'" :note="item?.location_path || ''" @close="close">
    <form id="item-form" ref="formBox" class="space-y-4" @submit.prevent="save()">
      <div>
        <label class="field" for="item-name">名称</label>
        <input id="item-name" ref="nameBox" v-model="form.name" class="input" autocomplete="off" required :autofocus="!item" />
        <p v-if="twin" class="hint mt-1">已经有一件「{{ twin.name }}」，在{{ twin.location_path || '未指定位置' }}。</p>
      </div>
      <div class="grid grid-cols-[minmax(0,1fr)_6.5rem] gap-3">
        <div>
          <label class="field" for="item-place">放在哪里</label>
          <select id="item-place" v-model="form.location_id" class="input">
            <option value="">未指定位置</option>
            <option v-for="l in places" :key="l.id" :value="l.id">{{ l.full_path }}</option>
          </select>
        </div>
        <div>
          <label class="field" for="item-qty">库存数量</label>
          <input id="item-qty" v-model.number="form.quantity" type="number" min="0" step="1" inputmode="numeric" class="input" required :autofocus="counting" @focus="$event.target.select()" />
        </div>
      </div>
      <div v-if="helpable" class="flex items-center gap-3">
        <button type="button" class="btn btn-secondary" :disabled="helping || !form.name.trim() || !blanks.length" @click="help"><Icon name="spark" :size="18" />{{ helping ? '正在想…' : '帮我填' }}</button>
        <p :class="['min-w-0 flex-1 text-[13px] leading-5', helped && !helped.ok ? 'text-red-700' : 'text-slate-500']" role="status">{{ helped ? helped.text : blanks.length ? `按名字补上空着的${names(blanks)}` : '' }}</p>
      </div>
      <div>
        <label class="field" for="item-alias">别的叫法</label>
        <input id="item-alias" v-model="form.aliases" :class="['input', fresh.includes('aliases') && 'fresh']" autocomplete="off" placeholder="例如 邦迪、创口贴" />
        <p class="hint mt-1">说这些叫法也能找到它，用顿号隔开。</p>
      </div>
      <div class="grid grid-cols-2 gap-3">
        <div>
          <label class="field" for="item-category">分类</label>
          <input id="item-category" v-model="form.category" :class="['input', fresh.includes('category') && 'fresh']" list="item-categories" autocomplete="off" />
          <datalist id="item-categories"><option v-for="c in categories" :key="c" :value="c" /></datalist>
        </div>
        <div>
          <label class="field" for="item-tags">标签</label>
          <input id="item-tags" v-model="form.tags" :class="['input', fresh.includes('tags') && 'fresh']" autocomplete="off" />
        </div>
      </div>
      <div>
        <label class="field" for="item-note">备注</label>
        <textarea id="item-note" v-model="form.note" rows="3" class="input" placeholder="用途、保质期、型号，都有助于按需要推荐"></textarea>
      </div>

      <div>
        <button type="button" class="btn btn-ghost -ml-3" :aria-expanded="more" @click="more = !more">
          价格和摆放位置<Icon name="down" :size="16" :class="['transition-transform duration-150', more && 'rotate-180']" />
        </button>
        <div v-if="more" class="mt-2 grid grid-cols-3 gap-3">
          <div>
            <label class="field" for="item-price">价格（元）</label>
            <input id="item-price" v-model.number="form.price" type="number" min="0" step="any" inputmode="decimal" class="input" />
          </div>
          <div>
            <label class="field" for="item-x">偏右（厘米）</label>
            <input id="item-x" v-model.number="form.pos_x" type="number" step="any" class="input" placeholder="自动" />
          </div>
          <div>
            <label class="field" for="item-z">偏前（厘米）</label>
            <input id="item-z" v-model.number="form.pos_z" type="number" step="any" class="input" placeholder="自动" />
          </div>
          <p class="hint col-span-3">从所在位置的正中算起，往左、往后填负数。留空就在 3D 里自动摆开。</p>
        </div>
      </div>
    </form>
    <template #actions>
      <button type="submit" form="item-form" class="btn btn-primary" :disabled="busy">{{ item ? '保存' : '添加' }}</button>
      <button v-if="!item" type="button" class="btn btn-secondary" :disabled="busy" @click="save(true)">添加并继续</button>
      <button v-if="item" type="button" class="btn btn-danger ml-auto" :disabled="busy" @click="remove"><Icon name="trash" />删除</button>
    </template>
  </Sheet>
</template>

<style scoped>
.fresh { animation: fresh 2.4s ease-out; }
@keyframes fresh { 0%, 40% { @apply bg-indigo-50; } }
</style>
