<script setup lang="ts">
import { ref } from 'vue'
import { Preferences } from '@capacitor/preferences'
import { Clipboard } from '@capacitor/clipboard'
import { recover } from '@/api/ac/recovery'
import { openText } from '@/api/vault'
import { reloadUsageLedger } from '../api/usage-ledger'

const props = defineProps<{ message: string }>()
const emit = defineEmits<{ recovered: [] }>()
const busy = ref(false)
const info = ref('')
const lastMsg = ref(props.message)
const MARK_KEY = 'aicenter.restore.pending.v1'

const prefs = {
  get: (o: { key: string }) => Preferences.get(o),
  set: (o: { key: string; value: string }) => Preferences.set(o),
  remove: (o: { key: string }) => Preferences.remove(o),
}

async function retry(): Promise<void> {
  busy.value = true
  info.value = ''
  try {
    await recover(prefs, openText)
    await reloadUsageLedger().catch(() => undefined)
    emit('recovered')
  } catch (e) {
    lastMsg.value = e instanceof Error ? e.message : String(e)
    info.value = '回滚仍未成功：' + lastMsg.value
  } finally {
    busy.value = false
  }
}

async function forceEnter(): Promise<void> {
  if (!window.confirm('确认放弃未完成的还原点并直接进入？')) return
  if (!window.confirm('这会以当前存储里的数据为准（可能是新旧混合），确定继续？')) return
  busy.value = true
  try {
    await Preferences.remove({ key: MARK_KEY })
    emit('recovered')
  } catch (e) {
    info.value = '清除保护标记失败：' + (e instanceof Error ? e.message : String(e))
  } finally {
    busy.value = false
  }
}

async function copySnapshot(): Promise<void> {
  busy.value = true
  info.value = ''
  try {
    const keys = [
      'vault.items', 'aicenter.apikeys', 'aicenter.ofm', 'aicenter.ofm.panel',
      'aicenter.ofm.pick', 'aicenter.ofm.eac', 'aicenter.provider.enabled',
      'aicenter.channels', 'aicenter.ofm.usage', 'aicenter.usage.ledger', 'aicenter.chat.v1',
    ]
    const data: Record<string, string | null> = {}
    for (const k of keys) data[k] = (await Preferences.get({ key: k })).value
    await Clipboard.write({ string: JSON.stringify({ exportedAt: new Date().toISOString(), data }) })
    info.value = '已把当前本机数据复制到剪贴板，可先粘到文件里保底。'
  } catch (e) {
    info.value = `复制失败：${e instanceof Error ? e.message : String(e)}`
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div style="min-height:100dvh;padding:28px 20px;background:#0f1115;color:#e9edf5;font-size:14px;line-height:1.7">
    <h2 style="margin:12px 0">上次数据恢复没有完成</h2>
    <p style="color:#ffb26b">{{ lastMsg }}</p>
    <p style="color:#9aa4b8">
      为保护账号和积分，App 已暂停进入正常页面（防止半新半旧的数据继续被写入或覆盖）。
      建议先点「复制当前数据」把现有数据保底，再点「重试回滚」。
    </p>
    <button
      style="width:100%;margin-top:14px;padding:13px;border-radius:10px;border:none;background:#3b82f6;color:#fff;font-size:14px"
      :disabled="busy"
      @click="retry"
    >
      {{ busy ? '正在处理…' : '重试回滚并进入 App' }}
    </button>
    <button
      style="width:100%;margin-top:10px;padding:12px;border-radius:10px;border:1px solid #2b3242;background:transparent;color:#e9edf5;font-size:14px"
      :disabled="busy"
      @click="copySnapshot"
    >
      复制当前数据到剪贴板（保底）
    </button>
    <button
      style="width:100%;margin-top:22px;padding:10px;border-radius:10px;border:1px solid #5a2a2a;background:transparent;color:#ff8a9b;font-size:12px"
      :disabled="busy"
      @click="forceEnter"
    >
      放弃回滚、以当前数据为准进入（需两次确认）
    </button>
    <p v-if="info" style="color:#9aa4b8;margin-top:12px">{{ info }}</p>
  </div>
</template>
