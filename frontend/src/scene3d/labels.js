// 印在东西上的字: 药盒正面、书脊、收纳箱的标签。
//
// 全场的字画在同一张画布里, 一个名字占一格, 所有贴面共用一种材质。画布是白底深色字, 底色由
// 顶点色乘上去 —— 同一格文字可以印在白盒子上, 也可以印在牛皮纸标签上。
import * as THREE from 'three'

const FONT = '"PingFang SC","Noto Sans CJK SC","Source Han Sans SC","Microsoft YaHei","Hiragino Sans GB",sans-serif'

// lite: 省电画质。每格小一半多、格子也少一半, 从 22 MB 显存降到 5 MB。
export function createLabels({ lite = false } = {}) {
  const COLS = 8, ROWS = lite ? 20 : 32, S = lite ? 0.625 : 1, W = 256 * S, H = 64 * S
  const canvas = document.createElement('canvas')
  canvas.width = COLS * W; canvas.height = ROWS * H
  const g = canvas.getContext('2d', { willReadFrequently: lite })      // 省电画质要整张读出来, 交给算图的线程
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.anisotropy = lite ? 4 : 8
  const cells = new Map()
  let next = 0

  function reset() {
    cells.clear()
    next = 1                       // 第 0 格永远是空白: 格子用完了, 或者不需要字的时候用它
    g.fillStyle = '#fff'
    g.fillRect(0, 0, canvas.width, canvas.height)
    texture.needsUpdate = true
  }

  const uv = (i) => {
    const c = i % COLS, r = Math.floor(i / COLS), px = 1.5 / canvas.width, py = 1.5 / canvas.height
    return [c / COLS + px, 1 - (r + 1) / ROWS + py, (c + 1) / COLS - px, 1 - r / ROWS - py]
  }

  // 字号从大到小试, 直到一行放得下; 实在太长就截断。
  function fit(text, max, big) {
    for (let size = big; size >= 20 * S; size -= 2 * S) {
      g.font = `600 ${size}px ${FONT}`
      if (g.measureText(text).width <= max) return text
    }
    let s = text
    while (s.length > 1 && g.measureText(s + '…').width > max) s = s.slice(0, -1)
    return s + '…'
  }

  function paint(i, text, vertical) {
    const x = (i % COLS) * W, y = Math.floor(i / COLS) * H
    g.save()
    g.beginPath(); g.rect(x, y, W, H); g.clip()
    g.fillStyle = '#2b2a28'
    g.textAlign = 'center'; g.textBaseline = 'middle'
    // 竖排的书脊: 贴上去时整格会顺时针转 90°, 所以汉字先逐个往回转, 贴好后字是正的、从上往下读。
    const upright = vertical && /[一-鿿]/.test(text)
    if (upright) {
      const chars = [...text].slice(0, 9), step = Math.min(44 * S, (W - 16 * S) / chars.length)
      g.font = `600 ${Math.min(42 * S, step * 0.96)}px ${FONT}`
      chars.forEach((ch, k) => {
        g.save()
        g.translate(x + W / 2 + (k - (chars.length - 1) / 2) * step, y + H / 2)
        g.rotate(-Math.PI / 2)
        g.fillText(ch, 0, 2 * S)
        g.restore()
      })
    } else {
      g.fillText(fit(text, W - 20 * S, 42 * S), x + W / 2, y + H / 2 + 2 * S)
    }
    g.restore()
  }

  reset()
  return {
    texture,
    reset,
    blank: uv(0),
    // 某段文字在图集里的位置 [u0, v0, u1, v1]。
    rect(text, { vertical = false } = {}) {
      const key = (vertical ? '|' : '-') + text
      let i = cells.get(key)
      if (i === undefined) {
        if (!text || next >= COLS * ROWS) return uv(0)
        i = next++
        cells.set(key, i)
        paint(i, text, vertical)
        texture.needsUpdate = true
      }
      return uv(i)
    },
    dispose() { texture.dispose() },
  }
}
