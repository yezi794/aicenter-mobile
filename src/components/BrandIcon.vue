<script setup lang="ts">
/** 渠道图标：优先真实 favicon；缺图时用品牌色 + 首字母兜底（不再是干巴巴一个灰字母）。 */
import { computed, ref } from 'vue'
import { brandColor, brandIcon } from '@/brand'

const props = defineProps<{ id: string; name: string; size?: number }>()
const failed = ref(false)

const src = computed(() => (failed.value ? '' : brandIcon(props.id)))
const letter = computed(() => {
  const m = props.name.match(/[A-Za-z0-9]/)
  return (m ? m[0] : props.name.slice(0, 1)).toUpperCase()
})
const box = computed(() => `${props.size ?? 40}px`)
const bg = computed(() => brandColor(props.id))
</script>

<template>
  <span class="brand" :style="{ width: box, height: box, background: src ? 'transparent' : bg }">
    <img v-if="src" :src="src" :alt="name" loading="lazy" @error="failed = true" />
    <span v-else class="letter">{{ letter }}</span>
  </span>
</template>

<style scoped>
.brand {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 11px;
  overflow: hidden;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28);
}
img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: #fff;
  padding: 3px;
  border-radius: 11px;
}
.letter {
  color: #fff;
  font-weight: 800;
  font-size: 15px;
}
</style>
