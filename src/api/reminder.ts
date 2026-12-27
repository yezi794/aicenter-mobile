/**
 * 每日签到提醒（手机通知）：原生 AlarmManager 每天定点发一条通知，
 * 点通知打开 App 去签到。与保活补签相互独立：即使 App 进程活着也照样提醒。
 */
import { Capacitor, registerPlugin, type Plugin } from '@capacitor/core'

export interface ReminderStatus {
  enabled: boolean
  hour: number
  minute: number
  nextAt: number
  notified: boolean
  permission: boolean
}

interface ReminderPlugin extends Plugin {
  status(): Promise<ReminderStatus>
  configure(options: { enabled: boolean; hour: number; minute: number }): Promise<ReminderStatus>
  test(): Promise<{ ok: boolean }>
}

const Native = Capacitor.isNativePlatform() ? registerPlugin<ReminderPlugin>('Reminder') : null

export function reminderAvailable(): boolean {
  return !!Native
}

export async function reminderStatus(): Promise<ReminderStatus> {
  if (!Native) return { enabled: false, hour: 8, minute: 30, nextAt: 0, notified: false, permission: false }
  return Native.status()
}

export async function configureReminder(input: {
  enabled: boolean
  hour: number
  minute: number
}): Promise<ReminderStatus> {
  if (!Native) throw new Error('每日提醒只在 Android 版可用')
  return Native.configure(input)
}

export async function testReminder(): Promise<void> {
  if (!Native) throw new Error('每日提醒只在 Android 版可用')
  await Native.test()
}
