import { lock, requireNewPassword } from './composables/useAuth'

// In dev (vite) we go through the /api proxy. In prod (nginx) /api is reverse-proxied to backend.
const BASE = ''

// 报错统一成 "409 Conflict: 响应内容", 给人看之前由 useToast 的 reason() 取出那句话
async function send(path, opts) {
  const res = await fetch(BASE + path, opts)
  if (res.status === 401 && res.headers.get('x-login-required')) lock()
  if (res.status === 403 && res.headers.get('x-password-change')) requireNewPassword()
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}: ${await res.text().catch(() => '')}`)
  return res
}
async function request(path, opts = {}) {
  const res = await send(path, { headers: { 'Content-Type': 'application/json' }, ...opts })
  return res.status === 204 ? null : res.json()
}
// 传文件的走表单, Content-Type 由浏览器自己带上分隔符
async function upload(path, fields) {
  const body = new FormData()
  for (const [k, v] of Object.entries(fields)) body.append(k, ...[v].flat())
  return (await send(path, { method: 'POST', body })).json()
}

// 过滤掉 undefined / null / '' 再拼 query string —— 三个列表接口共用。
function qs(params = {}) {
  const s = new URLSearchParams(
    Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')
  ).toString()
  return s ? '?' + s : ''
}

export const api = {

  // 登录和改口令
  login: (username, password) => request('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) }),
  changePassword: (oldPassword, newPassword) =>
    request('/api/auth/password', { method: 'POST', body: JSON.stringify({ old_password: oldPassword, new_password: newPassword }) }),
  logout: () => request('/api/auth/logout', { method: 'POST' }),

  // items
  listItems: (params = {}) => request(`/api/items${qs(params)}`),
  createItem: (data) => request('/api/items', { method: 'POST', body: JSON.stringify(data) }),
  updateItem: (id, data) => request(`/api/items/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  getItem: (id) => request(`/api/items/${id}`),
  deleteItem: (id) => request(`/api/items/${id}`, { method: 'DELETE' }),
  exportItemsUrl: () => '/api/items/export.csv',
  importTemplateUrl: () => '/api/items/import-template.csv',
  // dryRun 只回要改什么, 不写库; clearEmpty: 表格里空着的格子也照着清空
  importItems: (file, { mode = 'upsert', clearEmpty = false, dryRun = false } = {}) =>
    upload(`/api/items/import?mode=${mode}&clear_empty=${clearEmpty}&dry_run=${dryRun}`, { file }),
  recordTx: (id, data) =>
    request(`/api/items/${id}/transactions`, { method: 'POST', body: JSON.stringify(data) }),
  pendingReturns: () => request('/api/transactions/pending-returns'),
  depletedItems: () => request('/api/items/depleted'),
  searchTx: (params = {}) => request(`/api/transactions${qs(params)}`),

  // 自动补全: 分类、别名、标签
  enrichStatus: () => request('/api/enrich'),
  enrichRun: () => request('/api/enrich/run', { method: 'POST' }),
  enrichHistory: (limit = 200) => request(`/api/enrich/history?limit=${limit}`),
  enrichUndo: (batch, itemId = null) =>
    request('/api/enrich/undo', { method: 'POST', body: JSON.stringify({ batch, item_id: itemId }) }),
  enrichSuggest: (data) => request('/api/enrich/suggest', { method: 'POST', body: JSON.stringify(data) }),

  // audit
  listAudit: (params = {}) => request(`/api/audit${qs(params)}`),

  // diagnostics
  getDiag: () => request('/api/diag'),
  getLogs: (sinceId = 0, level = '') =>
    request(`/api/logs?since_id=${sinceId}${level ? '&level=' + level : ''}`),
  postClientLog: (level, message, context = null) =>
    request('/api/logs/client', {
      method: 'POST',
      body: JSON.stringify({ level, message, context }),
    }).catch(() => null),

  // locations
  listLocations: () => request('/api/locations'),
  createLocation: (data) => request('/api/locations', { method: 'POST', body: JSON.stringify(data) }),
  updateLocation: (id, data) =>
    request(`/api/locations/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteLocation: (id) => request(`/api/locations/${id}`, { method: 'DELETE' }),

  // 操作复核与改判 (撤销一条流水, 或撤销后改到正确目标重做)
  undoTx: (transactionId) =>
    request('/api/revise/undo', { method: 'POST', body: JSON.stringify({ transaction_id: transactionId }) }),
  redirectTx: (transactionId, target) =>
    request('/api/revise/redirect', {
      method: 'POST',
      body: JSON.stringify({ transaction_id: transactionId, target }),
    }),

  // voice
  voiceIntent: (text, context = null) =>
    request('/api/voice/intent', {
      method: 'POST',
      body: JSON.stringify({ text, context }),
    }),
  // 网页问一句话走这里: 要改数据的先回一份待确认方案。设置里关了逐条确认的由后端直接执行,
  // 但要人拿主意的 (没认准是哪件、位置重名或没登记、库里没有、删除) 仍然回方案。
  // extra.force_ai: 本地就能答的也交给模型重新想一遍。
  voicePlan: (text, extra = {}) =>
    request('/api/voice/intent', {
      method: 'POST',
      body: JSON.stringify({ text, context: { plan_only: true, ...extra } }),
    }),
  voiceApply: (body) =>
    request('/api/voice/apply', { method: 'POST', body: JSON.stringify(body) }),
  // 听写。warm: 顺便让服务端把模型先加载好; partial: 话还没说完, 只为了显示字幕
  sttStatus: (warm = false) => request(`/api/voice/stt${warm ? '?warm=1' : ''}`),
  transcribe: (blob, partial = false) => upload(`/api/voice/transcribe${partial ? '?partial=1' : ''}`, { audio: [blob, 'rec.wav'] }),
  fixHeard: (text) => request('/api/voice/heard', { method: 'POST', body: JSON.stringify({ text }) }),

  // settings
  getSettings: () => request('/api/settings'),
  updateSettings: (patch) =>
    request('/api/settings', { method: 'PATCH', body: JSON.stringify(patch) }),
  testLLM: () => request('/api/settings/test-llm', { method: 'POST' }),

  // backup (WebDAV)
  getBackupSettings: () => request('/api/backup/settings'),
  updateBackupSettings: (patch) =>
    request('/api/backup/settings', { method: 'PATCH', body: JSON.stringify(patch) }),
  testBackup: () => request('/api/backup/test', { method: 'POST' }),
  runBackup: (components = null) =>
    request('/api/backup/run', { method: 'POST', body: JSON.stringify({ components }) }),
  listBackups: () => request('/api/backup/list'),
  downloadBackup: async (name) => (await send(`/api/backup/download/${encodeURIComponent(name)}`)).blob(),
  deleteBackup: (name) => request(`/api/backup/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  // dryRun 只看备份里有什么, 什么都不动
  restoreBackup: (name, targets, passphrase = '', dryRun = false) =>
    request('/api/backup/restore', {
      method: 'POST',
      body: JSON.stringify({ name, targets, passphrase, dry_run: dryRun }),
    }),
  restoreBackupUpload: (file, targets, passphrase = '', dryRun = false) =>
    upload('/api/backup/restore-upload', { file, passphrase, targets: (targets || []).join(','), dry_run: dryRun }),
  // 整机导出 (换服务器用); 导入走上面的 restoreBackupUpload
  exportAll: async () => {
    const res = await send('/api/backup/export-all')
    const name = res.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1] || 'storage-all.zip'
    return { blob: await res.blob(), name }
  },
}
