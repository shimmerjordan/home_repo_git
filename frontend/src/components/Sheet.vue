<script setup>
// 侧滑面板: 宽屏从右边滑出, 窄屏从底部升起。用 v-if 控制, 挂载即打开。
// 建在原生 <dialog> 上: 焦点圈在里面、背后不可点、Esc 关闭都由浏览器负责。
// 这里只报一声 close, 关不关由用的那边定 (可能有没保存的改动), v-if 去掉才真的关。
import { ref, nextTick, onActivated, onMounted, onBeforeUnmount } from 'vue'
import Icon from './Icon.vue'
import Toast from './Toast.vue'

defineProps({ title: { type: String, required: true }, note: { type: String, default: '' } })
const emit = defineEmits(['close'])

// Safari 15.4 以前没有 showModal, 退化成一块固定的面板, 遮罩和 Esc 自己来
const modal = !!window.HTMLDialogElement?.prototype.showModal
const el = ref(null)
let gone = false

function show() {
  // 切走标签页再切回来时 open 还在, 却已经不是模态的了: 背后能点, Esc 也关不掉。先去掉再打开。
  el.value.removeAttribute('open')
  if (modal) el.value.showModal()
  else { el.value.setAttribute('open', ''); el.value.focus() }
}
function close() { emit('close') }
// 连按两次 Esc, 第二次浏览器会不由分说自己关掉: 这时拦不住, 紧接着还有一声 close, 在这里也报就要问人两遍
function cancel(ev) {
  if (!ev.cancelable) return
  ev.preventDefault()
  close()
}
// 那边不肯关的话重新打开, 不然这块面板再也出不来
async function closed() {
  if (gone) return
  close()
  await nextTick()
  if (!gone) show()
}

onMounted(show)
onActivated(show)
onBeforeUnmount(() => { gone = true; if (modal) el.value?.close() })
</script>

<template>
  <div class="contents">
    <div v-if="!modal" class="sheet-scrim" @click="close" />
    <dialog ref="el" class="sheet" :role="modal ? undefined : 'dialog'" :tabindex="modal ? undefined : -1" :aria-label="title"
            @cancel.self="cancel" @close="closed" @click.self="close" @keydown.esc="modal || close()">
      <div class="h-full flex flex-col">
        <header class="flex items-start gap-3 pl-5 pr-2 pt-3 pb-3 border-b border-slate-200">
          <div class="flex-1 min-w-0 pt-1.5">
            <h2 class="text-lg font-semibold leading-6 text-slate-900 break-words">{{ title }}</h2>
            <p v-if="note" class="hint">{{ note }}</p>
          </div>
          <button type="button" class="btn btn-ghost btn-icon" aria-label="关闭" @click="close"><Icon name="close" /></button>
        </header>
        <div class="flex-1 min-h-0 overflow-y-auto overscroll-contain px-5 py-4"><slot /></div>
        <div class="relative">
          <Toast docked />       <!-- 面板盖在整页上面, 页面底部那条提示看不见 -->
          <footer v-if="$slots.actions" class="flex flex-wrap items-center gap-2 px-5 py-3 border-t border-slate-200 bg-white">
            <slot name="actions" />
          </footer>
        </div>
      </div>
    </dialog>
  </div>
</template>
