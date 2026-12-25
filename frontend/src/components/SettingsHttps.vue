<script setup>
// 手机和平板要用麦克风, 地址必须是 https, 设备还要信任这台服务器自己签的证书。
import Icon from './Icon.vue'

const secure = window.isSecureContext
const onHttps = location.protocol === 'https:'
// 当前就是 https 就用现在的地址; 否则按默认端口猜一个, 并说明是猜的
const target = onHttps ? location.origin : `https://${location.hostname}:8443`
</script>

<template>
  <div class="card divide-y divide-slate-200">
    <p class="flex items-start gap-2.5 p-4 text-sm leading-6 sm:p-5" :class="secure ? 'text-emerald-800' : 'text-amber-900'">
      <Icon :name="secure ? 'check' : 'alert'" class="mt-0.5 flex-none" />
      <span v-if="secure && onHttps">这台设备已经用 https 打开，可以用麦克风。</span>
      <span v-else-if="secure">这是本机地址，不用证书也能用麦克风。别的设备要按下面做一遍。</span>
      <span v-else>现在是普通 http 地址，浏览器不让用麦克风。按下面做一遍，每台设备只要做一次。</span>
    </p>
    <div class="p-4 sm:p-5">
      <h3 class="text-sm font-semibold text-slate-900">在 iPad 或 iPhone 上</h3>
      <ol class="mt-3 list-decimal space-y-3 pl-5 text-sm leading-6 text-slate-700 marker:font-medium marker:text-slate-500">
        <li>用 Safari 打开这个页面，下载证书。<br /><a href="/ca.crt" target="_blank" rel="noopener" class="btn btn-secondary mt-1.5"><Icon name="download" :size="18" />下载证书</a></li>
        <li>打开“设置 › 通用 › VPN 与设备管理”，点刚下载的描述文件，安装。</li>
        <li>打开“设置 › 通用 › 关于本机 › 证书信任设置”，打开 Voice Storage Local CA。</li>
        <li>以后用这个地址打开：<br /><code class="mt-1 inline-block select-text break-all rounded-lg bg-slate-100 px-3 py-1.5 text-[13px] text-slate-800">{{ target }}</code>
          <span v-if="!onHttps" class="hint mt-1 block">8443 是默认端口。部署时改过 APP_PORT，就换成改后的。</span></li>
      </ol>
    </div>
    <div class="p-4 sm:p-5">
      <h3 class="text-sm font-semibold text-slate-900">安卓和电脑</h3>
      <p class="mt-1.5 text-sm leading-6 text-slate-700">下载同一个证书，在系统的安全设置里装成“CA 证书”（受信任的根证书），再用上面的地址打开。</p>
    </div>
  </div>
</template>
