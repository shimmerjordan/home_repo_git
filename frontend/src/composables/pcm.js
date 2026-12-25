// 录音里纯计算的部分: 换成 16 kHz、拼成 WAV、听出有没有人在说话。不碰浏览器接口, 在 Node 里也能跑。

export const RATE = 16_000            // 后端的识别模型要的采样率
const FRAME = RATE / 50               // 每 20 毫秒看一次响度

const gcd = (a, b) => (b ? gcd(b, a % b) : a)

// 麦克风的采样率由设备定 (iPad 多是 48000, 接上蓝牙耳机会变), 自己换成 16000。
// 要先滤掉 8 kHz 以上的, 不然高音会折回来变成杂音。返回的函数可以一块接一块地喂。
export function resampler(from) {
  if (from === RATE) return (block) => block
  const unit = gcd(from, RATE), up = RATE / unit, down = from / unit
  const cut = Math.min(1, up / down) * 0.92
  const half = Math.ceil(16 / cut)
  // 输出的点落在两个输入点之间的不同位置, 每种位置一组系数
  const bank = Array.from({ length: up }, (_, p) => {
    const h = Float32Array.from({ length: 2 * half }, (_, i) => {
      const x = i - half + 1 - p / up
      return (x ? Math.sin(Math.PI * cut * x) / (Math.PI * x) : cut) * (0.5 + 0.5 * Math.cos((Math.PI * x) / (half + 1)))
    })
    const total = h.reduce((a, b) => a + b, 0)
    return h.map((v) => v / total)
  })
  let held = new Float32Array(half - 1)
  let at = 0
  return (block) => {
    const x = new Float32Array(held.length + block.length)
    x.set(held)
    x.set(block, held.length)
    const out = new Float32Array(Math.max(0, Math.ceil(((x.length - 2 * half + 1) * up - at) / down)))
    for (let k = 0; k < out.length; k++, at += down) {
      const h = bank[at % up], n = Math.floor(at / up)
      let sum = 0
      for (let i = 0; i < h.length; i++) sum += x[n + i] * h[i]
      out[k] = sum
    }
    const used = Math.min(Math.floor(at / up), x.length)
    held = x.slice(used)
    at -= used * up
    return out
  }
}

export function toInt16(x) {
  return Int16Array.from(x, (v) => Math.max(-1, Math.min(1, v)) * 32767)
}

// 一串 Int16Array → 单声道 WAV
export function wav(chunks) {
  const bytes = 2 * chunks.reduce((n, c) => n + c.length, 0)
  const head = new DataView(new ArrayBuffer(44))
  const text = (at, s) => [...s].forEach((c, i) => head.setUint8(at + i, c.charCodeAt(0)))
  text(0, 'RIFF'); head.setUint32(4, 36 + bytes, true); text(8, 'WAVEfmt ')
  head.setUint32(16, 16, true); head.setUint16(20, 1, true); head.setUint16(22, 1, true)
  head.setUint32(24, RATE, true); head.setUint32(28, 2 * RATE, true); head.setUint16(32, 2, true); head.setUint16(34, 16, true)
  text(36, 'data'); head.setUint32(40, bytes, true)
  return new Blob([head, ...chunks], { type: 'audio/wav' })
}

// 听出有没有人在说话。跟这间屋子安静时的响度比, 所以风扇一直转着也不碍事。时间都是录音里的毫秒数。
//   talked  累计说了多久, 一声短响不算    began / last  头一声、最后一声
const ABOVE = 5                       // 比底噪响这么多分贝才算人声
const BELOW = 26                      // 比说话最响处低这么多的不算: 余音、远处的电视
export function createEar() {
  const ear = { now: 0, talked: 0, began: 0, last: 0 }
  const raw = [], calm = []           // 最近 0.1 秒每帧的响度; 最近 2 秒里它的平均
  let smooth = null, top = -Infinity, streak = 0
  let hum = 0, before = 0, sum = 0, n = 0

  function frame(level) {
    ear.now += 20
    smooth = smooth === null ? level : smooth + 0.4 * (level - smooth)
    if (raw.push(level) > 5) raw.shift()
    if (calm.push(raw.reduce((a, b) => a + b, 0) / raw.length) > 100) calm.shift()
    top -= 0.1
    streak = smooth > Math.max(Math.min(...calm) + ABOVE, top - BELOW, -70) ? streak + 1 : 0
    if (streak < 2) {                 // 一声短响之后没了下文, 不当说话
      if (ear.talked < 200 && ear.now - ear.last > 1000) ear.talked = 0
      return
    }
    top = Math.max(top, smooth)
    if (!ear.talked) ear.began = ear.now - 40
    ear.talked += streak === 2 ? 40 : 20
    ear.last = ear.now
  }
  ear.push = (samples) => {
    for (const v of samples) {
      hum = 0.94 * (hum + v - before)       // 滤掉嗡嗡的低频
      before = v
      sum += hum * hum
      if (++n === FRAME) { frame(10 * Math.log10(sum / FRAME + 1e-9)); sum = n = 0 }
    }
  }
  ear.forget = () => { ear.talked = 0; top = -Infinity }      // 刚才那些是杂音, 从头听
  return ear
}
