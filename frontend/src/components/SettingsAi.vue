<script setup>
// AI 模型: 服务商、地址、密钥、模型和测试连接; 其余很少动的收在"高级"里。
import { computed, ref } from 'vue'
import Icon from './Icon.vue'
import SecretField from './SecretField.vue'
import { api } from '../api'
import { useSettingsForm } from '../composables/useSettingsForm'
import { reason } from '../composables/useToast'

const { form, saved, secrets, changed, saving, save } = useSettingsForm()
const llm = computed(() => form.llm)
const claude = computed(() => llm.value.api_format === 'anthropic')
// "自适应"只有 Claude 有; 换成别家时按没指定显示, 原来选的先留着
const thinking = computed({
  get: () => (claude.value || llm.value.thinking === 'disabled' ? llm.value.thinking : ''),
  set: (v) => { llm.value.thinking = v },
})

const PROVIDERS = [
  { label: 'OpenAI', base_url: 'https://api.openai.com/v1', model: 'gpt-4o-mini', supports_tools: true, api_format: 'openai' },
  { label: '硅基流动 SiliconFlow', base_url: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-7B-Instruct', supports_tools: true, api_format: 'openai' },
  { label: 'DeepSeek', base_url: 'https://api.deepseek.com/v1', model: 'deepseek-chat', supports_tools: true, api_format: 'openai' },
  { label: '智谱 GLM', base_url: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash', supports_tools: true, api_format: 'openai' },
  { label: 'Claude 官方', base_url: 'https://api.anthropic.com', model: 'claude-haiku-4-5-20251001', supports_tools: true, api_format: 'anthropic' },
  { label: 'cc-trans（Claude 反代）', base_url: 'http://host.docker.internal:8787', model: 'claude-haiku-4-5-20251001', supports_tools: true, api_format: 'anthropic', note: '密钥填 cc-trans 发的客户端令牌，cct- 开头。' },
  { label: 'Ollama（本机）', base_url: 'http://host.docker.internal:11434/v1', model: 'qwen2.5:7b-instruct', supports_tools: false, api_format: 'openai', note: '不用填密钥。' },
]
const provider = computed({
  get: () => PROVIDERS.findIndex((p) => p.base_url === llm.value.base_url && p.api_format === llm.value.api_format),
  set(i) {
    if (!PROVIDERS[i]) return
    const { label, note, ...fields } = PROVIDERS[i]
    Object.assign(form.llm, fields)
  },
})
const note = computed(() => PROVIDERS[provider.value]?.note)
// 换了地址却没换密钥, 旧密钥会发给新的服务商, 多半也通不过
const staleKey = computed(() => llm.value.base_url !== saved.llm.base_url && secrets['llm.api_key'] && !llm.value.api_key)

const testing = ref(false)
const result = ref(null)              // { ok, text }
async function test() {
  testing.value = true
  result.value = null
  try {
    if (changed.value.length && !(await save())) return
    result.value = { ok: true, text: (await api.testLLM()).content }
  } catch (e) { result.value = { ok: false, text: reason(e) } } finally { testing.value = false }
}
</script>

<template>
  <div class="card divide-y divide-slate-200">
    <div class="space-y-4 p-4 sm:p-5">
      <label class="block">
        <span class="field">服务商</span>
        <select v-model.number="provider" class="input">
          <option v-for="(p, i) in PROVIDERS" :key="p.label" :value="i">{{ p.label }}</option>
          <option :value="-1">其他，自己填地址</option>
        </select>
        <span v-if="note" class="hint mt-1 block">{{ note }}</span>
      </label>
      <label class="block">
        <span class="field">接口地址</span>
        <input v-model="llm.base_url" type="url" class="input" autocomplete="off" autocapitalize="off" spellcheck="false" />
      </label>
      <SecretField v-model="llm.api_key" label="密钥" :is-set="secrets['llm.api_key']">
        <span v-if="staleKey" class="mt-1 block text-[13px] leading-relaxed text-amber-800">地址换了，密钥还是原来那个。新服务商一般要用它自己的密钥。</span>
      </SecretField>
      <label class="block">
        <span class="field">模型</span>
        <input v-model="llm.model" class="input" autocomplete="off" autocapitalize="off" spellcheck="false" />
      </label>
      <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
        <button type="button" class="btn btn-secondary" :disabled="testing || saving" @click="test">
          {{ testing ? '正在问模型…' : changed.length ? '保存并测试' : '测试连接' }}
        </button>
        <p v-if="result" class="flex min-w-0 flex-1 items-start gap-2 break-words text-sm leading-6" :class="result.ok ? 'text-emerald-800' : 'text-red-700'" role="status">
          <Icon :name="result.ok ? 'check' : 'alert'" :size="18" class="mt-[3px] flex-none" />
          <span class="min-w-0">{{ result.ok ? `通了，模型回答“${result.text}”` : result.text }}</span>
        </p>
      </div>
    </div>

    <div class="p-4 sm:px-5">
      <label class="check"><input v-model="form.enrich.auto" type="checkbox" />新登记的物品自动补上分类、别名和用途标签</label>
      <p class="hint pl-7">只填空着的，拿不准就空着。补了什么在物品页能看，也能撤销。</p>
    </div>

    <details class="fold px-4 sm:px-5">
      <summary>高级<Icon name="down" :size="16" /></summary>
      <div class="space-y-4 pb-5 pt-1">
        <div>
          <span class="field">接口格式</span>
          <div class="seg">
            <button type="button" :aria-pressed="!claude" @click="llm.api_format = 'openai'">OpenAI 兼容</button>
            <button type="button" :aria-pressed="claude" @click="llm.api_format = 'anthropic'">Anthropic</button>
          </div>
        </div>
        <div class="grid gap-4 sm:grid-cols-2">
          <label class="block">
            <span class="field">思考方式</span>
            <select v-model="thinking" class="input">
              <option value="">不指定</option><option v-if="claude" value="adaptive">自适应</option><option value="disabled">关闭，回答更快</option>
            </select>
          </label>
          <label v-if="claude" class="block">
            <span class="field">投入程度</span>
            <select v-model="llm.effort" class="input">
              <option value="">不指定</option><option value="low">low，最快</option><option v-for="e in ['medium', 'high', 'xhigh', 'max']" :key="e">{{ e }}</option>
            </select>
          </label>
          <p class="hint sm:col-span-2">{{ claude ? '不指定时所有 Claude 都能用；Haiku 4.5 这类老模型不认这两项。想让语音回答更快，可以选“关闭”加 low。' : 'qwen3、DeepSeek、GLM 这类会先想一遍再回答的模型，关掉答得更快。' }}</p>
        </div>
        <div class="grid gap-4 sm:grid-cols-3">
          <label v-if="!claude" class="block">
            <span class="field">随机度</span>
            <input v-model.number="llm.temperature" type="number" min="0" max="2" step="0.1" inputmode="decimal" class="input" />
          </label>
          <label class="block">
            <span class="field">最多等几秒</span>
            <input v-model.number="llm.timeout" type="number" min="5" max="300" inputmode="numeric" class="input" />
          </label>
          <label class="block">
            <span class="field">回答长度上限（token）</span>
            <input v-model.number="llm.max_tokens" type="number" min="2048" max="16384" step="512" inputmode="numeric" class="input" />
          </label>
        </div>
        <p class="hint">长度上限太小，一句话说好几件东西时回答会被截断，后面几件就丢了。4096 够用。</p>
        <div>
          <label class="check"><input v-model="llm.supports_tools" type="checkbox" />模型支持工具调用</label>
          <p class="hint pl-7">老版本 Ollama 不支持就关掉，改用 JSON 回答。</p>
        </div>
        <div>
          <label class="check"><input v-model="llm.fast_mode" type="checkbox" />极速模式</label>
          <p class="hint pl-7">提示词更短、给模型看的物品更少。适合轻量模型，物品多时会认得没那么准。</p>
        </div>
      </div>
    </details>
  </div>
</template>
