<script setup>
// 跟随文字颜色。只有图标、没有文字的按钮要自己写 aria-label。
import { PATHS } from './icons'
defineProps({ name: { type: String, required: true }, size: { type: Number, default: 20 } })
</script>

<template>
  <svg :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"
       stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="flex-none">
    <path :d="PATHS[name] || PATHS.pin" />
  </svg>
</template>
