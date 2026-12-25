// 后端的话群机器人和日志也在用, 标点是半角的; 界面上统一成全角。
const WIDE = { ',': '，', ':': '：', ';': '；', '?': '？', '!': '！' }
const wide = (mark) => WIDE[mark.trim()]
export const zh = (s) => String(s || '')
  .replace(/\s*\(([^()]*[一-鿿×][^()]*)\)\s*/g, '（$1）')
  .replace(/\s*[,:;?!]\s*(?=[一-鿿「（“])/g, wide)                      // 后面是中文
  .replace(/([一-鿿」）”]\s*)([,:;?!])(?:\s+|$)/g, (_, before, mark) => before.trim() + WIDE[mark])      // 前面是中文
