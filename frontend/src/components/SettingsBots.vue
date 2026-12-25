<script setup>
// 群机器人: 在聊天群里说一句, 和在语音页说一样。三家各一行, 点开再填。
import { computed } from 'vue'
import Icon from './Icon.vue'
import SecretField from './SecretField.vue'
import { copyText } from '../composables/browser'
import { useSettingsForm } from '../composables/useSettingsForm'
import { notify } from '../composables/useToast'

const { form, saved, secrets } = useSettingsForm()
const webhook = `${location.origin}/api/dingtalk/webhook`

const BOTS = [
  { id: 'feishu', name: '飞书', note: '家里不用公网地址', secret: 'app_secret', lack: '缺密钥' },
  { id: 'telegram', name: 'Telegram', note: '家里不用公网地址，国内要有代理', secret: 'bot_token', lack: '缺密钥' },
  { id: 'dingtalk', name: '钉钉', note: '钉钉的服务器要能访问到这里', secret: 'sign_secret', lack: '没设加签' },
]
// 状态说的是现在真正在跑的, 所以看已保存的那份
const state = computed(() => Object.fromEntries(BOTS.map((b) => {
  if (!saved[b.id].enabled) return [b.id, { text: '没开', tone: '' }]
  return [b.id, secrets[`${b.id}.${b.secret}`] ? { text: '已启用', tone: '!bg-emerald-50 !text-emerald-800' } : { text: b.lack, tone: '!bg-amber-50 !text-amber-900' }]
})))

async function copyWebhook() {
  if (await copyText(webhook)) notify('地址已复制')
  else notify('复制不了，请长按地址手动复制', { kind: 'error' })
}
</script>

<template>
  <div class="card divide-y divide-slate-200">
    <details v-for="b in BOTS" :key="b.id" class="fold px-4 sm:px-5">
      <summary class="!min-h-[60px]">
        <span class="min-w-0 flex-1">
          <span class="flex items-center gap-2 text-slate-900">{{ b.name }}<span class="tag" :class="state[b.id].tone">{{ state[b.id].text }}</span></span>
          <span class="block text-[13px] font-normal leading-5 text-slate-500">{{ b.note }}</span>
        </span>
        <Icon name="down" :size="16" />
      </summary>

      <div class="space-y-4 pb-5">
        <label class="check"><input v-model="form[b.id].enabled" type="checkbox" />启用</label>

        <template v-if="b.id === 'feishu'">
          <p class="hint">在<a class="link" href="https://open.feishu.cn/app" target="_blank" rel="noopener">飞书开放平台</a>建一个自建应用，开通“接收消息”权限，订阅 <code>im.message.receive_v1</code>，订阅方式选“长连接”。一步一步的做法写在仓库的 docs/bots/feishu.md。</p>
          <div class="grid gap-4 sm:grid-cols-2">
            <label class="block"><span class="field">App ID</span><input v-model="form.feishu.app_id" class="input" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="cli_…" /></label>
            <SecretField v-model="form.feishu.app_secret" label="App Secret" :is-set="secrets['feishu.app_secret']" />
          </div>
          <div class="grid gap-4 sm:grid-cols-2">
            <label class="block"><span class="field">只让这些群用</span><textarea v-model="form.feishu.allowed_chat_ids" rows="2" class="input" spellcheck="false" placeholder="oc_…，一行一个" /></label>
            <label class="block"><span class="field">只让这些人用</span><textarea v-model="form.feishu.allowed_open_ids" rows="2" class="input" spellcheck="false" placeholder="ou_…，一行一个" /></label>
          </div>
        </template>

        <template v-else-if="b.id === 'telegram'">
          <p class="hint">找 @BotFather 发 /newbot，拿到 Bot Token 填在下面。把机器人拉进群里发一句话，这个群的 id 会出现在“诊断”的日志里。</p>
          <SecretField v-model="form.telegram.bot_token" label="Bot Token" :is-set="secrets['telegram.bot_token']" placeholder="123456:ABC-DEF…" />
          <div class="grid gap-4 sm:grid-cols-2">
            <label class="block"><span class="field">只让这些群用</span><textarea v-model="form.telegram.allowed_chat_ids" rows="2" class="input" spellcheck="false" placeholder="群 id 是负数，一行一个" /></label>
            <label class="block"><span class="field">只让这些人用</span><textarea v-model="form.telegram.allowed_user_ids" rows="2" class="input" spellcheck="false" placeholder="用户 id，一行一个" /></label>
          </div>
        </template>

        <template v-else>
          <p class="hint">在钉钉群的“机器人管理”里加一个自定义机器人，安全设置选“加签”，把下面的地址填给它。家里部署要先做端口转发或内网穿透，做法写在仓库的 docs/bots/dingtalk.md。</p>
          <div>
            <span class="field">Webhook 地址</span>
            <div class="flex items-center gap-2">
              <code class="min-w-0 flex-1 select-text break-all rounded-lg bg-slate-100 px-3 py-2 text-[13px] text-slate-800">{{ webhook }}</code>
              <button type="button" class="btn btn-ghost btn-icon" aria-label="复制地址" title="复制地址" @click="copyWebhook"><Icon name="copy" :size="18" /></button>
            </div>
          </div>
          <SecretField v-model="form.dingtalk.sign_secret" label="加签密钥" :is-set="secrets['dingtalk.sign_secret']" placeholder="SEC…">
            <span class="hint mt-1 block">不填就不验证是谁发来的，地址能从外网访问时一定要填。</span>
          </SecretField>
          <label class="block"><span class="field">只让这些人用</span><textarea v-model="form.dingtalk.allowed_users" rows="2" class="input" spellcheck="false" placeholder="工号或昵称，一行一个" /></label>
        </template>
        <p class="hint !mt-2">名单留空，群里谁都能用。</p>
      </div>
    </details>
  </div>
</template>
