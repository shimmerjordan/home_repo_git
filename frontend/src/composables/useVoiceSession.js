// 一次语音对话怎么走: 唤醒词或按键 → 听 → (确认) → 问后端 → (确认) → 念回答。
// 页面只看 phase 画界面。每开始一步都领一个号(begin), 中途停下或换了一句, 旧的那一步对不上号就自己收手。
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { api } from '../api'
import { actionLabel } from './actions'
import { plain } from './dictate'
import { useAudioMeter } from './useAudioMeter'
import { fail, reason } from './useToast'
import { useVoice } from './useVoice'
import { zh } from './zh'

const AUTO_SEND = 30          // 秒。说完没人确认就自己发出去
const NO_MIC = '麦克风没有授权，请在浏览器的网站设置里允许'
export const HEAR_ERRORS = {
  'not-allowed': NO_MIC,
  'service-not-allowed': NO_MIC,
  'audio-capture': '没有找到麦克风',
  'audio-busy': '麦克风正被别的程序占着',
  deaf: '麦克风没有声音传进来，看看是不是静音了，或者被别的程序占着',
  unsupported: '这个浏览器没有自带的语音识别，可以打字',
  network: '语音识别服务连不上，可以先打字',
}
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

export function useVoiceSession(props, { onChanged, onWake }) {
  const cfg = computed(() => props.settings?.voice || {})
  const wakeWords = computed(() => (cfg.value.wake_words || []).filter(Boolean))
  const meter = useAudioMeter({ bars: 36 })

  // 谁来把话变成字, 由服务端说了算 (看设置, 也看模型在不在)。顺便让它先把模型加载好。
  const stt = ref(null)
  const engine = computed(() => stt.value?.engine || 'browser')
  const findEngine = () => api.sttStatus(true).then((s) => { stt.value = s }, () => {})
  watch(() => [cfg.value.stt, cfg.value.whisper_enabled].join(), findEngine, { immediate: true })

  const voice = useVoice({ wakeWords, engine, meter })
  watch(cfg, (v) => voice.setTtsConfig({
    voice: v.tts_voice || '', lang: v.tts_lang || 'zh-CN', rate: v.tts_rate ?? 1.05, pitch: v.tts_pitch ?? 1, enabled: v.tts_enabled !== false,
  }), { immediate: true })

  // 只有 https 和本机 localhost 能开麦克风; 局域网 IP + HTTP 会被浏览器禁掉
  const secure = window.isSecureContext
  const canListen = computed(() => secure && (voice.supported || !stt.value || engine.value !== 'browser'))
  const canWake = secure && voice.supported

  // idle | command(在听) | confirm-text(听得对不对) | processing(在想) | confirm-action(要不要执行) | speaking(在念)
  const phase = ref('idle')
  const wakeOn = ref(false)
  const quiet = ref(false)            // 这台设备上不要出声
  try { quiet.value = localStorage.getItem('storage.voice.quiet') === '1' } catch {}
  const caption = ref('')             // 正在说的话, 边说边变
  const transcript = ref('')          // 正在问的这句
  const asked = ref(null)             // 要人确认的 { prompt, detail }
  const heardAnswer = ref('')
  const autoLeft = ref(0)
  const result = ref(null)            // 接口返回的结果 + question(问的那句)
  const errorMsg = ref('')            // 这句话没办成的原因
  const micError = ref('')            // 没听到或听不了的原因
  const history = ref([])             // 最近 12 句 { text, speech }

  let turn = 0
  let settle = null                   // 正在等的那个回答
  let ticking = null
  let spoken = false                  // 这句是说出来的, 需要确认时才接着开麦听

  function begin() {
    const mine = ++turn
    answer('stop')
    voice.stopWakeListening()
    return () => mine === turn
  }
  function stop() {
    if (phase.value === 'idle') return
    begin()
    phase.value = 'idle'
  }
  watch(phase, (p) => { if (p === 'idle') { if (wakeOn.value) armWake(); else meter.stop() } }, { flush: 'sync' })

  const say = (text) => (quiet.value || !text ? Promise.resolve() : voice.speak(text))
  async function reply(text) {
    if (quiet.value || !text) return
    phase.value = 'speaking'
    await voice.speak(text)
  }
  function toggleQuiet() {
    quiet.value = !quiet.value
    try { localStorage.setItem('storage.voice.quiet', quiet.value ? '1' : '0') } catch {}
    if (!quiet.value) return
    if (phase.value === 'speaking') stop(); else voice.cancelSpeak()
  }

  // ---- 开始听 ----
  async function pressMic() {
    if (phase.value === 'command' && voice.finishCapture()) return      // 说完了, 不等它自己停
    if (phase.value !== 'idle' && phase.value !== 'speaking') return stop()      // 正在念的, 打断它接着问
    const alive = begin()
    caption.value = ''
    phase.value = 'command'
    const found = findEngine()        // 半小时没人说话, 模型会被放掉。这时候叫它, 等说完也就加载好了
    await meter.start()               // iOS 要求在点击的那一刻就打开, 前面不能有 await
    if (!stt.value) await found
    if (alive()) await listen()
  }
  function armWake() {
    voice.startWakeListening(async ({ tail }) => {
      if (phase.value !== 'idle') return
      const alive = begin()
      onWake?.()
      phase.value = 'command'
      if (tail.length < 2) await say('请说')
      if (alive()) await listen(tail)
    })
  }
  async function toggleWake() {
    wakeOn.value = !wakeOn.value
    if (!wakeOn.value) {
      voice.stopWakeListening()
      if (phase.value === 'idle') meter.stop()
      return
    }
    micError.value = ''
    await meter.start()
    if (wakeOn.value && phase.value === 'idle') armWake()
  }
  watch(voice.error, (e) => {
    if (!e || !wakeOn.value) return
    wakeOn.value = false
    if (phase.value === 'idle') meter.stop()
    micError.value = e.includes('not-allowed') ? NO_MIC : e
  })

  async function listen(tail = '') {
    const alive = begin()
    spoken = true
    const giveUp = async (text) => { micError.value = text; await reply(text); if (alive()) phase.value = 'idle' }
    micError.value = ''
    caption.value = ''
    phase.value = 'command'
    let said = tail.length >= 2 ? tail : ''
    let raw = !!said                  // 浏览器听来的, 名字还没按库里的改过
    if (!said) {
      const heard = await voice.captureUtterance({ timeout: 8000, onText: (text) => { if (alive()) caption.value = text } })
      if (!alive()) return
      if (heard.cut && !heard.text && !heard.blob) { phase.value = 'idle'; return }      // 还没开口就按了停
      if (heard.error instanceof Error) return giveUp(`转成文字失败：${reason(heard.error)}`)
      if (heard.error && heard.error !== 'no-speech' && heard.error !== 'aborted') return giveUp(HEAR_ERRORS[heard.error] || `没能开始听：${heard.error}`)
      said = heard.text
      raw = engine.value === 'browser'
      if (heard.blob) {
        phase.value = 'processing'
        try { said = (await api.transcribe(heard.blob)).text } catch (e) { return alive() && giveUp(`转成文字失败：${reason(e)}`) }
        if (!alive()) return
      }
      if (!said) return giveUp('没听清，请再说一次')
    }
    if (raw) {
      said = await api.fixHeard(said).then((r) => r.text, () => said)
      if (!alive()) return
    }
    said = plain(said) || said
    transcript.value = said
    if (cfg.value.confirm_before_llm !== false) {
      const a = await askConfirm('confirm-text', `你说的是，${said}，确认发送吗？`)
      if (!alive()) return
      if (a === 'wake') { await reply('好，重新听你说'); return alive() && listen() }
      if (a !== 'yes') { await reply('已取消'); if (alive()) phase.value = 'idle'; return }
    }
    return ask(said, { bySpeech: true })
  }

  // ---- 问后端 ----
  // 停晚了一步、数据却已经改了的, 还是要给人看到, 只是不再念
  function land(r, question, alive) {
    if (alive() || r.executed) {
      const operations = (r.operations || []).map((op) => ({ ...op, speech: zh(op.speech), reason: zh(op.reason) }))
      result.value = { ...r, speech: zh(r.speech), operations, question }
      if (question) history.value = [{ text: question, speech: zh(r.speech) }, ...history.value.filter((h) => h.text !== question)].slice(0, 12)
    }
    if (r.executed) onChanged?.()
    return alive()
  }
  async function think(question, work, failed = (e) => { errorMsg.value = reason(e); return reply('出错了') }) {
    const alive = begin()
    transcript.value = question
    errorMsg.value = ''
    micError.value = ''
    phase.value = 'processing'
    try { await work(alive) }
    catch (e) { if (alive()) await failed(e) }
    finally { if (alive()) phase.value = 'idle' }
  }

  // again: 本地听懂了、但不是想要的, 交给模型重想一遍。想的时候原来的结果留着, 没想成也还在
  function ask(text, { bySpeech = false, again = false } = {}) {
    spoken = bySpeech
    if (!again) result.value = null
    return think(text, async (alive) => {
      let r = await api.voicePlan(text, again ? { force_ai: true } : {})
      if (!land(r, text, alive)) return
      // 方案在屏幕上逐条确认, 不做口头确认。带 pending_action 的是说得清楚、但模型自己没把握的, 口头问一句就行
      if (r.pending_action) {
        const a = await askConfirm('confirm-action', zh(r.speech) || `不太确定，要${actionLabel(r.intent)}吗？`, `把握只有 ${Math.round(r.confidence * 100)}%`)
        if (!alive()) return
        if (a === 'wake') { await reply('好，重新听你说'); return alive() && listen() }
        if (a !== 'yes') { result.value = null; await reply('已取消'); return }
        phase.value = 'processing'
        r = await api.voiceIntent(text, { confirmed: true, pending_action: r.pending_action })
        if (!land(r, text, alive)) return
      }
      await reply(r.speech)
    }, again ? (e) => fail('AI 没想成', e) : undefined)
  }

  // 方案在屏幕上确认并执行完了
  async function applied(r) {
    const alive = begin()
    land(r, result.value?.question || '', alive)
    await reply(r.speech)
    if (!alive()) return
    if (phase.value !== 'idle') phase.value = 'idle'
    else if (wakeOn.value) armWake()          // 没出声的话 phase 一直没变过, 开头关掉的唤醒词得自己接上
  }
  function clear() { result.value = null; errorMsg.value = '' }

  // ---- 问人 ----
  function askConfirm(kind, prompt, detail = '') {
    asked.value = { prompt, detail }
    heardAnswer.value = ''
    phase.value = kind
    const answered = new Promise((resolve) => { settle = resolve })
    const mine = settle
    if (kind === 'confirm-text') {
      const until = Date.now() + AUTO_SEND * 1000
      const tick = () => {
        autoLeft.value = Math.ceil((until - Date.now()) / 1000)
        if (autoLeft.value <= 0) answer('yes')
      }
      tick()
      ticking = setInterval(tick, 500)
    }
    say(prompt).then(() => listenForAnswer(mine))       // 念完再听, 不然会把自己念的"确认"听进去
    return answered
  }
  function answer(kind) {
    clearInterval(ticking)
    autoLeft.value = 0
    const done = settle
    settle = null
    voice.stopCapture()
    voice.cancelSpeak()
    done?.(kind)
  }
  async function listenForAnswer(mine) {
    while (settle === mine && spoken && (canWake || engine.value === 'local')) {
      const heard = await voice.listenAnswer({ timeout: 3500 })
      if (settle !== mine) return
      if (heard.error && heard.error !== 'no-speech' && heard.error !== 'aborted') return       // 听不了就等人点按钮
      if (heard.text) heardAnswer.value = heard.text
      if (heard.result !== 'unknown') return answer(heard.result)
      if (heard.text) await say('没听清，请说确定、取消，或者再叫我一次')
      await pause(200)
    }
  }

  onBeforeUnmount(() => { wakeOn.value = false; begin(); phase.value = 'idle' })

  return {
    phase, wakeOn, quiet, caption, transcript, asked, heardAnswer, autoLeft, result, errorMsg, micError, history,
    secure, canListen, canWake, wakeWords, wakeHeard: voice.wakeHeard, meter,
    pressMic, toggleWake, toggleQuiet, ask, applied, answer, stop, clear,
  }
}
