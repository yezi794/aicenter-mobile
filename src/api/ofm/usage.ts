/** 本地用量统计（不上传）：请求数、token、失败数，按天聚合，最近 7 天趋势给「概览」用。 */
import { Preferences } from '@capacitor/preferences'
import { shallowRef } from 'vue'

const KEY = 'aicenter.ofm.usage'

export interface DayUsage {
  day: string
  requests: number
  prompt: number
  completion: number
  errors: number
}

export interface UsageTotals {
  days: DayUsage[]
  requests: number
  prompt: number
  completion: number
  errors: number
  today: DayUsage
}

function emptyDay(day: string): DayUsage {
  return { day, requests: 0, prompt: 0, completion: 0, errors: 0 }
}

export function todayKey(now = Date.now()): string {
  const d = new Date(now)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

let days: DayUsage[] = []
let loaded = false

async function ensure(): Promise<void> {
  if (loaded) return
  loaded = true
  try {
    const { value } = await Preferences.get({ key: KEY })
    if (value) {
      const parsed = JSON.parse(value) as DayUsage[]
      if (Array.isArray(parsed)) days = parsed.slice(-30)
    }
  } catch {
    days = []
  }
}

async function persist(): Promise<void> {
  try {
    await Preferences.set({ key: KEY, value: JSON.stringify(days.slice(-30)) })
  } catch {
    /* ignore */
  }
}

function bucket(now = Date.now()): DayUsage {
  const day = todayKey(now)
  let found = days.find((d) => d.day === day)
  if (!found) {
    found = emptyDay(day)
    days.push(found)
  }
  return found
}

export const usageTick = shallowRef(0)

export async function recordRequest(input?: {
  prompt?: number
  completion?: number
  failed?: boolean
}): Promise<void> {
  await ensure()
  const d = bucket()
  d.requests += 1
  if (input?.failed) d.errors += 1
  if (input?.prompt) d.prompt += input.prompt
  if (input?.completion) d.completion += input.completion
  usageTick.value += 1
  await persist()
}

export async function usageTotals(): Promise<UsageTotals> {
  await ensure()
  const sorted = [...days].sort((a, b) => a.day.localeCompare(b.day))
  const sum = sorted.reduce(
    (acc, d) => ({
      requests: acc.requests + d.requests,
      prompt: acc.prompt + d.prompt,
      completion: acc.completion + d.completion,
      errors: acc.errors + d.errors,
    }),
    { requests: 0, prompt: 0, completion: 0, errors: 0 },
  )
  const today = sorted.find((d) => d.day === todayKey()) ?? emptyDay(todayKey())
  return { days: sorted.slice(-7), ...sum, today }
}

export async function resetUsage(): Promise<void> {
  days = []
  await persist()
  usageTick.value += 1
}
