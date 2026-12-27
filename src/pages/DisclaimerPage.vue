<script setup lang="ts">
import { useRouter } from 'vue-router'
import { DISCLAIMER_PARAGRAPHS, DISCLAIMER_TITLE } from '@/api/disclaimer'

const router = useRouter()
</script>

<template>
  <div class="sh-page">
    <header class="head">
      <button class="sh-btn ghost back" @click="router.back()">‹ 返回</button>
      <h1 class="sh-title">{{ DISCLAIMER_TITLE }}</h1>
    </header>
    <section class="sh-card">
      <p v-for="(p, i) in DISCLAIMER_PARAGRAPHS" :key="i" class="para">
        <span class="idx">{{ i + 1 }}.</span>{{ p }}
      </p>
    </section>
    <p class="sh-note">本页内容与首次启动时弹出的免责声明为同一份（v3.0）。</p>
  </div>
</template>

<style scoped>
.head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
}
.back {
  padding: 6px 10px;
  font-size: 12px;
}
.para {
  margin: 0 0 10px;
  font-size: 12.5px;
  line-height: 1.75;
  color: var(--text);
}
.para:last-child {
  margin-bottom: 0;
}
.idx {
  color: var(--accent-ink);
  margin-right: 4px;
  font-weight: 600;
}
</style>
