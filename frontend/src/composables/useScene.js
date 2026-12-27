// 3D 画面那一大块 (three.js) 单独下载, 语音页和空间页都从这里拿。没到之前先占着位置,
// 要它办的事记下最后一件, 到了补上。
import { defineAsyncComponent, h, ref, watch } from 'vue'

export const Scene3D = defineAsyncComponent({
  loader: () => import('../components/Scene3D.vue'),
  loadingComponent: { render: () => h('div', { class: 'skeleton h-full' }) },
  errorComponent: { render: () => h('p', { class: 'grid h-full place-items-center bg-[#e6e2da] p-6 text-center text-sm text-slate-600' }, '3D 画面没下载下来，刷新一下页面再试') },
  delay: 0,
})

export function useScene() {
  const scene = ref(null)
  let todo = null
  // 模板里写 :ref="holdScene"。占位的那块也会报到这儿来 (Vue 把 ref 一并传给了它), 真的画面才算
  const holdScene = (c) => { scene.value = c?.focusItems ? c : null }
  const withScene = (work) => { if (scene.value) work(scene.value); else todo = work }
  watch(scene, (s) => { if (!s || !todo) return; const work = todo; todo = null; work(s) })
  return { scene, holdScene, withScene }
}
