<script setup>
// 设新口令: 首次登录和「设置 › 账号」共用。askOld: 改的时候要先报当前口令。
import { ref } from 'vue'
import { api } from '../api'
import { reason } from '../composables/useToast'

defineProps({ askOld: Boolean, wide: Boolean, label: { type: String, default: '保存' } })
const emit = defineEmits(['done'])
const MIN = 8               // 和服务端的 auth.MIN_LENGTH 一致

const old = ref('')
const next = ref('')
const again = ref('')
const busy = ref(false)
const error = ref('')

async function submit() {
  if (busy.value) return
  if (next.value.length < MIN) return void (error.value = `新口令至少 ${MIN} 位`)
  if (next.value !== again.value) return void (error.value = '两次输入的不一样')
  busy.value = true
  error.value = ''
  try {
    await api.changePassword(old.value, next.value)
    old.value = next.value = again.value = ''
    emit('done')
  } catch (e) {
    error.value = reason(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <form class="space-y-4" @submit.prevent="submit">
    <!-- 给钥匙串一个账号名, 它才会更新存着的口令 -->
    <input type="text" name="username" autocomplete="username" value="admin" class="sr-only" tabindex="-1" aria-hidden="true" readonly />
    <label v-if="askOld" class="block">
      <span class="field">当前口令</span>
      <input v-model="old" type="password" autocomplete="current-password" class="input" />
    </label>
    <label class="block">
      <span class="field">新口令（至少 {{ MIN }} 位）</span>
      <input v-model="next" type="password" autocomplete="new-password" class="input" />
    </label>
    <label class="block">
      <span class="field">再输一次</span>
      <input v-model="again" type="password" autocomplete="new-password" class="input" />
    </label>
    <p v-if="error" class="text-sm text-red-700" role="alert">{{ error }}</p>
    <button type="submit" class="btn btn-primary" :class="wide && 'w-full'" :disabled="busy || !next || !again || (askOld && !old)">
      {{ busy ? '保存中…' : label }}
    </button>
  </form>
</template>
