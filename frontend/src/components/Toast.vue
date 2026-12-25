<script setup>
import { dismiss, toast } from '../composables/useToast'
import Icon from './Icon.vue'

defineProps({ docked: Boolean })          // 停在所在容器的上沿 (面板的按钮上方), 不贴屏幕底部

function act() { const run = toast.value.action.run; dismiss(); run() }
</script>

<template>
  <Transition name="toast">
    <div v-if="toast" :class="['toast', docked && 'docked']" :role="toast.kind === 'error' ? 'alert' : 'status'">
      <Icon v-if="toast.kind === 'error'" name="alert" :size="18" class="shrink-0 text-amber-300" />
      <span class="min-w-0 break-words">{{ toast.text }}</span>
      <button v-if="toast.action" class="shrink-0 font-medium underline underline-offset-4" @click="act">{{ toast.action.label }}</button>
      <button class="-mr-1.5 shrink-0 p-1.5 text-slate-300 hover:text-white" aria-label="关闭提示" @click="dismiss"><Icon name="close" :size="16" /></button>
    </div>
  </Transition>
</template>

<style scoped>
.toast {
  @apply fixed left-1/2 z-50 flex w-max -translate-x-1/2 items-center gap-3 rounded-xl bg-slate-900 px-4 py-2.5 text-sm text-white shadow-lg;
  bottom: calc(1rem + env(safe-area-inset-bottom) + var(--toast-lift, 0px));
  max-width: min(92vw, 34rem);
}
.docked { position: absolute; bottom: calc(100% + 0.5rem); max-width: calc(100% - 1.5rem); }
.toast-enter-active, .toast-leave-active { transition: opacity 0.18s, translate 0.18s ease-out; }
.toast-enter-from, .toast-leave-to { opacity: 0; translate: 0 8px; }
</style>
