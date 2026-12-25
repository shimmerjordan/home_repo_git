// 要绕一下浏览器才能办成的两件小事: 复制文字、把数据存成文件。

// 返回成没成。局域网 http 地址下浏览器不给 navigator.clipboard, 退回选中再复制的老办法。
export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true } catch {}
  const focused = document.activeElement
  const box = Object.assign(document.createElement('textarea'), { value: text, readOnly: true })
  box.style.cssText = 'position: fixed; top: 0; opacity: 0'
  ;(document.querySelector('dialog[open]') || document.body).append(box)      // 面板开着的时候, 它外面的东西选不中
  box.select()
  box.setSelectionRange(0, text.length)
  try { return document.execCommand('copy') } catch { return false } finally { box.remove(); focused?.focus() }
}

export function saveFile(blob, name) {
  const url = URL.createObjectURL(blob)
  Object.assign(document.createElement('a'), { href: url, download: name }).click()
  setTimeout(() => URL.revokeObjectURL(url), 10000)
}
