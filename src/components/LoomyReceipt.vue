<script setup lang="ts">
import { computed, ref, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { vaultItems } from '../api/vault'
import { checkLoomy, checking, loomyDetail } from '../api/loomy-status'
import { setBackInterceptor } from '../back'
const props = defineProps<{ accountId: string; auto: boolean }>()
const emit = defineEmits<{ close: [] }>()
const dialog = ref<HTMLDialogElement>()
const row = computed(() => vaultItems.value.find((a) => a.id === props.accountId && a.provider === 'loomy'))
const busy = computed(() => checking(props.accountId))
const attempted = ref(false)
const reason = ref('')
const ok = computed(
  () =>
    attempted.value &&
    !busy.value &&
    !reason.value &&
    row.value?.balance?.status === 'ok' &&
    row.value.balance.amount != null,
)
let live = true
function close() {
  if (!live) return
  live = false
  dialog.value?.close()
  emit('close')
}
const remove = setBackInterceptor(() => {
  if (!live) return false
  close()
  return true
})
async function query() {
  if (busy.value || !live) return
  reason.value = ''
  attempted.value = true
  const msg = await checkLoomy(props.accountId)
  if (live) reason.value = msg
}
onMounted(async () => {
  await nextTick()
  if (!live) return
  if (dialog.value?.showModal) dialog.value.showModal()
  else dialog.value?.setAttribute('open', '')
  if (props.auto) void query()
})
onBeforeUnmount(() => {
  live = false
  remove()
  dialog.value?.close()
})
</script>
<template>
  <Teleport to="body">
    <dialog ref="dialog" aria-labelledby="loomy-status-title" class="loomy-receipt" @cancel.prevent="close">
      <button class="cross" aria-label="关闭并返回账号" @click="close">×</button>
      <small>Loomy · 讯飞</small>
      <h2 id="loomy-status-title">{{ ok ? '余额查询成功' : '账号已保存' }}</h2>
      <div aria-live="polite">
        <p v-if="busy">正在核对官网积分，关闭后会继续查询。</p>
        <p v-else-if="reason">{{ reason }}</p>
        <p v-else-if="!attempted">尚未核验余额，请确认账号后查询。</p>
        <template v-else-if="row">
          <strong v-if="ok"
            >{{ row.balance?.amount?.toLocaleString('zh-CN', { maximumFractionDigits: 6 }) }} 分</strong
          >
          <p v-else>尚未读到可核实的总额</p>
          <p>{{ loomyDetail(row) }}</p>
        </template>
        <p v-else>该账号已变化。</p>
      </div>
      <button v-if="!busy && !ok && row" class="sh-btn block" @click="query">
        {{ attempted ? '重新核对' : '查询余额' }}
      </button>
      <button class="sh-btn primary block" @click="close">返回账号</button>
    </dialog>
  </Teleport>
</template>
<style scoped>
.loomy-receipt {
  position: fixed;
  inset: 0;
  margin: auto;
  border-radius: 24px;
  background: var(--card);
  color: var(--text);
  border: 1px solid var(--line);
  padding: 26px;
  width: min(88vw, 365px);
  max-height: 85vh;
  overflow: auto;
  z-index: 10000;
  box-sizing: border-box;
}
.loomy-receipt::backdrop {
  background: #02161599;
}
.cross {
  position: absolute;
  right: 10px;
  top: 10px;
  height: 44px;
  width: 44px;
  font-size: 25px;
  background: transparent;
  color: inherit;
  border: none;
}
h2 {
  font-size: 20px;
  margin: 12px 0;
}
strong {
  font-size: 26px;
  color: var(--accent-ink);
}
p,
small {
  font-size: 14px;
  line-height: 1.7;
}
button.block {
  margin-top: 12px;
}
</style>
