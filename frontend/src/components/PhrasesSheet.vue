<script setup>
// 自己定“可以这样说”里有哪几句。一句都不留, 就还是按家里的东西自动出。
import { computed, nextTick, ref } from 'vue'
import { api } from '../api'
import { fail, notify } from '../composables/useToast'
import Icon from './Icon.vue'
import Sheet from './Sheet.vue'

const props = defineProps({
  phrases: { type: Array, required: true },       // 现在显示着的几句
  custom: Boolean,                                 // 是自己定的, 不是自动出的
})
const emit = defineEmits(['close', 'saved'])

const MOST = 30                                    // 和后端一致
let nextId = 0
const row = (text = '') => ({ id: nextId++, text })
const rows = ref(props.phrases.map(row))
const list = ref(null), busy = ref(false)
const clean = computed(() => [...new Set(rows.value.map((r) => r.text.trim()).filter(Boolean))])
const dirty = computed(() => JSON.stringify(clean.value) !== JSON.stringify(props.phrases))

async function add(after = rows.value.length - 1) {
  if (rows.value.length >= MOST) return
  rows.value.splice(after + 1, 0, row())
  await nextTick()
  list.value.querySelectorAll('input')[after + 1]?.focus()
}
function up(i) { rows.value.splice(i - 1, 2, rows.value[i], rows.value[i - 1]) }
function close() { if (!dirty.value || confirm('改动还没保存，要放弃吗？')) emit('close') }
async function save(phrases) {
  busy.value = true
  try {
    await api.updateSettings({ voice: { phrases } })
    notify(phrases.length ? '已保存' : '改回自动出了')
    emit('saved')
  } catch (e) { fail('没保存上', e) } finally { busy.value = false }
}
</script>

<template>
  <Sheet title="可以这样说" note="写上常说的话，点一下就问，不用开口。" @close="close">
    <form id="phrases" @submit.prevent="save(clean)">
      <ul ref="list" class="space-y-2">
        <li v-for="(r, i) in rows" :key="r.id" class="flex items-center gap-1">
          <input v-model="r.text" class="input min-w-0 flex-1" maxlength="60" autocomplete="off" enterkeyhint="next" :aria-label="`第 ${i + 1} 句`"
                 placeholder="例如 冰箱里还有什么" @keydown.enter.prevent="$event.isComposing || add(i)" />
          <button type="button" class="btn btn-ghost btn-icon flex-none" :disabled="!i" :aria-label="`第 ${i + 1} 句往上挪`" @click="up(i)"><Icon name="up" :size="18" /></button>
          <button type="button" class="btn btn-ghost btn-icon flex-none" :aria-label="`删掉第 ${i + 1} 句`" @click="rows.splice(i, 1)"><Icon name="trash" :size="18" /></button>
        </li>
      </ul>
    </form>
    <button v-if="rows.length < MOST" type="button" class="btn btn-secondary mt-3" @click="add()"><Icon name="plus" :size="18" />加一句</button>
    <p class="hint mt-4">找东西、放东西、遇到了什么事都行。会改库存的话，点了也会先给你看要改什么。</p>
    <template #actions>
      <button v-if="custom" type="button" class="btn btn-ghost mr-auto" :disabled="busy" @click="save([])">改回自动出</button>
      <button type="button" class="btn btn-ghost ml-auto" :disabled="busy" @click="close">取消</button>
      <button type="submit" form="phrases" class="btn btn-primary" :disabled="busy || !dirty">{{ busy ? '保存中…' : '保存' }}</button>
    </template>
  </Sheet>
</template>
