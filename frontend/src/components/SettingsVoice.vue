<script setup>
// 语音: 怎么唤醒、怎么听、动手前问不问、用什么声音回答。
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { api } from '../api'
import Icon from './Icon.vue'
import { useSettingsForm } from '../composables/useSettingsForm'

const { form, saved, savedAt } = useSettingsForm()
const v = computed(() => form.voice)

// 实际在用谁由服务端说了算: 模型在不在, 只有它知道
const stt = ref(null)
watch(savedAt, () => api.sttStatus().then((s) => { stt.value = s }, () => {}), { immediate: true })
const NAME = { local: '本机识别', whisper: 'Whisper', browser: '浏览器自带的' }
const engines = computed(() => {
  const { engine, local } = stt.value || {}
  const now = engine && saved.voice.stt === v.value.stt ? `现在用的是${NAME[engine]}。` : ''
  return [
    { id: 'auto', label: '自动', note: now && v.value.stt === 'auto' ? now : '能在本机认就在本机认，不行再用别的。' },
    { id: 'local', label: '本机识别', note: local && !local.ready ? `用不了：${local.reason}` : '在你自己的服务器上认，不出家门，也最快。', off: local && !local.ready },
    { id: 'whisper', label: '自己的 Whisper 服务', note: '也不出家门，但一句话要等几秒。' },
    { id: 'browser', label: '浏览器自带的', note: '要联网，声音会交给浏览器厂商去认。' },
  ]
})

// 浏览器的音色列表是异步来的, iPad 上要等一会儿才有
const synth = window.speechSynthesis
const voices = ref([])
const isChinese = (x) => /^(zh|cmn|yue|wuu|nan)/i.test(x.lang)
function readVoices() { voices.value = [...(synth.getVoices() || [])].sort((a, b) => isChinese(b) - isChinese(a)) }
if (synth) { readVoices(); synth.onvoiceschanged = readVoices }
onBeforeUnmount(() => { if (synth) { synth.onvoiceschanged = null; synth.cancel() } })
// 选好的音色可能在另一台设备上, 这台没有时也要显示出来, 不能悄悄变成"默认"
const missing = computed(() => v.value.tts_voice && !voices.value.some((x) => x.name === v.value.tts_voice))

function preview() {
  const u = new SpeechSynthesisUtterance('药箱在电视柜里，创可贴还有八片。')
  const voice = voices.value.find((x) => x.name === v.value.tts_voice)
  if (voice) u.voice = voice
  u.lang = voice?.lang || v.value.tts_lang || 'zh-CN'
  u.rate = Number(v.value.tts_rate) || 1.05
  u.pitch = Number(v.value.tts_pitch) || 1
  synth.cancel()
  synth.speak(u)
}
</script>

<template>
  <div class="card divide-y divide-slate-200">
    <section class="space-y-4 p-4 sm:p-5">
      <h3 class="text-sm font-semibold text-slate-900">听</h3>
      <label class="block">
        <span class="field">唤醒词</span>
        <input v-model="v.wake_words" class="input" autocomplete="off" placeholder="小库，管家" />
        <span class="hint mt-1 block">几个词用逗号隔开。在语音页打开“听唤醒词”后，喊一声就开始听。</span>
      </label>
      <fieldset>
        <legend class="field">把话变成文字</legend>
        <template v-for="e in engines" :key="e.id">
          <label class="engine" :class="e.off && v.stt !== e.id && 'cursor-not-allowed'">
            <input v-model="v.stt" type="radio" :value="e.id" :disabled="e.off && v.stt !== e.id" />
            <span class="min-w-0">{{ e.label }}<span class="hint block">{{ e.note }}</span></span>
          </label>
          <label v-if="e.id === 'whisper' && v.stt === 'whisper'" class="mb-2 mt-1 block pl-7">
            <span class="field">Whisper 地址</span>
            <input v-model="v.whisper_url" type="url" class="input" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="http://whisper:9000" />
          </label>
        </template>
      </fieldset>
    </section>

    <section class="space-y-1 p-4 sm:p-5">
      <h3 class="mb-2 text-sm font-semibold text-slate-900">动手之前</h3>
      <div>
        <label class="check"><input v-model="v.confirm_before_apply" type="checkbox" />改库存前让我逐条确认</label>
        <p class="hint pl-7">名字认错了可以当场改，查东西不会问。群机器人不看这个开关：小改动直接做，删东西、没认准是哪件、一次改好几样时先在群里问。</p>
      </div>
      <div>
        <label class="check"><input v-model="v.confirm_before_llm" type="checkbox" />听完先问我听得对不对</label>
        <p class="hint pl-7">识别常出错时再打开，每句话会多等一会儿。</p>
      </div>
      <label class="block pt-3">
        <span class="field">把握低于 {{ Math.round(v.confidence_threshold * 100) }}% 时先问我</span>
        <input v-model.number="v.confidence_threshold" type="range" min="0" max="1" step="0.05" class="h-9 w-full max-w-sm cursor-pointer" />
      </label>
    </section>

    <section class="space-y-4 p-4 sm:p-5">
      <h3 class="text-sm font-semibold text-slate-900">说</h3>
      <div class="!mt-1">
        <label class="check"><input v-model="v.tts_enabled" type="checkbox" />把回答念出来</label>
        <p class="hint pl-7">对所有设备生效。只想让某一台不出声，去语音页关“念出回答”。</p>
      </div>
      <template v-if="v.tts_enabled">
        <div>
          <label class="field" for="tts-voice">音色</label>
          <div class="flex gap-2">
            <select id="tts-voice" v-model="v.tts_voice" class="input min-w-0 flex-1">
              <option value="">浏览器默认</option>
              <option v-if="missing" :value="v.tts_voice">{{ v.tts_voice }}（这台设备上没有）</option>
              <option v-for="x in voices" :key="x.voiceURI" :value="x.name">{{ x.name }} · {{ x.lang }}{{ x.localService ? '' : ' · 要联网' }}</option>
            </select>
            <button type="button" class="btn btn-secondary" :disabled="!synth" @click="preview"><Icon name="volume" :size="18" />试听</button>
          </div>
          <p class="hint mt-1">音色由各台设备自己提供。iPad 和 Mac 上的婷婷（Tingting）、美佳（Mei-Jia）比较自然。</p>
        </div>
        <details class="fold !mt-2">
          <summary>语速、音调和语种<Icon name="down" :size="16" /></summary>
          <div class="grid gap-4 pt-1 sm:grid-cols-3">
            <label class="block">
              <span class="field">语速 {{ v.tts_rate }}</span>
              <input v-model.number="v.tts_rate" type="range" min="0.5" max="2" step="0.05" class="h-9 w-full cursor-pointer" />
            </label>
            <label class="block">
              <span class="field">音调 {{ v.tts_pitch }}</span>
              <input v-model.number="v.tts_pitch" type="range" min="0" max="2" step="0.05" class="h-9 w-full cursor-pointer" />
            </label>
            <label class="block">
              <span class="field">语种</span>
              <select v-model="v.tts_lang" class="input">
                <option value="zh-CN">普通话</option><option value="zh-TW">台湾国语</option><option value="zh-HK">粤语</option><option value="en-US">英语</option>
              </select>
            </label>
          </div>
        </details>
      </template>
    </section>
  </div>
</template>

<style scoped>
.engine { @apply flex cursor-pointer select-none items-start gap-2.5 py-1.5 text-sm text-slate-800; }
.engine > input { @apply mt-0.5 h-[18px] w-[18px] flex-none; }
</style>
