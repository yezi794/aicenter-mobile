/**
 * 原生保险箱桥（Android Keystore AES-256-GCM）。
 *
 * 对应 SigninHub 的 `l5`：密钥只存在 AndroidKeyStore（不可导出），
 * 密文格式 `enc:v1:base64(12B IV || ciphertext+tag)`；解密失败由原生保留密文、
 * 返回 ok:false，上层提示重新粘贴，而不是静默删条目。
 *
 * Web / 非原生环境 `VaultNative` 为 null，vault.ts 自动退回 WebCrypto 软加密。
 */
import { Capacitor, registerPlugin, type Plugin } from '@capacitor/core'

export interface VaultEncryptResult {
  token: string
}

export interface VaultDecryptResult {
  ok: boolean
  plain: string
  error?: string
}

export interface VaultNativePlugin extends Plugin {
  encrypt(options: { plain: string }): Promise<VaultEncryptResult>
  decrypt(options: { token: string }): Promise<VaultDecryptResult>
  cryptoReset(): Promise<{ ok: boolean }>
}

export const VaultNative: VaultNativePlugin | null = Capacitor.isNativePlatform()
  ? registerPlugin<VaultNativePlugin>('VaultPlugin')
  : null
