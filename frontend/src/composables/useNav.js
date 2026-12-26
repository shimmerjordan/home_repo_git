// 页面之间的跳转: 去哪个标签、标签里的哪一节, 以及到了之后要看哪个位置 / 物品。
//
// 标签写在 URL 的 hash 里 (#tab=records&view=changes), 刷新和分享链接都停在同一页。
// 不需要完整的路由库, 也不用 nginx 配 rewrite。
import { reactive, watch } from 'vue'

export const TABS = [
  { id: 'voice', label: '语音', icon: 'mic' },
  { id: 'items', label: '物品', icon: 'items' },
  { id: 'space', label: '空间', icon: 'space' },
  { id: 'records', label: '记录', icon: 'history' },
  { id: 'settings', label: '设置', icon: 'settings' },
]

// 有小节的标签, 第一个是默认
const VIEWS = {
  records: ['moves', 'changes'],
  settings: ['ai', 'voice', 'bots', 'https', 'backup', 'account', 'diag'],
}

// 以前是 9 个标签, 收藏夹里的旧链接要继续能用
const MOVED = {
  locations: ['items'], building: ['space'], log: ['records', 'moves'],
  audit: ['records', 'changes'], logs: ['settings', 'diag'], backup: ['settings', 'backup'],
}

const nav = reactive({
  tab: 'voice',
  view: Object.fromEntries(Object.entries(VIEWS).map(([k, v]) => [k, v[0]])),
  target: null,          // { locationId } 或 { itemId }, 由目标页取走后清空
})

function readHash() {
  const q = new URLSearchParams(window.location.hash.slice(1))
  const [tab, view = q.get('view')] = MOVED[q.get('tab')] || [q.get('tab')]
  nav.tab = TABS.some((t) => t.id === tab) ? tab : 'voice'
  if (VIEWS[nav.tab]?.includes(view)) nav.view[nav.tab] = view
}

if (typeof window !== 'undefined') {
  readHash()
  window.addEventListener('hashchange', readHash)
  // replaceState: 点标签不往浏览历史里堆记录
  watch(() => `#tab=${nav.tab}${nav.view[nav.tab] ? `&view=${nav.view[nav.tab]}` : ''}`, (next) => {
    if (window.location.hash !== next) history.replaceState(null, '', next)
  }, { immediate: true })
}

function go(tab, { view, ...target } = {}) {
  if (view) nav.view[tab] = view
  nav.target = Object.keys(target).length ? target : null
  nav.tab = tab
}

// 目标页用它取走跳转时带来的东西; 没有就是 null
function takeTarget() {
  const t = nav.target
  nav.target = null
  return t
}

export function useNav() { return { nav, go, takeTarget } }
