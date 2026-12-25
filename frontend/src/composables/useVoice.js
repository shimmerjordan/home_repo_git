// 语音的几样基本动作; 一次对话怎么一步步走在 useVoiceSession 里:
//   - startWakeListening(onWake)   一直听着, 只有听到唤醒词才叫一声 (浏览器自带的识别)
//   - stopWakeListening()
//   - captureUtterance({timeout, onText})   听一句话, 说完自己停。边听边把听到的交给 onText
//   - listenAnswer({timeout})      等一声"确定 / 取消 / 唤醒词"
//   - finishCapture()              "说完了": captureUtterance 就此打住, 把已经听到的交出来
//   - stopCapture()                上面两个不要了, 立刻收
//   - speak(text)                  念出来, 念完才算完
//   - cancelSpeak()
//
// 听一句话有三种听法, 看 engine: local 边录边送到自己的服务器上认; whisper 录完整段交回去 (blob);
// browser 浏览器自带的识别。前两种用 meter 打开的那份麦克风。
// wakeWords 和 engine 都是 ref, 设置改了不用刷新页面。

import { onBeforeUnmount, ref, unref } from 'vue'
import { api } from '../api'
import { dangling, dictate } from './dictate'

const SR =
  typeof window !== 'undefined' &&
  (window.SpeechRecognition || window.webkitSpeechRecognition)

const LONGEST = 20_000        // 浏览器自带的识别: 一直在说, 最多听这么久 (毫秒)
const DEAF = 1500             // 麦克风开了这么久还是一点声音都没有 (连底噪都没有), 就是没接通

// "不" 单独就算否定, 只有 "不错" 例外。先判否定: "不对"、"不行"、"不可以" 里都含着肯定的字。
const NO = /取消|算了|别|不(?!错)|no|cancel/
const YES = /确定|确认|对|是|好|嗯|行|可以|没错|不错|yes|ok/

// Classify into yes / no / wake / unknown — used during confirm dialogs so the user
// can also start a new command by uttering the wake word again.
function classifyAnswer(text, wakeWords = []) {
  if (!text) return 'unknown'
  const t = text.toLowerCase().replace(/[，。！？,.\s]/g, '')
  if (wakeWords.some((w) => t.includes(w.toLowerCase()))) return 'wake'
  return NO.test(t) ? 'no' : YES.test(t) ? 'yes' : 'unknown'
}

export function useVoice({ wakeWords, engine, meter, lang = 'zh-CN' } = {}) {
  const supported = !!SR
  const wakeListening = ref(false)
  const wakeHeard = ref('')
  const error = ref('')

  let wakeRec = null
  let wakeRestartTimer = null
  let stopRequested = false
  let wakeCallback = null

  function getWakeWords() {
    const v = unref(wakeWords)
    if (Array.isArray(v)) return v.filter(Boolean)
    return []
  }

  function detectWake(text) {
    const wakes = getWakeWords()
    if (!wakes.length) return null
    const lowered = text.toLowerCase()
    for (const w of wakes) {
      const idx = lowered.indexOf(w.toLowerCase())
      if (idx !== -1) {
        return { tail: text.slice(idx + w.length).trim(), wake: w }
      }
    }
    return null
  }

  function startWakeListening(onWake) {
    error.value = ''
    if (!supported) {
      error.value = '当前浏览器不支持 Web Speech API'
      return false
    }
    if (wakeListening.value) return true
    wakeCallback = onWake
    stopRequested = false
    _spawnWakeRec()
    wakeListening.value = true
    return true
  }

  function _spawnWakeRec() {
    if (stopRequested) return
    const r = new SR()
    r.lang = lang
    r.continuous = true
    r.interimResults = true
    let buf = ''
    r.onresult = (ev) => {
      // Only check final pieces — drop interim to keep memory tiny.
      let chunk = ''
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        if (ev.results[i].isFinal) chunk += ev.results[i][0].transcript
      }
      if (!chunk) return
      buf = (buf + chunk).slice(-80)
      wakeHeard.value = buf
      const m = detectWake(buf)
      if (m) {
        const tail = m.tail
        buf = ''
        wakeHeard.value = ''
        // Stop the wake recognizer; let the caller take over with a single-shot.
        stopRequested = true
        try { r.stop() } catch {}
        wakeRec = null
        wakeListening.value = false
        if (wakeCallback) wakeCallback({ wake: m.wake, tail })
      }
    }
    r.onerror = (ev) => {
      // Transient errors -> restart. 'not-allowed' / 'service-not-allowed' surface to user.
      if (['not-allowed', 'service-not-allowed'].includes(ev.error)) {
        error.value = '麦克风未授权或被阻止 (' + ev.error + ')'
        stopWakeListening()
      }
    }
    r.onend = () => {
      if (stopRequested || wakeRec !== r) return
      // Restart after a short delay to keep listening continuously.
      if (wakeRestartTimer) return
      wakeRestartTimer = setTimeout(() => {
        wakeRestartTimer = null
        if (!stopRequested) _spawnWakeRec()
      }, 300)
    }
    try {
      r.start()
      wakeRec = r
    } catch (e) {
      error.value = String(e.message || e)
    }
  }

  function stopWakeListening() {
    stopRequested = true
    wakeListening.value = false
    wakeCallback = null
    if (wakeRestartTimer) { clearTimeout(wakeRestartTimer); wakeRestartTimer = null }
    if (wakeRec) { try { wakeRec.stop() } catch {}; wakeRec = null }
    wakeHeard.value = ''
  }

  // ---- Single-shot capture ----

  let endCapture = null
  let finishEarly = null
  function stopCapture() {
    const end = endCapture
    endCapture = finishEarly = null
    end?.()
  }
  function finishCapture() {
    const end = finishEarly
    finishEarly = null
    end?.()
    return !!end
  }

  function captureUtterance({ timeout = 8000, onText } = {}) {
    if (unref(engine) === 'browser') return _captureWithSR({ timeout, onText })
    return _captureFromMic({ timeout, onText, live: unref(engine) === 'local' })
  }

  // 都用同一份返回: { text, blob, error, cut }。cut: 是人按了"说完了"
  async function _captureFromMic(want) {
    let given = false
    endCapture = () => { given = true }                 // 还在等授权
    await meter.start()
    if (given) return { text: '' }
    if (!meter.active.value) return { text: '', error: meter.error.value || 'audio-capture' }
    const heard = await _record(want)
    if (heard.error !== 'deaf') return heard
    meter.stop()                                        // 唤醒词的识别、别的程序占过之后, 旧的那份流会一直没声音。重开一次
    endCapture = () => { given = true }
    await meter.start()
    return given ? { text: '' } : _record(want)
  }

  function _record({ timeout, live, onText = () => {}, until }) {
    return new Promise((resolve) => {
      let line = null, said = null, alarm = 0, over = false
      const finish = (heard) => {
        if (over) return
        over = true
        clearTimeout(alarm)
        said?.drop()
        line?.stop()
        endCapture = finishEarly = null
        resolve({ text: '', ...heard })
      }
      endCapture = () => finish()
      finishEarly = () => { if (said) said.enough(); else finish({ cut: true }) }
      alarm = setTimeout(() => finish({ error: 'deaf' }), DEAF)
      let sound = false
      meter.tap((block) => {
        if (!sound && block.some((v) => v)) { sound = true; clearTimeout(alarm) }
        said?.push(block)
      }).then((tapped) => {
        line = tapped
        if (over) return line.stop()
        said = dictate({
          rate: line.rate, timeout, live, transcribe: api.transcribe, done: finish,
          onText: (text) => { onText(text); if (until?.(text)) finish({ text }) },
        })
      }).catch((e) => finish({ error: String(e.message || e) }))
    })
  }

  function _captureWithSR({ timeout, onText = () => {}, until }) {
    return new Promise((resolve) => {
      if (!SR) { resolve({ text: '', error: 'unsupported' }); return }
      const r = new SR()
      r.lang = lang
      r.continuous = false
      r.interimResults = true
      r.maxAlternatives = 1
      let text = '', cut = false, timer = 0, over = false
      const finish = (error) => {
        if (over) return
        over = true
        clearTimeout(timer)
        endCapture = finishEarly = null
        try { r.stop() } catch {}
        try { r.abort?.() } catch {}
        resolve({ text, error: text ? '' : error || '', cut })
      }
      // 已经听到的会从 onresult 出来, 没有就直接 onend
      const wrapUp = () => { clearTimeout(timer); timer = setTimeout(finish, 1500); try { r.stop() } catch {} }
      endCapture = () => { text = ''; finish() }
      finishEarly = () => { cut = true; wrapUp() }
      r.onresult = (ev) => {
        const parts = Array.from(ev.results)
        text = parts.map((p) => p[0]?.transcript || '').join('')
        if (!text) return
        if (until?.(text) || parts[parts.length - 1].isFinal) return finish()
        onText(text)
        clearTimeout(timer)                             // 字幕不动了就是说完了。等它自己宣布, iPad 上要多等一两秒
        timer = setTimeout(wrapUp, dangling(text) ? 2000 : 1200)
      }
      r.onerror = (ev) => finish(ev.error)
      r.onend = () => finish()
      r.onspeechstart = () => { clearTimeout(timer); timer = setTimeout(wrapUp, LONGEST) }
      timer = setTimeout(wrapUp, timeout)
      try { r.start() } catch (e) { finish(String(e.message || e)) }
    })
  }

  // 只等一两个字, 听到就收, 不等它说完。Whisper 一句要好几秒, 等不起, 用浏览器自带的听。
  async function listenAnswer({ timeout = 3500 } = {}) {
    const want = { timeout, until: (text) => classifyAnswer(text, getWakeWords()) !== 'unknown' }
    const { text, error: err } = await (unref(engine) === 'local' ? _captureFromMic({ ...want, live: true }) : _captureWithSR(want))
    return { result: classifyAnswer(text, getWakeWords()), text, error: err }
  }

  // ---- TTS ----

  // Mutable TTS settings; setTtsConfig() is called from the panel whenever settings change.
  const ttsConfig = { voice: '', lang, rate: 1.05, pitch: 1.0, enabled: true }

  function setTtsConfig(cfg = {}) {
    if (cfg.voice !== undefined) ttsConfig.voice = cfg.voice
    if (cfg.lang) ttsConfig.lang = cfg.lang
    if (cfg.rate !== undefined && Number.isFinite(+cfg.rate)) ttsConfig.rate = +cfg.rate
    if (cfg.pitch !== undefined && Number.isFinite(+cfg.pitch)) ttsConfig.pitch = +cfg.pitch
    if (cfg.enabled !== undefined) ttsConfig.enabled = !!cfg.enabled
  }

  function _findVoice(name) {
    if (!name || !window.speechSynthesis) return null
    const voices = window.speechSynthesis.getVoices() || []
    return voices.find((v) => v.name === name) || null
  }

  function speak(text, overrides = {}) {
    if (!text || typeof window === 'undefined' || !window.speechSynthesis) {
      return Promise.resolve()
    }
    if (ttsConfig.enabled === false && !overrides.force) return Promise.resolve()
    return new Promise((resolve) => {
      try {
        window.speechSynthesis.cancel()
        // iOS Safari occasionally leaves the queue paused after rapid cancel/speak
        // pairs (e.g. when meter+SR also held the audio session). Resume defensively.
        try { window.speechSynthesis.resume() } catch {}
        const u = new SpeechSynthesisUtterance(text)
        u.lang = overrides.lang || ttsConfig.lang || lang
        u.rate = overrides.rate ?? ttsConfig.rate ?? 1.05
        u.pitch = overrides.pitch ?? ttsConfig.pitch ?? 1.0
        const voiceName = overrides.voice ?? ttsConfig.voice
        const v = _findVoice(voiceName)
        if (v) u.voice = v
        u.onend = () => resolve()
        u.onerror = () => resolve()
        window.speechSynthesis.speak(u)
        // Safety timeout in case the engine never fires onend.
        setTimeout(resolve, Math.max(2500, text.length * 240))
      } catch {
        resolve()
      }
    })
  }

  function cancelSpeak() {
    try { window.speechSynthesis?.cancel() } catch {}
  }

  onBeforeUnmount(() => { stopWakeListening(); stopCapture(); cancelSpeak() })

  return {
    supported,
    wakeListening,
    wakeHeard,
    error,
    startWakeListening,
    stopWakeListening,
    captureUtterance,
    listenAnswer,
    finishCapture,
    stopCapture,
    speak,
    setTtsConfig,
    cancelSpeak,
  }
}
