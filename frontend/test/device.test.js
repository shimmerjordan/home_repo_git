// 哪些设备算"旧的": 默认省电画质, 3D 等人点了才打开。
import assert from 'node:assert/strict'
import test from 'node:test'
import { isTouch, isWeak } from '../src/composables/device.js'

const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.7 Safari/605.1.15'
const pad = (w, h, more) => ({ ua: MAC, platform: 'MacIntel', touches: 5, screen: [w, h], coarse: true, ...more })
const phone = (w, h) => ({ ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_7 like Mac OS X) AppleWebKit/605.1.15', platform: 'iPhone', touches: 5, screen: [w, h], coarse: true })
const android = (memory) => ({ ua: 'Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36', platform: 'Linux armv81', touches: 5, screen: [393, 873], coarse: true, memory })

test('iPad: 带 Home 键的那些算旧的, 横着竖着都一样', () => {
  for (const [name, w, h] of [['第 6 代', 768, 1024], ['第 6 代横着', 1024, 768], ['第 7～9 代', 810, 1080], ['mini 5', 768, 1024]]) assert.equal(isWeak(pad(w, h)), true, name)
  for (const [name, w, h] of [['第 10 代 / Air 4', 820, 1180], ['mini 6', 744, 1133], ['Pro 11', 834, 1194], ['Pro 12.9', 1024, 1366], ['Pro 10.5', 834, 1112]]) assert.equal(isWeak(pad(w, h)), false, name)
})

test('iPad 上换成 Chrome、或者请求移动版网站, 判断不变', () => {
  const asPad = (os) => `Mozilla/5.0 (iPad; CPU OS ${os} like Mac OS X) AppleWebKit/605.1.15`
  assert.equal(isWeak(pad(768, 1024, { ua: `${asPad('17_7')} CriOS/130.0 Mobile/15E148 Safari/604.1`, platform: 'iPad' })), true)
  assert.equal(isWeak(pad(834, 1194, { ua: asPad('17_7'), platform: 'iPad' })), false)
})

test('iPhone 和安卓', () => {
  assert.equal(isWeak(phone(375, 667)), true)            // 8 / SE
  assert.equal(isWeak(phone(414, 736)), true)            // 8 Plus
  assert.equal(isWeak(phone(390, 844)), false)
  assert.equal(isWeak(android(2)), true)
  assert.equal(isWeak(android(8)), false)
  assert.equal(isWeak(android(undefined)), false)        // Firefox 不说内存多大, 当它没问题
})

test('电脑不算旧, 真的 Mac 也不会被认成 iPad', () => {
  const mac = { ua: MAC, platform: 'MacIntel', touches: 0, screen: [1440, 900], coarse: false }
  assert.equal(isWeak(mac), false)
  assert.equal(isTouch(mac), false)
  assert.equal(isWeak({ ...mac, screen: [1024, 640] }), false)          // 屏幕缩放开得大的小笔记本
  assert.equal(isWeak({ ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0', platform: 'Win32', touches: 0, screen: [1920, 1080], memory: 8 }), false)
})

test('平板和手机都是触屏; 什么都没报上来时不瞎猜', () => {
  for (const d of [pad(768, 1024), pad(1024, 1366), phone(390, 844), android(8)]) assert.equal(isTouch(d), true)
  assert.equal(isTouch({}), false)
  assert.equal(isWeak({}), false)
  assert.equal(isWeak(pad(undefined, undefined)), false)
})
