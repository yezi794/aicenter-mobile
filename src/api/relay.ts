/**
 * 公网共享（Cloudflare Tunnel → 云中转）的 TS 桥。
 *
 * 手机不开入站端口：App 主动长轮询中转领任务，在本机网关执行后回推。
 * 凭据（各家 Key）始终只在本机保险箱里；中转只知道「通道令牌」和「公网 Key」。
 */
import { Capacitor, registerPlugin, type Plugin } from '@capacitor/core'
import { ApiError } from './client'

/**
 * 公网共享中转的默认值：留空，由使用者在「本机网关 → 公网共享」里填写自己的中转服务。
 * 中转服务需自行部署（见 README「公网共享中转」），不要在这里写死个人地址或令牌。
 */
export const RELAY_DEFAULTS = {
  baseUrl: '',
  relayToken: '',
  publicKey: '',
}

export interface RelayStatus {
  running: boolean
  online: boolean
  baseUrl: string
  relayToken: string
  publicKey: string
  publicBaseUrl: string
  served: number
  failed: number
  lastError: string
  /** -1 = 还没轮询过；其余是毫秒。 */
  lastPollAgoMs: number
  httpStatus?: number
  serverHealth?: string
}

interface RelayTunnelPlugin extends Plugin {
  status(): Promise<RelayStatus>
  configure(options: { baseUrl: string; relayToken: string; publicKey: string; enabled: boolean }): Promise<RelayStatus>
  start(): Promise<RelayStatus>
  stop(): Promise<RelayStatus>
  probe(): Promise<RelayStatus>
}

const Native = Capacitor.isNativePlatform() ? registerPlugin<RelayTunnelPlugin>('RelayTunnel') : null

function ensure(): void {
  if (!Native) throw new ApiError('公网共享只在 Android 版可用', 'not-native')
}

export async function relayStatus(): Promise<RelayStatus> {
  ensure()
  return Native!.status()
}

export async function configureRelay(opts: {
  baseUrl?: string
  relayToken?: string
  publicKey?: string
  enabled?: boolean
}): Promise<RelayStatus> {
  ensure()
  return Native!.configure({
    baseUrl: opts.baseUrl ?? RELAY_DEFAULTS.baseUrl,
    relayToken: opts.relayToken ?? RELAY_DEFAULTS.relayToken,
    publicKey: opts.publicKey ?? RELAY_DEFAULTS.publicKey,
    enabled: opts.enabled ?? false,
  })
}

export async function startRelay(): Promise<RelayStatus> {
  ensure()
  return Native!.start()
}

export async function stopRelay(): Promise<RelayStatus> {
  ensure()
  return Native!.stop()
}

export async function probeRelay(): Promise<RelayStatus> {
  ensure()
  return Native!.probe()
}
