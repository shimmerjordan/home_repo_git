<script setup>
// 密钥输入框。后端不回传已保存的密钥, 只知道设过没有, 所以留空就是不改。
defineProps({ label: { type: String, required: true }, isSet: Boolean, placeholder: { type: String, default: '' } })
const value = defineModel({ type: String, default: '' })
</script>

<template>
  <label class="block">
    <span class="field">{{ label }}</span>
    <input v-model="value" type="password" class="input" autocomplete="new-password" spellcheck="false"
           :placeholder="isSet ? '已经设过，不改就留空' : placeholder" />
    <slot />
  </label>
</template>
