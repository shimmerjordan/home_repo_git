import { createApp } from 'vue'
import App from './App.vue'
import './style.css'
import { installClientLog } from './composables/useClientLog'

installClientLog()

// 重新部署以后, 还开着的旧页面要的那几块代码已经不在了 (文件名带指纹)。自动刷新一次拿新的;
// 一分钟内刚刷过还不行, 那就是网络的事, 不来回刷。
window.addEventListener('vite:preloadError', (e) => {
  try {
    if (Date.now() - sessionStorage.getItem('storage.reloaded') < 60_000) return
    sessionStorage.setItem('storage.reloaded', Date.now())
  } catch { return }
  e.preventDefault()
  location.reload()
})

createApp(App).mount('#app')
