/** o2a.js（OFM 请求整形/会话身份，纯 JS 移植）的类型声明：只声明用到的那几个。 */
export const CLIENT_UA: string
export const V2_COMPLETION_LIMIT: number
export function mintSessionIdentifier(signal: string, now?: number): string
export function gatewayHeaders(options: {
  session: string
  childSession?: string
  project?: string
  accept?: string
  anthropic?: boolean
  userAgent?: string
}): Record<string, string>
export function injectOfficialPrompt(
  payload: Record<string, unknown>,
  shape: 'chat' | 'flat' | 'claude',
  extra?: { workDir?: string; model?: string; toolNames?: Set<string> },
): boolean
export function shapeToolSurface(
  payload: Record<string, unknown>,
  shape: 'chat' | 'flat' | 'claude',
  options?: { keep?: Set<string> },
): { renames: unknown; injected: string[]; known: Set<string> }
export function ensureChatUsage(payload: Record<string, unknown>, shape: string): boolean
export function ensureV2CompletionLimit(payload: Record<string, unknown>, shape: string): boolean
export function renamableToolName(shape: string, entry: unknown): string | null
export function projectID(project: string): string
