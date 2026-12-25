<script setup>
// "更多"按钮 + 弹出菜单。菜单用 fixed 定位, 所以放在会滚动的列表里也不会被裁掉。
// 点里面的 <button> 或 <a> 会关闭菜单; <label>(开关项)不关, 方便连着改几项。
import { ref, nextTick, onBeforeUnmount } from 'vue'
import Icon from './Icon.vue'

defineProps({
  label: { type: String, default: '更多' },
  icon: { type: String, default: 'more' },
  text: { type: String, default: '' },        // 给了就显示文字, 不给只有图标
  kind: { type: String, default: 'btn-ghost' },
})

const open = ref(false)
const button = ref(null)
const menu = ref(null)
const at = ref({})

async function toggle() {
  if (open.value) return close()
  open.value = true
  at.value = { visibility: 'hidden' }
  await nextTick()
  const b = button.value.getBoundingClientRect(), m = menu.value.getBoundingClientRect()
  const below = b.bottom + 4 + m.height <= window.innerHeight - 8
  at.value = {
    left: `${Math.max(8, Math.min(b.right - m.width, window.innerWidth - m.width - 8))}px`,
    top: `${below ? b.bottom + 4 : Math.max(8, b.top - 4 - m.height)}px`,
  }
  document.addEventListener('pointerdown', outside, true)
  document.addEventListener('keydown', onKey, true)
  window.addEventListener('scroll', onScroll, true)
  window.addEventListener('resize', close)
}
function close() {
  open.value = false
  document.removeEventListener('pointerdown', outside, true)
  document.removeEventListener('keydown', onKey, true)
  window.removeEventListener('scroll', onScroll, true)
  window.removeEventListener('resize', close)
}
// 菜单项这就没了, 焦点要赶在它自己的处理之前还回来(捕获阶段): 它打开的面板关掉时才知道还给谁
const isItem = (ev) => !!ev.target.closest('button, a')
const handBack = (ev) => { if (isItem(ev)) button.value?.focus() }
const pick = (ev) => { if (isItem(ev)) close() }
const outside = (ev) => { if (!menu.value?.contains(ev.target) && !button.value?.contains(ev.target)) close() }
const onScroll = (ev) => { if (!menu.value?.contains(ev.target)) close() }
function onKey(ev) {
  if (ev.key !== 'Escape') return
  ev.stopPropagation(); ev.preventDefault()
  close()
  button.value?.focus()
}
onBeforeUnmount(close)
</script>

<template>
  <span class="inline-flex">
    <button ref="button" type="button" :class="['btn', kind, !text && 'btn-icon']" :aria-label="text ? undefined : label"
            :title="text ? undefined : label" aria-haspopup="true" :aria-expanded="open" @click.stop="toggle">
      <Icon :name="icon" /><span v-if="text">{{ text }}</span>
    </button>
    <span v-if="open" ref="menu" class="menu" :style="at" @click.capture="handBack" @click.stop="pick"><slot /></span>
  </span>
</template>
