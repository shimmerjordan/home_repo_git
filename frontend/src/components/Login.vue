<script setup>
// 整页的门: 没登录时输账号口令; 还是初始口令时, 先设一个新的才能进。
import { ref } from 'vue'
import Icon from './Icon.vue'
import PasswordForm from './PasswordForm.vue'
import { api } from '../api'
import { auth } from '../composables/useAuth'
import { reason } from '../composables/useToast'

const username = ref('admin')
const password = ref('')
const busy = ref(false)
const error = ref('')
// 整页重来, 各页的数据按登录后的身份重新拉
const reload = () => location.reload()

async function submit() {
  if (!password.value || busy.value) return
  busy.value = true
  error.value = ''
  try {
    await api.login(username.value, password.value)
    reload()
  } catch (e) {
    error.value = reason(e)
    busy.value = false
  }
}
</script>

<template>
  <div class="min-h-full grid place-items-center bg-slate-100 p-4">
    <div class="card w-full max-w-xs space-y-4 p-6">
      <div class="flex items-center gap-2.5">
        <span class="grid place-items-center w-8 h-8 rounded-lg bg-slate-900 text-white"><Icon name="home" :size="18" /></span>
        <h1 class="font-semibold text-slate-900">语音仓储管家</h1>
      </div>

      <form v-if="auth.locked" class="space-y-4" @submit.prevent="submit">
        <label class="block">
          <span class="field">账号</span>
          <input v-model="username" name="username" autocomplete="username" autocapitalize="off" spellcheck="false" class="input" />
        </label>
        <label class="block">
          <span class="field">口令</span>
          <input v-model="password" type="password" name="password" autocomplete="current-password" class="input" autofocus />
        </label>
        <p v-if="error" class="text-sm text-red-700" role="alert">{{ error }}</p>
        <button type="submit" class="btn btn-primary w-full" :disabled="busy || !username || !password">{{ busy ? '登录中…' : '登录' }}</button>
      </form>

      <template v-else>
        <p class="text-sm leading-6 text-slate-600">现在还是初始口令，换一个才能继续用。</p>
        <PasswordForm wide label="保存并进入" @done="reload" />
      </template>
    </div>
  </div>
</template>
