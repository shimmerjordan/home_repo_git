// 登录状态。服务端默认要求登录; 设了 AUTH_DISABLED=1 时 required 恒为 false。
import { reactive } from 'vue'

export const auth = reactive({ checked: false, required: false, locked: false, mustChange: false })

export async function checkAuth() {
  try {
    const res = await fetch('/api/auth/status')
    if (res.ok) {
      const s = await res.json()
      auth.required = s.enabled
      auth.locked = s.enabled && !s.ok
      auth.mustChange = s.must_change
    }
  } catch { /* 连不上就照常进页面, 各页自己会说连不上 */ }
  auth.checked = true
}

// 任何接口说"需要登录"时调用: 会话过期或口令改过了
export function lock() {
  auth.required = true
  auth.locked = true
}

// 任何接口说"先改初始口令"时调用
export function requireNewPassword() {
  auth.required = true
  auth.mustChange = true
}
