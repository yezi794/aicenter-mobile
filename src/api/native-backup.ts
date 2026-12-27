/**
 * 备份文件落盘：走原生 BackupFile 插件写到系统「下载/AICenter」（MediaStore，无需权限）。
 * 浏览器预览环境退化为普通 <a download>。
 */
import { Capacitor, registerPlugin } from '@capacitor/core'

export interface SaveFileResult {
  ok: boolean
  where?: string
  bytes?: number
  error?: string
}

interface BackupFilePlugin {
  save(options: { name: string; mime: string; base64: string }): Promise<SaveFileResult>
}

const native = Capacitor.isNativePlatform() ? registerPlugin<BackupFilePlugin>('BackupFile') : null

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let bin = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(bin)
}

export async function saveBackupText(name: string, text: string): Promise<SaveFileResult> {
  if (native) {
    try {
      const r = await native.save({ name, mime: 'application/json', base64: toBase64(text) })
      if (r?.ok) return r
      return { ok: false, error: r?.error || '写入下载目录失败' }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  }
  try {
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = name
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 3000)
    return { ok: true, where: name, bytes: blob.size }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}