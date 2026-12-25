// 服务端给的时间写成人看的。不带时区的是服务器本机时间; 小程序那版写的是带 Z 的 UTC, 浏览器会换算。
export const clock = (at) => new Date(at).toTimeString().slice(0, 5)
export function day(at) {
  const d = new Date(at), today = new Date()
  if (d.toDateString() === today.toDateString()) return '今天'
  return `${d.getFullYear() === today.getFullYear() ? '' : `${d.getFullYear()}年`}${d.getMonth() + 1}月${d.getDate()}日`
}
