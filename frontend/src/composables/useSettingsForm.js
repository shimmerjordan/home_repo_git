// 设置页的表单: /api/settings 和 /api/backup/settings 两份设置合成一张表, 一起判断改没改过、一起保存。
// 只提交改过的字段。密钥后端不回原文, 只说设过没有(<字段>_set), 表里留空就是不改。
import { computed, reactive, ref } from 'vue'
import { api } from '../api'
import { fail, notify } from './useToast'

const SECRETS = { llm: ['api_key'], dingtalk: ['sign_secret'], telegram: ['bot_token'], feishu: ['app_secret'], webdav: ['password', 'passphrase'] }
// 列表在表单里是一段文字: 唤醒词写一行, 名单一行一个
const LISTS = {
  voice: { wake_words: '，' }, dingtalk: { allowed_users: '\n' },
  telegram: { allowed_chat_ids: '\n', allowed_user_ids: '\n' }, feishu: { allowed_chat_ids: '\n', allowed_open_ids: '\n' },
}
// 数字: [最小, 最大, 是否整数]。超出就收回来, 清空的按没改算
const NUMBERS = {
  llm: { temperature: [0, 2], timeout: [5, 300, true], max_tokens: [2048, 16384, true] },
  voice: { confidence_threshold: [0, 1], tts_rate: [0.5, 2], tts_pitch: [0, 2] },
  webdav: { hour: [0, 23, true], keep_daily: [0, 365, true], keep_weekly: [0, 520, true], keep_monthly: [0, 120, true] },
}

const form = reactive({})
const saved = reactive({})            // 上次从后端读到的, 与 form 同形状
const secrets = reactive({})          // 'llm.api_key' → 设过没有
const backup = reactive({ components: [], targets: [], encryption: true, webdav: true })
const ready = ref(false)
const loadError = ref(null)
const saving = ref(false)
const savedAt = ref(0)                // 每保存成功一次加一, App 据此刷新语音页用的设置

const copy = (v) => JSON.parse(JSON.stringify(v))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

function toForm(part, raw) {
  const out = { ...raw }
  for (const key of Object.keys(out)) if (key.endsWith('_set')) { secrets[`${part}.${key.slice(0, -4)}`] = out[key]; delete out[key] }
  for (const key of SECRETS[part] || []) out[key] = ''
  for (const [key, glue] of Object.entries(LISTS[part] || {})) out[key] = (out[key] || []).join(glue)
  return out
}

function edits(part) {
  const out = {}
  for (const [key, now] of Object.entries(form[part] || {})) {
    if (same(now, saved[part][key])) continue
    const limit = NUMBERS[part]?.[key]
    if (limit) {
      const n = now === '' ? NaN : Number(now)
      out[key] = Number.isNaN(n) ? saved[part][key] : Math.min(limit[1], Math.max(limit[0], limit[2] ? Math.round(n) : n))
    } else if (LISTS[part]?.[key]) out[key] = now.split(/[\n,，、]/).map((s) => s.trim()).filter(Boolean)
    else out[key] = typeof now === 'string' ? now.trim() : now
  }
  return out
}
const changed = computed(() => Object.keys(form).filter((part) => Object.keys(edits(part)).length))

async function load() {
  loadError.value = null
  try {
    const [main, dav] = await Promise.all([api.getSettings(), api.getBackupSettings()])
    for (const [part, raw] of Object.entries({ ...main, webdav: dav.webdav })) {
      saved[part] = toForm(part, raw)
      form[part] = copy(saved[part])
    }
    Object.assign(backup, { components: dav.components, targets: dav.restore_targets, ...dav.capabilities })
    ready.value = true
  } catch (e) { loadError.value = e }
}

// 存好返回 true。失败时表单原样留着, 可以直接再点一次
async function save() {
  saving.value = true
  try {
    const { webdav, ...main } = Object.fromEntries(changed.value.map((part) => [part, edits(part)]))
    if (Object.keys(main).length) await api.updateSettings(main)
    if (webdav) await api.updateBackupSettings(webdav)
    await load()
    savedAt.value += 1
    return true
  } catch (e) {
    fail('没有保存成功', e)
    return false
  } finally { saving.value = false }
}

function discard() {
  const kept = copy(form)
  Object.assign(form, copy(saved))
  notify('改动已放弃', { action: { label: '找回', run: () => Object.assign(form, kept) } })
}

export function useSettingsForm() {
  return { form, saved, secrets, backup, ready, loadError, saving, savedAt, changed, load, save, discard }
}
