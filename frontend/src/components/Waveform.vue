<script setup>
// 麦克风音量条。自己去读音量, 一秒几十次的重绘只落在这个小组件里, 不拖着整页一起画。
defineProps({
  meter: { type: Object, required: true },       // useAudioMeter() 的返回值
  height: { type: Number, default: 28 },
})
</script>

<template>
  <div class="flex w-full items-center gap-[3px]" :style="{ height: height + 'px' }" aria-hidden="true">
    <i v-for="(v, i) in meter.levels.value" :key="i" class="h-full flex-1 rounded-sm transition-transform duration-75"
       :class="meter.active.value ? 'bg-slate-700' : 'bg-slate-300'" :style="{ transform: `scaleY(${Math.max(0.08, v)})` }" />
  </div>
</template>
