import type { CapacitorConfig } from '@capacitor/cli'

/**
 * AI 聚合中心（单机版）。
 *
 * - 不连接任何电脑 Hub：所有 RPC 在本机由 `src/api/local-hub.ts` 分发
 *   （对应 SigninHub 的 W2 内存路由，无本地端口、无局域网劫持面）。
 * - cleartext 保留：P3 本机 OpenAI 网关走 http://127.0.0.1:8787；
 *   后续收敛成 networkSecurityConfig 仅对回环放行，不做全局明文。
 */
const config: CapacitorConfig = {
  appId: 'dev.aicenter.mobile',
  appName: 'AI聚合中心',
  loggingBehavior: 'none',
  webDir: 'dist',
  android: { allowMixedContent: true },
  server: { androidScheme: 'https', cleartext: true },
}

export default config
