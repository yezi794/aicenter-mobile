import { pluginFor } from './catalog'
import { Notice, type Account } from './store'
import type { HttpOptions } from '@capacitor/core'
import type { recordUsage } from '../usage-ledger'

type Row = Parameters<typeof recordUsage>[0]
type Transport = (o: HttpOptions) => Promise<{ status: number; data: unknown }>
const count = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined)
function object(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}
export function readUsage(value: unknown) {
  const usage = object(value)
  const prompt = count(usage.prompt_tokens),
    completion = count(usage.completion_tokens)
  const total =
    count(usage.total_tokens) ??
    (prompt !== undefined && completion !== undefined ? count(prompt + completion) : undefined)
  // 宿主账本不能表达单项缺失，只有完整的明细才标记为已知。
  const known =
    total !== undefined && prompt !== undefined && completion !== undefined && total === prompt + completion
  return {
    prompt: known ? prompt : undefined,
    completion: known ? completion : undefined,
    total: known ? total : undefined,
    usageKnown: known,
  }
}
export async function askOnce(
  a: Account,
  key: string,
  input: string,
  http: Transport,
  record: (r: Row) => Promise<void>,
) {
  const api = pluginFor(a.provider)?.api
  if (!a.enabled || !a.hasKey || !api || !a.model) throw new Notice('此账号不可调用模型。')
  const text = input.trim()
  if (!text || text.length > 6000 || text.includes(key))
    throw new Notice('请输入 1 至 6000 字的消息，请勿附带密钥。')
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key }
  if (a.provider === 'cline') headers['X-Response-Format'] = 'openai'
  const row: Row = {
    source: 'chat',
    provider: 'api/' + a.provider,
    accountId: a.id,
    account: a.alias,
    model: a.model,
    credits: null,
    usageKnown: false,
    failed: true,
  }
  let answer = '',
    notice = '',
    saved = true
  try {
    const response = await http({
      method: 'POST',
      url: api.base + '/chat/completions',
      headers,
      disableRedirects: true,
      connectTimeout: 12000,
      readTimeout: 90000,
      data: { model: a.model, stream: false, messages: [{ role: 'user', content: text }] },
    })
    const status = response.status
    if (!Number.isInteger(status) || status < 200 || status >= 300) {
      if (status === 401 || status === 403) throw new Notice('授权被拒，请核对平台、区域和模型权限。')
      if (status === 429) throw new Notice('请求受限，请检查额度或稍后重试。')
      if (status >= 300 && status < 400) throw new Notice('已拦截重定向，未转发密钥。')
      throw new Notice('模型请求失败，请核对接口和模型。')
    }
    const body = object(typeof response.data === 'string' ? JSON.parse(response.data) : response.data)
    const message = object(object(Array.isArray(body.choices) ? body.choices[0] : undefined).message)
    const content = message.content
    if (body.error || typeof content !== 'string' || !content.trim())
      throw new Notice('没有收到有效的文本回答，请核对模型。')
    answer = content.split(key).join('［已隐藏］')
    Object.assign(row, readUsage(body.usage), { failed: false })
    notice = row.usageKnown ? '本次用量 ' + row.total + ' tokens' : '用量明细不完整'
  } catch (e) {
    notice = e instanceof Notice ? e.message : '网络或响应异常，请核对上游账单后再试。'
  }
  try {
    await record(row)
  } catch {
    saved = false
  }
  return { answer, notice: notice + (saved ? '' : ' · 本机记账失败，请勿重复发送'), ok: !row.failed, saved }
}
