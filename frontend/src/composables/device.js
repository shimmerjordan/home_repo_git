// 这是台什么设备: 只用来决定 3D 画面默认画多细、要不要自己打开。用户改过的设置总是优先。

const here = () => (typeof navigator === 'undefined' ? {} : {
  ua: navigator.userAgent, platform: navigator.platform, touches: navigator.maxTouchPoints, memory: navigator.deviceMemory,
  screen: [window.screen?.width, window.screen?.height], coarse: !!window.matchMedia?.('(pointer: coarse)').matches,
})
// iPad 上的 Safari 默认自称是 Mac, 靠能多点触控认出来 —— 真的 Mac 都没有触摸屏
const isPad = ({ ua = '', platform, touches }) => /iPad/.test(ua) || (platform === 'MacIntel' && touches > 1)

// 平板和手机
export function isTouch(d = here()) {
  return isPad(d) || /iPhone|iPod|Android/.test(d.ua || '') || !!d.coarse
}

// 内存和显卡都很紧张的旧设备。
//
// 苹果不告诉网页自己是哪一代, 只能看屏幕: 1080 点以内的 iPad 都是带 Home 键的 9.7 / 10.2 寸和旧 mini
// (第 5～9 代、Air 2、mini 4～5), 内存 2～3 GB; 736 点以内的 iPhone 同理。里面有几款其实还行,
// 当旧的算只是画得朴素一点; 反过来, 把旧的当新的, 整页会卡死。
export function isWeak(d = here()) {
  const long = Math.max(...(d.screen || []).map((v) => v || Infinity))
  if (isPad(d)) return long <= 1080
  if (/iPhone|iPod/.test(d.ua || '')) return long <= 736
  return d.memory <= 2                 // 只有 Chrome 系的浏览器会说 (3 GB 以内报 2)
}
