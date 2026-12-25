// 屏幕底部的一句话提示。带 action 时多一个按钮 (例如"撤销")。
import { ref } from 'vue'
import { zh } from './zh'

export const toast = ref(null)          // { text, kind: 'ok' | 'error', action?: { label, run } }
let timer = null

export function notify(text, { kind = 'ok', action = null } = {}) {
  clearTimeout(timer)
  toast.value = { text, kind, action }
  timer = setTimeout(() => { toast.value = null }, action || kind === 'error' ? 7000 : 3500)
}
export function dismiss() { clearTimeout(timer); toast.value = null }

// 接口报错形如 "409 Conflict: {"detail":"…"}", 给人看的只有后面那句。
// 不是 JSON 的是网关或框架自己的报错页, 只说个意思; detail 是数组的是哪个栏目填得不对。
const GATEWAY = { 413: '文件太大', 502: '服务端没有响应', 503: '服务端没有响应', 504: '服务端没有响应' }
export function reason(e) {
  const [, code, s] = String(e?.message || e).match(/^(?:(\d{3})\s+[\w\s]*:\s*)?([\s\S]*)$/)
  let d
  try { d = JSON.parse(s).detail } catch { return code ? `${GATEWAY[code] || '服务端出错了'}（${code}）` : plain(s) }
  if (Array.isArray(d)) return d.map((x) => `${x.loc?.[x.loc.length - 1]}: ${x.msg}`).join('; ')
  return typeof d === 'string' ? zh(plain(d)) : s
}
// 模型服务的报错是后端原样转来的: "LLM HTTP 401: {"error":{"message":"…"}}", 长的会从中间截断
const LLM = { 401: '密钥不对', 403: '密钥没有权限', 404: '地址或模型名不对', 429: '请求太频繁，或者额度用完了' }
function plain(s) {
  const m = s.match(/LLM HTTP (\d+): ([\s\S]*)/)
  if (!m) return /^(Failed to fetch|Load failed|NetworkError)/.test(s) ? '连不上服务端' : s.replace(/^LLM error: /, '')
  let said = (m[2].match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)/) || [])[1] || m[2]
  try { said = JSON.parse(`"${said}"`) } catch {}
  if (said.length > 120) said = `${said.slice(0, 120)}…`
  return `${LLM[m[1]] || '模型服务出错了'}（${m[1]}）。${said}`
}
export const fail = (what, e) => notify(`${what}：${reason(e)}`, { kind: 'error' })
