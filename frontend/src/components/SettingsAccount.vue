<script setup>
// 账号: 改口令、退出。账号固定是 admin。
import PasswordForm from './PasswordForm.vue'
import { api } from '../api'
import { fail, notify } from '../composables/useToast'

async function logout() {
  try { await api.logout(); location.reload() } catch (e) { fail('退出失败', e) }
}
</script>

<template>
  <div class="card divide-y divide-slate-200">
    <div class="p-4 sm:p-5">
      <h3 class="mb-3 text-sm font-semibold text-slate-900">修改口令</h3>
      <PasswordForm ask-old class="max-w-xs" label="改口令" @done="notify('口令已改，别的设备要重新登录')" />
    </div>
    <div class="p-4 sm:p-5">
      <button type="button" class="btn btn-secondary" @click="logout">退出登录</button>
    </div>
  </div>
</template>
