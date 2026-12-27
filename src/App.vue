<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  DISCLAIMER_PARAGRAPHS,
  DISCLAIMER_TITLE,
  acceptDisclaimer,
  disclaimerAccepted,
  loadDisclaimerAccepted,
} from '@/api/disclaimer'

const route = useRoute()
const router = useRouter()

interface Tab {
  name: string
  label: string
  icon: string
  path: string
}

// OFM 放在底部导航最后一个位置（用户指定：不要放首页快捷区）
const TABS: Tab[] = [
  { name: 'home', label: '首页', icon: '◎', path: '/home' },
  { name: 'accounts', label: '账号', icon: '☰', path: '/accounts' },
  { name: 'checkin', label: '签到', icon: '✓', path: '/checkin' },
  { name: 'ofm', label: 'OFM', icon: '⚡', path: '/ofm' },
  { name: 'settings', label: '我的', icon: '⚙', path: '/settings' },
]

const bare = computed(() => route.meta.bare === true)

const activeName = computed(() => {
  const n = String(route.name ?? '')
  if (n === 'account-plugins') return 'accounts'
  if (n === 'accounts-add' || n === 'login-guide') return 'accounts'
  if (n === 'backup' || n === 'disclaimer') return 'settings'
  if (n === 'overview' || n === 'center') return 'home'
  if (n === 'chat') return 'ofm'
  return n
})

const gateRefused = ref(false)
const ready = ref(false)

function go(path: string) {
  if (route.path !== path) void router.push(path)
}

async function agree() {
  await acceptDisclaimer()
  gateRefused.value = false
  // 同意后如果当前停在奇怪的地方，就回首页
  if (route.path !== '/home') void router.replace('/home')
}

function refuse() {
  gateRefused.value = true
}

onMounted(async () => {
  await loadDisclaimerAccepted()
  ready.value = true
})
</script>

<template>
  <div class="app-shell" :class="{ 'no-tabs': bare }">
    <main class="app-main">
      <!-- 不要套 out-in transition：WebView 节流 transitionend 会导致停在上一页。 -->
      <router-view v-slot="{ Component }">
        <component :is="Component" class="route-view" />
      </router-view>
    </main>

    <nav v-if="!bare" class="tabbar">
      <button
        v-for="t in TABS"
        :key="t.name"
        class="tab"
        :class="{ on: activeName === t.name }"
        @click="go(t.path)"
      >
        <span class="tab-icon">{{ t.icon }}</span>
        <span class="tab-label">{{ t.label }}</span>
      </button>
    </nav>

    <!-- 首次启动：免责声明（必须同意才能用） -->
    <div v-if="ready && !disclaimerAccepted && route.path !== '/disclaimer'" class="gate">
      <div class="gate-card">
        <h2 class="gate-title">{{ DISCLAIMER_TITLE }}</h2>
        <p class="gate-sub">首次使用请先阅读并同意以下条款</p>
        <div class="gate-body">
          <p v-for="(p, i) in DISCLAIMER_PARAGRAPHS" :key="i" class="gate-p">
            <span class="gate-idx">{{ i + 1 }}.</span>{{ p }}
          </p>
        </div>
        <p v-if="gateRefused" class="gate-refuse">需要同意后才能使用本应用。不同意请直接关闭 App。</p>
        <button class="sh-btn primary block" @click="agree">我已阅读并同意</button>
        <button class="sh-btn ghost block gate-decline" @click="refuse">不同意</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.app-shell {
  /* 固定一屏高，滚动交给里面的 .app-main：
     之前是 min-height:100vh + .app-main{overflow:auto}，main 会跟着内容长高，
     自己没得滚、又把 `overscroll-behavior:contain` 挂在身上，安卓 WebView 里整页就滑不动了。 */
  height: 100vh;
  height: 100dvh;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  /* 底色交给主题变量：旧的蓝色径向渐变会压过海松主题 */
  background: var(--bg, #070b16);
  color: var(--text, #e8eeff);
}
.app-main {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  -webkit-overflow-scrolling: touch;
  /* 这里才是真正的滚动容器，到底不回弹到外壳 */
  overscroll-behavior-y: contain;
}
.app-shell.no-tabs .app-main {
  padding-bottom: env(safe-area-inset-bottom);
}
.tabbar {
  flex: none;
  position: sticky;
  bottom: 0;
  display: flex;
  align-items: stretch;
  gap: 2px;
  padding: 6px 6px calc(6px + env(safe-area-inset-bottom));
  background: var(--tabbar, rgba(8, 13, 26, 0.92));
  backdrop-filter: blur(14px);
  border-top: 1px solid var(--line, #1e2d4f);
}
.tab {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 6px 2px;
  border: none;
  border-radius: 12px;
  background: transparent;
  color: inherit;
  opacity: 0.5;
}
.tab.on {
  opacity: 1;
  background: var(--au-tint, rgba(79, 125, 255, 0.16));
  color: var(--au-ink, var(--accent-ink, #9dc0ff));
  box-shadow: none;
}
.tab-icon {
  font-size: 17px;
  line-height: 1;
}
.tab-label {
  font-size: 11px;
}
.route-view {
  animation: page-in 0.16s ease both;
}
@keyframes page-in {
  from {
    opacity: 0;
    transform: translateY(2px);
  }
}
@media (prefers-reduced-motion: reduce) {
  .route-view {
    animation: none;
  }
}
.gate {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 18px;
  background: var(--overlay, rgba(4, 7, 14, 0.86));
  backdrop-filter: blur(8px);
}
.gate-card {
  width: 100%;
  max-width: 460px;
  max-height: 88vh;
  display: flex;
  flex-direction: column;
  background: var(--sheet, linear-gradient(180deg, #101a30, #0b1426));
  border: 1px solid var(--line);
  border-radius: 20px;
  padding: 18px 16px;
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.55);
}
.gate-title {
  margin: 0;
  font-size: 18px;
  text-align: center;
}
.gate-sub {
  margin: 4px 0 10px;
  text-align: center;
  font-size: 11.5px;
  color: var(--muted);
}
.gate-body {
  overflow-y: auto;
  flex: 1;
  min-height: 0;
  margin-bottom: 12px;
  padding-right: 4px;
}
.gate-p {
  margin: 0 0 9px;
  font-size: 12px;
  line-height: 1.7;
  color: var(--text);
}
.gate-idx {
  color: var(--accent-ink);
  margin-right: 4px;
}
.gate-refuse {
  margin: 0 0 10px;
  font-size: 11.5px;
  color: var(--danger-ink);
  text-align: center;
}
.gate-decline {
  margin-top: 8px;
}
</style>
