<script setup lang="ts">
import { computed } from 'vue';
import { resolveAvatar } from '../avatars';

const props = withDefaults(defineProps<{
  person?: { id?: string; name?: string; avatar?: string | null; kind?: string } | null;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  online?: boolean | null;
  showPresence?: boolean;
}>(), {
  size: 'md',
  online: null,
  showPresence: false
});

const styleInfo = computed(() => resolveAvatar(props.person));

const sizeClass = computed(() => ({
  xs: 'w-5 h-5 text-[9px] rounded-[5px]',
  sm: 'w-8 h-8 text-[11px] rounded-[7px]',
  md: 'w-10 h-10 text-[12.5px] rounded-[9px]',
  lg: 'w-12 h-12 text-[14.5px] rounded-[11px]',
  xl: 'w-16 h-16 text-[19px] rounded-[14px]'
}[props.size]));
</script>

<template>
  <div class="relative inline-flex shrink-0 select-none">
    <div
      :class="sizeClass"
      :style="{ background: styleInfo.image ? styleInfo.bg : styleInfo.gradient, color: styleInfo.fg }"
      class="flex items-center justify-center font-semibold overflow-hidden tracking-tight ring-1 ring-inset ring-white/20 shadow-[0_2px_6px_-1px_rgba(0,0,0,0.14)]"
      :title="person?.name || ''"
    >
      <img
        v-if="styleInfo.image"
        :src="styleInfo.image"
        :alt="person?.name || ''"
        class="w-full h-full object-cover"
      />
      <span v-else class="leading-none px-0.5 truncate drop-shadow-[0_1px_1px_rgba(0,0,0,0.16)]">{{ styleInfo.label }}</span>
    </div>
    <span
      v-if="showPresence && person?.kind === 'agent'"
      class="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-[1.5px] border-[var(--wx-surface)]"
      :class="online === true ? 'bg-[#07C160] shadow-[0_0_6px_rgba(7,193,96,0.65)]' : online === false ? 'bg-gray-400' : 'bg-amber-400'"
      :title="online === true ? '在线' : online === false ? '离线 / 休眠' : '状态未知'"
    />
  </div>
</template>
