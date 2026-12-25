<script setup>
// 诊断: 哪一环不通就在哪一行看到, 能当场试的都给一个按钮。下面是前端和服务端合在一起的日志。
import { computed, onActivated, onBeforeUnmount, onDeactivated, reactive, ref, watch } from 'vue'
import Icon from './Icon.vue'
import Waveform from './Waveform.vue'
import { api } from '../api'
import { copyText } from '../composables/browser'
import { useAudioMeter } from '../composables/useAudioMeter'
import { clientLog, logEvent } from '../composables/useClientLog'
import { useNav } from '../composables/useNav'
import { usePausablePoll } from '../composables/usePausablePoll'
import { useVoice } from '../composables/useVoice'
import { HEAR_ERRORS } from '../composables/useVoiceSession'
import { notify, reason } from '../composables/useToast'

const { go } = useNav()

// ---- 自检 ----
const LOOK = {
  ok: ['check', 'text-emerald-700'], bad: ['alert', 'text-red-700'], warn: ['info', 'text-amber-700'],
  idle: ['minus', 'text-slate-400'], busy: ['clock', 'text-slate-500'],
}
const synth = window.speechSynthesis
const state = reactive({})            // id → { look, text }, 试过之后盖住默认的说明
function mark(id, look, text) {
  state[id] = { look, text }
  if (look !== 'busy') logEvent(look === 'bad' ? 'ERROR' : 'INFO', `自检 ${id}: ${text}`)
}

const diag = ref(null)
async function checkServer() {
  mark('server', 'busy', '正在连…')
  try {
    diag.value = await api.getDiag()
    const n = diag.value.counts
    state.server = { look: 'ok', text: `正常，${n.items} 件物品，${n.locations} 个位置，${n.transactions} 条流水` }
  } catch (e) { mark('server', 'bad', `连不上：${reason(e)}`) }
}
checkServer()

async function testAi() {
  mark('ai', 'busy', '正在问模型…')
  try { mark('ai', 'ok', `通了，模型回答“${(await api.testLLM()).content}”`) } catch (e) { mark('ai', 'bad', reason(e)) }
}

const micAllowed = ref('')            // granted / denied / prompt, 有的浏览器查不到
async function checkMic() {
  try {
    const p = await navigator.permissions.query({ name: 'microphone' })
    micAllowed.value = p.state
    p.onchange = () => { micAllowed.value = p.state }
  } catch {}
}
checkMic()

const meter = useAudioMeter({ bars: 28 })
let micTimer = null
let loudest = 0
watch(meter.rms, (v) => { loudest = Math.max(loudest, v) })
async function testMic() {
  mark('mic', 'busy', '说几句话试试')
  loudest = 0
  await meter.start()
  if (meter.error.value) { mark('mic', 'bad', HEAR_ERRORS[meter.error.value] || meter.error.value); return }
  micTimer = setTimeout(() => {
    meter.stop()
    if (loudest > 0.05) mark('mic', 'ok', '能听到声音')
    else mark('mic', 'warn', '麦克风开了，但没听到声音')
  }, 5000)
}

const engine = computed(() => diag.value?.voice.stt.engine || 'browser')
const voice = useVoice({ engine, meter })
let trying = 0
async function testStt() {
  const mine = ++trying
  clearTimeout(micTimer)
  mark('stt', 'busy', '说一句话')
  const heard = await voice.captureUtterance({ timeout: 6000, onText: (text) => { state.stt = { look: 'busy', text } } })
  if (mine !== trying) return
  const told = Date.now()
  try {
    if (heard.error instanceof Error) throw heard.error
    if (heard.blob) { mark('stt', 'busy', '正在认…'); heard.text = (await api.transcribe(heard.blob)).text }
    if (heard.text) mark('stt', 'ok', `听到“${heard.text}”${heard.blob ? `，认了 ${((Date.now() - told) / 1000).toFixed(1)} 秒` : ''}`)
    else if (heard.error && heard.error !== 'no-speech') mark('stt', 'bad', HEAR_ERRORS[heard.error] || `听不了：${heard.error}`)
    else mark('stt', 'warn', '没听到有人说话')
  } catch (e) { mark('stt', 'bad', `认不出来：${reason(e)}`) }
  meter.stop()
}

function testTts() {
  const u = new SpeechSynthesisUtterance('能听到这句话，播报就是正常的')
  u.lang = 'zh-CN'
  u.onend = () => mark('tts', 'ok', '念完了。没听到的话看看设备音量')
  u.onerror = (ev) => { if (ev.error !== 'canceled' && ev.error !== 'interrupted') mark('tts', 'bad', `念不出来：${ev.error}`) }
  mark('tts', 'busy', '正在念…')
  synth.cancel()
  synth.speak(u)
}

function lasted(s) {
  if (s < 60) return '刚刚连上'
  return s < 3600 ? `已连 ${Math.floor(s / 60)} 分钟` : `已连 ${Math.floor(s / 3600)} 小时`
}
const MIC = { granted: ['ok', '已允许使用'], denied: ['bad', '被拒绝了，要到浏览器或系统设置里打开'], prompt: ['idle', '还没有授权，试一下时会询问'] }
const checks = computed(() => {
  const d = diag.value, voiceCfg = d?.voice, fs = d?.feishu
  const rows = [
    { id: 'server', name: '服务端', look: 'busy', text: '', action: '再查一次', run: checkServer },
    { id: 'ai', name: 'AI 模型', look: 'idle', text: d ? `${d.llm.model}${d.llm.api_key_set ? '' : '，没有填密钥'}` : '', action: '测试', run: testAi },
    window.isSecureContext
      ? { id: 'https', name: '安全连接', look: 'ok', text: location.origin }
      : { id: 'https', name: '安全连接', look: 'bad', text: '现在是普通 http 地址，浏览器不让用麦克风', action: '怎么办', run: () => go('settings', { view: 'https' }) },
  ]
  const [look, text] = !navigator.mediaDevices?.getUserMedia ? ['bad', '这个地址或浏览器拿不到麦克风'] : MIC[micAllowed.value] || ['idle', '点测试，然后说几句话']
  rows.push({ id: 'mic', name: '麦克风', look, text, ...(navigator.mediaDevices?.getUserMedia && { action: '测试', run: testMic }) })
  const by = { local: '在这台服务器上认', whisper: `用自己的 Whisper 服务，${voiceCfg?.whisper_url}`, browser: '用浏览器自带的' }[engine.value]
  rows.push(engine.value !== 'browser' || voice.supported
    ? { id: 'stt', name: '语音识别', look: 'idle', text: by, ...(navigator.mediaDevices?.getUserMedia && { action: '测试', run: testStt }) }
    : { id: 'stt', name: '语音识别', look: 'bad', text: `这个浏览器没有自带识别，服务器上也${voiceCfg?.stt.local.reason || '没有'}`, action: '去设置', run: () => go('settings', { view: 'voice' }) })
  rows.push(synth ? { id: 'tts', name: '语音播报', look: 'idle', text: '用浏览器自带的', action: '测试', run: testTts } : { id: 'tts', name: '语音播报', look: 'bad', text: '这个浏览器不支持' })
  if (fs?.enabled) rows.push(fs.connected
    ? { id: 'feishu', name: '飞书机器人', look: 'ok', text: lasted(fs.uptime_s) }
    : { id: 'feishu', name: '飞书机器人', look: 'bad', text: `没连上，${Math.round(fs.next_retry_in_s)} 秒后再试` })
  return rows.map((r) => ({ ...r, ...state[r.id] }))
})
const facts = computed(() => [
  ['Python', diag.value?.python], ['系统', diag.value?.platform], ['数据库', diag.value?.database_url],
  ['模型地址', diag.value?.llm.base_url], ['网页地址', location.href], ['浏览器', navigator.userAgent],
].filter(([, v]) => v))

// ---- 日志 ----
const front = clientLog()
const server = ref([])
let since = 0
const from = ref('')                  // '' | 'client' | 'server'
const level = ref('')                 // 这一级和更严重的
const GRADES = ['INFO', 'WARNING', 'ERROR']
const q = ref('')
const limit = ref(200)
async function loadLogs() {
  const asked = level.value
  try {
    const r = await api.getLogs(since, asked)
    if (asked !== level.value || r.next_since_id <= since) return     // 换过级别了, 或者另一次先取到了
    server.value = [...r.items.reverse(), ...server.value].slice(0, 500)
    since = r.next_since_id
  } catch {}                          // 连不上时"服务端"那一行会说
}
watch(level, () => { since = 0; server.value = []; loadLogs() })
loadLogs()

const lines = computed(() => {
  const s = q.value.trim().toLowerCase()
  // 网页的警告和错误会转发给服务端存一份([client] 开头)。这台设备自己发的上面已经有了, 只留别的设备的
  const mine = new Set(from.value ? [] : front.entries.map((e) => `[client] ${e.message}`))
  return [
    ...(from.value === 'server' ? [] : front.entries.filter((e) => GRADES.indexOf(e.level) >= GRADES.indexOf(level.value)).map((e) => ({ ...e, key: `c${e.id}`, at: '网页' }))),
    ...(from.value === 'client' ? [] : server.value.filter((e) => !mine.has(e.message)).map((e) => ({ ...e, key: `s${e.id}`, at: '服务端' }))),
  ].filter((e) => !s || (e.message || '').toLowerCase().includes(s)).sort((a, b) => new Date(b.time) - new Date(a.time))
})
const clock = (t) => new Date(t).toLocaleTimeString('zh-CN', { hour12: false })
const TONE = { ERROR: 'text-red-700', WARNING: 'text-amber-800' }

// 正在选文字, 或者翻到下面看旧的时候不更新: 重画会丢掉选区, 新行会把正在看的顶走
const box = ref(null)
const selecting = ref(false)
const scrolled = ref(false)
function onSelect() {
  const sel = window.getSelection()
  selecting.value = !!sel && !sel.isCollapsed && !!box.value?.contains(sel.anchorNode)
}
document.addEventListener('selectionchange', onSelect)
const onScroll = () => { scrolled.value = box.value.scrollTop > 8 }
function toTop() { box.value.scrollTo({ top: 0 }); scrolled.value = false; loadLogs() }
usePausablePoll(() => { if (!selecting.value && !scrolled.value) loadLogs() }, 3000)

async function copy(rows) {
  if (await copyText(rows.map((e) => `[${clock(e.time)}] [${e.level}] [${e.at}] ${e.message}`).join('\n'))) notify(rows.length > 1 ? `已复制 ${rows.length} 行` : '已复制这一行')
  else notify('复制不了，请长按选中文字再复制', { kind: 'error' })
}

function quiet() {
  clearTimeout(micTimer)
  meter.stop()
  trying++
  voice.stopCapture()
  synth?.cancel()
  for (const id of ['mic', 'stt', 'tts']) if (state[id]?.look === 'busy') delete state[id]
}
onActivated(onSelect)
onDeactivated(quiet)
onBeforeUnmount(() => { quiet(); document.removeEventListener('selectionchange', onSelect) })
</script>

<template>
  <div class="space-y-4">
    <section class="card">
      <ul class="divide-y divide-slate-100">
        <li v-for="c in checks" :key="c.id" class="flex items-center gap-3 px-4 py-2.5 sm:px-5">
          <Icon :name="LOOK[c.look][0]" :class="['flex-none', LOOK[c.look][1]]" />
          <div class="min-w-0 flex-1">
            <p class="text-sm font-medium leading-5 text-slate-900">{{ c.name }}</p>
            <p class="break-words text-[13px] leading-5" :class="c.look === 'bad' ? 'text-red-700' : 'text-slate-600'" role="status">{{ c.text }}</p>
            <Waveform v-if="c.id === 'mic' && meter.active.value" :meter="meter" class="mt-1" />
          </div>
          <button v-if="c.action" type="button" class="btn btn-secondary" :disabled="c.look === 'busy'" :aria-label="`${c.name}：${c.action}`" @click="c.run">{{ c.action }}</button>
        </li>
      </ul>
      <details class="fold border-t border-slate-200 px-4 sm:px-5">
        <summary>版本和环境<Icon name="down" :size="16" /></summary>
        <dl class="grid select-text grid-cols-[4.5rem_minmax(0,1fr)] gap-x-4 gap-y-1.5 pb-4 text-[13px] leading-5">
          <template v-for="[k, value] in facts" :key="k"><dt class="text-slate-500">{{ k }}</dt><dd class="break-all text-slate-800">{{ value }}</dd></template>
        </dl>
      </details>
    </section>

    <section class="card overflow-hidden">
      <div class="flex flex-wrap items-center gap-2 p-3 sm:px-4">
        <label class="relative min-w-[8.5rem] flex-1 max-sm:basis-full">
          <Icon name="search" class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" :size="18" />
          <input v-model="q" type="search" class="input pl-10" placeholder="找日志" aria-label="找日志" />
        </label>
        <select v-model="from" class="input !w-auto" aria-label="来源"><option value="">全部来源</option><option value="client">网页</option><option value="server">服务端</option></select>
        <select v-model="level" class="input !w-auto" aria-label="级别"><option value="">全部级别</option><option value="INFO">一般和更严重的</option><option value="WARNING">警告和错误</option><option value="ERROR">只看错误</option></select>
        <button type="button" class="btn btn-ghost max-sm:ml-auto" :disabled="!lines.length" @click="copy(lines)"><Icon name="copy" :size="18" />复制全部</button>
      </div>
      <div class="flex min-h-[36px] items-center gap-3 border-y border-slate-200 bg-slate-50 px-4 text-[13px] text-slate-600" role="status">
        <span>{{ selecting ? '正在选文字，先不更新' : scrolled ? '在看旧的，先不更新' : `${lines.length} 行，每 3 秒更新` }}</span>
        <button v-if="scrolled && !selecting" type="button" class="link" @click="toTop">回到最新</button>
      </div>
      <div ref="box" class="log" tabindex="0" aria-label="日志" @scroll.passive="onScroll">
        <p v-if="!lines.length" class="px-4 py-10 text-center text-sm text-slate-600">{{ q || level || from ? '没有符合条件的日志' : '还没有日志' }}</p>
        <div v-for="e in lines.slice(0, limit)" :key="e.key" class="line">
          <span class="text-slate-500">{{ clock(e.time) }}</span>
          <span :class="TONE[e.level] || 'text-slate-500'">{{ e.at }}<template v-if="TONE[e.level]"> · {{ e.level === 'ERROR' ? '错误' : '警告' }}</template></span>
          <span class="min-w-0 whitespace-pre-wrap break-words text-slate-900 max-sm:col-span-3 max-sm:row-start-2">{{ e.message }}</span>
          <button type="button" class="copy" aria-label="复制这一行" title="复制这一行" @click="copy([e])"><Icon name="copy" :size="14" /></button>
        </div>
        <button v-if="lines.length > limit" type="button" class="btn btn-ghost w-full" @click="limit += 200">再看更早的 {{ Math.min(200, lines.length - limit) }} 行</button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.log { @apply overflow-y-auto overscroll-contain py-1 text-[13px] leading-5; max-height: 60vh; user-select: text; -webkit-user-select: text; }
.line { @apply grid items-start gap-x-3 px-4 py-1 hover:bg-slate-50; grid-template-columns: 4.5rem 6rem minmax(0, 1fr) 1.75rem; }
.copy { @apply -my-0.5 flex h-6 w-7 items-center justify-center rounded text-slate-500 hover:bg-slate-200 hover:text-slate-900; }
@media (max-width: 639px) { .line { grid-template-columns: auto minmax(0, 1fr) 1.75rem; } }
@media (hover: hover) {
  .copy { @apply opacity-0 focus-visible:opacity-100; }
  .line:hover .copy { opacity: 1; }
}
</style>
