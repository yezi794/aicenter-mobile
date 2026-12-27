<script setup lang="ts">
/**
 * 官方入口卡片：给渠道指路到它自己的官网/控制台，**不碰本机账号数据**。
 *
 * 只用系统浏览器打开（或复制地址），这样 Cookie/密码都留在官方站里，
 * 和我们本机保险箱里的凭据互不影响 —— 也就是「官网登录与本机账号分开」。
 */
import { ref } from 'vue'
import { useRouter } from 'vue-router'
import { Capacitor } from '@capacitor/core'
import { Browser } from '@capacitor/browser'
import { Clipboard } from '@capacitor/clipboard'
import { getSite, openSite } from '../api/ac/official'

const props = defineProps<{ provider: string }>()

const native = Capacitor.isNativePlatform()

const router = useRouter()
const message = ref('')
const opening = ref(false)

const site = (): ReturnType<typeof getSite> => getSite(props.provider)

async function visit(): Promise<void> {
  if (opening.value) return
  opening.value = true
  message.value = ''
  try {
    await openSite(props.provider, async (url) => {
      if (native) {
        await Browser.open({ url })
        return
      }
      const w = window.open(url, '_blank')
      if (!w) throw new Error('blocked')
      w.opener = null
    })
    message.value = '已打开官方页面。此操作不会向本机写入账号。'
  } catch {
    message.value = '未能打开，请复制地址到系统浏览器。'
  } finally {
    opening.value = false
  }
}

async function duplicate(): Promise<void> {
  try {
    await Clipboard.write({ string: site()?.url ?? '' })
    message.value = '已复制官网地址'
  } catch {
    message.value = '复制未完成，可长按域名查看地址。'
  }
}
</script>

<template>
  <section v-if="site()" class="ac-official">
    <div class="ac-url">
      <b>{{ site()!.host }}</b>
      <span class="sh-pill ok">{{ site()!.kind }}</span>
    </div>
    <p>{{ site()!.guide }}</p>
    <div class="ac-cta">
      <button class="sh-btn primary" :disabled="opening" @click="visit">
        {{ opening ? '打开中…' : '打开官方入口 ↗' }}
      </button>
      <button class="sh-btn" @click="duplicate">复制地址</button>
    </div>
    <button
      v-if="site()!.api"
      class="sh-btn block mt"
      @click="router.push({ path: '/settings', query: { apiFor: props.provider } })"
    >
      管理自己的 API Key
    </button>
    <p class="sh-sub">{{ message || '官网登录与本机账号分开。仅在服务方支持授权回传时，才能自动关联。' }}</p>
  </section>
  <p v-else class="sh-note">未确认该渠道，请重新选择。</p>
</template>
