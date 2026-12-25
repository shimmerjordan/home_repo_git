// 打开麦克风。一份流两样用处: 随声音跳的音量条 (levels, 只为了看), 和 tap() 里一块块的原始录音 (送去认字)。
// 听写也得用这一份: iPad 上同时开两次麦克风, 先开的那份会变成没声音。
import { ref, onBeforeUnmount } from 'vue'

// 在音频线程里攒够 1024 个采样 (约 20 毫秒) 交出来一次。放成一段文本, 就不用另外下载一个文件。
const TAP = `registerProcessor('tap', class extends AudioWorkletProcessor {
  constructor() { super(); this.held = new Float32Array(1024); this.n = 0; this.port.onmessage = () => { this.over = true } }
  process([[x]]) {
    for (let i = 0; x && i < x.length; i++) {
      this.held[this.n++] = x[i]
      if (this.n === this.held.length) { this.port.postMessage(this.held); this.n = 0 }
    }
    return !this.over
  }
})`
let tapUrl = ''
const CODES = { NotAllowedError: 'not-allowed', SecurityError: 'not-allowed', NotFoundError: 'audio-capture', NotReadableError: 'audio-busy' }

export function useAudioMeter({ bars = 32 } = {}) {
  const active = ref(false)
  const error = ref('')
  const levels = ref(new Array(bars).fill(0))   // 0..1 frequency bins
  const rms = ref(0)                            // 0..1 overall loudness

  let stream = null
  let ctx = null
  let source = null
  let analyser = null
  let tapReady = null
  let raf = 0
  let resumeListener = null
  let turn = 0          // 等授权的那几秒里可能已经按了停, 回来时对不上号就把麦克风还回去

  async function start() {
    if (active.value) return
    stop()              // 上一次还在等授权的, 作废
    const mine = turn
    error.value = ''
    const Ctor = window.AudioContext || window.webkitAudioContext
    if (!Ctor) { error.value = '浏览器不支持 AudioContext'; return }
    // iOS Safari requires AudioContext.resume() to be called SYNCHRONOUSLY inside a
    // user-gesture handler. Awaiting getUserMedia first kicks us out of the gesture
    // frame, so we must resume() right after construction — before any await.
    ctx = new Ctor()
    try { ctx.resume() } catch {}
    tapUrl ||= URL.createObjectURL(new Blob([TAP], { type: 'text/javascript' }))
    tapReady = ctx.audioWorklet ? ctx.audioWorklet.addModule(tapUrl).then(() => true, () => false) : Promise.resolve(false)
    let opened
    try {
      opened = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      })
    } catch (e) {
      // Fall back to plain `audio: true` — older iOS rejects detailed constraints.
      try {
        opened = await navigator.mediaDevices.getUserMedia({ audio: true })
      } catch (e2) {
        if (mine === turn) { error.value = CODES[e2.name] || String(e2.message || e2); stop() }
        return
      }
    }
    if (mine !== turn) { opened.getTracks().forEach((t) => t.stop()); return }
    stream = opened
    // Defensive second resume — some iOS versions need both pre- and post-await.
    if (ctx.state === 'suspended') { try { await ctx.resume() } catch {} }
    if (mine !== turn) return

    // iOS occasionally suspends the AudioContext when SpeechRecognition or
    // SpeechSynthesis grab the audio session. Hook a global touch listener that
    // resumes the context the next time the user touches the page — that's a
    // legitimate gesture frame and brings the meter back to life.
    resumeListener = () => {
      if (ctx && ctx.state === 'suspended') { try { ctx.resume() } catch {} }
    }
    window.addEventListener('touchstart', resumeListener, { passive: true })
    window.addEventListener('click', resumeListener, { passive: true })
    document.addEventListener('visibilitychange', resumeListener)

    source = ctx.createMediaStreamSource(stream)
    analyser = ctx.createAnalyser()
    analyser.fftSize = 512
    analyser.smoothingTimeConstant = 0.7
    source.connect(analyser)
    const buf = new Uint8Array(analyser.frequencyBinCount)
    const timeBuf = new Uint8Array(analyser.fftSize)
    active.value = true

    const tick = () => {
      if (!active.value || !analyser) return
      analyser.getByteFrequencyData(buf)
      const out = new Array(bars).fill(0)
      const step = Math.floor(buf.length / bars)
      let total = 0
      for (let i = 0; i < bars; i++) {
        let sum = 0
        for (let j = 0; j < step; j++) sum += buf[i * step + j]
        const v = sum / (step * 255)
        out[i] = v
        total += v
      }
      levels.value = out
      // Compute RMS from the time-domain waveform instead of the frequency bins —
      // iPad's frequency analyser is heavily smoothed/auto-gained and reads near 0
      // for normal speech, while the time-domain bytes track real loudness reliably.
      analyser.getByteTimeDomainData(timeBuf)
      let acc = 0
      for (let i = 0; i < timeBuf.length; i++) {
        const c = (timeBuf[i] - 128) / 128
        acc += c * c
      }
      const rmsRaw = Math.sqrt(acc / timeBuf.length)
      // Map to 0..1 with a soft floor so quiet rooms don't show full bar.
      rms.value = Math.min(1, rmsRaw * 3)
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
  }

  // 把录音一块块交给 onBlock, 返回 { rate, stop }。先要 start() 成功。
  async function tap(onBlock) {
    const worklet = await tapReady
    let node
    if (worklet) {
      node = new AudioWorkletNode(ctx, 'tap')
      node.port.onmessage = (e) => onBlock(e.data)
    } else {
      node = ctx.createScriptProcessor(2048, 1, 1)
      node.onaudioprocess = (e) => onBlock(e.inputBuffer.getChannelData(0).slice())
    }
    const from = source
    from.connect(node)
    node.connect(ctx.destination)     // 不接到出口, 有的浏览器就不给它送声音; 它什么也不放出来
    return {
      rate: ctx.sampleRate,
      stop() {
        if (worklet) { node.port.onmessage = null; node.port.postMessage('stop') } else node.onaudioprocess = null
        try { from.disconnect(node); node.disconnect() } catch {}
      },
    }
  }

  function stop() {
    turn++
    active.value = false
    if (raf) cancelAnimationFrame(raf)
    raf = 0
    if (resumeListener) {
      window.removeEventListener('touchstart', resumeListener)
      window.removeEventListener('click', resumeListener)
      document.removeEventListener('visibilitychange', resumeListener)
      resumeListener = null
    }
    if (analyser) { try { analyser.disconnect() } catch {}; analyser = null }
    if (ctx) { try { ctx.close() } catch {}; ctx = source = null }
    if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null }
    levels.value = new Array(bars).fill(0)
    rms.value = 0
  }

  onBeforeUnmount(stop)

  return { active, error, levels, rms, start, stop, tap }
}
